'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Engine } = require('../src/engine');
const { Store } = require('../src/store');
const os = require('os');

const q = (bid, ask, vol = 1e6) => ({ bid, ask, last: (bid + ask) / 2, vol, bidQty: null, askQty: null, chg: 1 });
const book = (p, side, n = 1e6) => (side === 'a' ? { asks: [[p, n]], bids: [[p * 0.999, n]] } : { bids: [[p, n]], asks: [[p * 1.001, n]] });

function fake(over = {}) {
  const tg = { linked: true, sent: [], lastError: null, async send(t) { this.sent.push(t); return true; } };
  const ex = {
    SPOT_IDS: ['a', 'b'],
    SPOT: { a: { name: 'A', url: '', tickers: async () => new Map([['X', q(0.998, 1.0)]]) }, b: { name: 'B', url: '', tickers: async () => new Map([['X', q(1.012, 1.013)]]) } },
    BOOKS: { a: async () => book(1.0, 'a'), b: async () => book(1.012, 'b') },
    WALLET: { a: async () => ({ deposit: true, withdraw: true, fee: 0.5, chains: 1 }) },
    FUT_IDS: [], FUT: {}, klines: async () => [], ...over,
  };
  const store = new Store(os.tmpdir() + '/arbi-test-' + Math.random());
  store.data.settings.alerts = { on: true, minNetPct: 0.3, cooldownMin: 30 };
  return { eng: new Engine({ store, telegram: tg, ex }), tg, store };
}

test('scan complet : détection, vérification, verdict, journal et alerte Telegram', async () => {
  const { eng, tg, store } = fake();
  await eng.scanOnce();
  assert.strictEqual(eng.opps.length, 1);
  const o = eng.opps[0];
  assert.strictEqual(o.verdict, 'ok');
  assert.ok(o.sim.netPrePct > 0.5 && o.verified);
  assert.strictEqual(o.wallets.buy.withdraw, true);
  assert.strictEqual(o.wallets.sell, null); // B ne publie pas son statut
  assert.strictEqual(store.data.journal.length, 1);
  assert.strictEqual(tg.sent.length, 1);
  await eng.scanOnce(); // pas de doublon dans les 10 min / cooldown
  assert.strictEqual(store.data.journal.length, 1);
  assert.strictEqual(tg.sent.length, 1);
  assert.ok(eng.state().exchanges.every((e) => e.ok));
});

test('un exchange en panne ne bloque pas les autres', async () => {
  const { eng } = fake();
  eng.ex.SPOT.b.tickers = async () => { throw new Error('HTTP 503'); };
  await eng.scanOnce();
  const st = eng.state();
  assert.strictEqual(st.exchanges.find((e) => e.id === 'b').ok, false);
  assert.strictEqual(st.opps.length, 0);
});

test('retrait suspendu : verdict PIÈGE', async () => {
  const { eng } = fake({ WALLET: { a: async () => ({ deposit: true, withdraw: false, fee: null, chains: 1 }) } });
  await eng.scanOnce();
  assert.strictEqual(eng.opps[0].verdict, 'trap');
  assert.strictEqual(eng.store.data.stats.traps, 1);
});

test('carnet indisponible : reste « à vérifier » avec raison', async () => {
  const { eng } = fake({ BOOKS: { a: async () => { throw new Error('HTTP 429'); }, b: async () => book(1, 'b') } });
  await eng.scanOnce();
  assert.strictEqual(eng.opps[0].verdict, 'unverified');
  assert.ok(/Carnet indisponible/.test(eng.opps[0].reasons[0]));
});

test('réglages : bornes, blacklist, exchanges', () => {
  const { eng } = fake();
  const s = eng.setSettings({ capital: -5, minNetPct: 'abc', blacklist: ['op', 'x y', ''], exchanges: { a: false }, fees: { b: 9 } });
  assert.strictEqual(s.capital, 10);
  assert.strictEqual(s.minNetPct, 0.15);
  assert.deepStrictEqual(s.blacklist, ['OP', 'XY']);
  assert.strictEqual(s.exchanges.a, false);
  assert.strictEqual(s.fees.b, 2);
});

test('coin() et screener()', async () => {
  const { eng } = fake();
  await eng.scanOnce();
  const c = eng.coin('xusdt');
  assert.strictEqual(c.coin, 'X');
  assert.strictEqual(c.rows.length, 2);
  assert.strictEqual(c.bestBuy, 'a');
  assert.strictEqual(c.bestSell, 'b');
  assert.ok(c.gross > 1);
  assert.strictEqual(eng.screener()[0].venues, 2);
  assert.strictEqual(eng.coin('NOPE').rows.length, 0);
});

test('scan triangulaire : détecte, vérifie par les carnets et journalise', async () => {
  const mk3 = (bid, ask) => ({ bid, ask, last: (bid + ask) / 2, vol: 1e6, bidQty: null, askQty: null, chg: 0 });
  const map = new Map([['BTC', mk3(99999, 100000)], ['X', mk3(9.99, 10.0)]]);
  map.cross = new Map([['X/BTC', mk3(0.000101, 0.000102)]]);
  const bk = { 'X|USDT': { asks: [[10, 1e6]], bids: [[9.99, 1e6]] }, 'X|BTC': { asks: [[0.000102, 1e6]], bids: [[0.000101, 1e6]] }, 'BTC|USDT': { asks: [[100000, 100]], bids: [[99999, 100]] } };
  const { eng, store } = fake({ SPOT_IDS: ['a'], SPOT: { a: { name: 'A', url: '', tickers: async () => map } }, BOOKS: { a: async (b, q = 'USDT') => bk[`${b}|${q}`] } });
  await eng.scanOnce();
  assert.strictEqual(eng.tri.length, 1);
  assert.strictEqual(eng.tri[0].verdict, 'ok');
  assert.ok(eng.tri[0].sim.netPct > 0.5);
  assert.strictEqual(store.data.journal.filter((j) => j.kind === 'tri').length, 1);
  assert.strictEqual(eng.state().tri.length, 1);
});

test('papier spot vs futures : entrée, funding, sortie, arrêt manuel, persistance', async () => {
  let px = { spotBid: 2, spotAsk: 2.0002, perpBid: 2.02, perpAsk: 2.0202 }, fund = { rate: 0.0002, time: 5000 };
  const { eng, store } = fake({ basisQuotes: async () => ({ ...px, t: Date.now() }), okxFunding: async () => fund });
  store.data.settings.basis = { ...store.data.settings.basis };
  eng.bLive.fAt = 0;
  eng.bs.running = true; eng.bs.startedAt = Date.now();
  await eng.basisTick();
  assert.ok(eng.bs.position, 'position ouverte');
  assert.ok(eng.bs.position.notional <= 5.0001);
  px = { spotBid: 2.0001, spotAsk: 2.0003, perpBid: 2.0003, perpAsk: 2.0005 }; // le spread se referme
  await eng.basisTick();
  assert.strictEqual(eng.bs.position, null);
  assert.strictEqual(eng.bs.trades.length, 1);
  assert.ok(eng.bs.trades[0].net > 0);
  const snap = await eng.basisSnapshot();
  assert.strictEqual(snap.sum.stats.trades, 1);
  assert.ok(Math.abs(snap.sum.equity - 20 - eng.bs.trades[0].net) < 1e-6);
  // arrêt manuel avec position ouverte : fermée proprement
  px = { spotBid: 2, spotAsk: 2.0002, perpBid: 2.02, perpAsk: 2.0202 };
  eng.bLive.fAt = Date.now() + 1e9; // ne pas relire le funding
  eng.bs.fundingTime = 0; await eng.basisTick();
  assert.ok(eng.bs.position);
  eng.basisStop();
  assert.strictEqual(eng.bs.position, null);
  assert.strictEqual(eng.bs.trades[1].reason, 'Arrêt manuel');
  assert.strictEqual(eng.bs.running, false);
  // réglages : bornes et verrou quand un test tourne
  eng.setSettings({ basis: { tradePct: 500, coin: 'sol' } });
  assert.strictEqual(store.data.settings.basis.tradePct, 100);
  assert.strictEqual(store.data.settings.basis.coin, 'SOL');
});

test('combiné : une entrée par opportunité exécutable, couverture choisie, clôture après le transfert', async () => {
  let perp = { bid: 1.0, ask: 1.0005 }, fundRate = 0.0001;
  const PERP = { a: { name: 'A', quote: async () => perp, funding: async () => ({ rate: fundRate, time: Date.now() + 3600000 }) }, z: { name: 'Z', quote: async () => { throw new Error('non'); }, funding: async () => { throw new Error('non'); } } };
  const { eng } = fake({ PERP });
  eng.cs.running = true; eng.cs.startedAt = Date.now();
  await eng.scanOnce();
  assert.strictEqual(eng.cs.positions.length, 1);
  const pos = eng.cs.positions[0];
  assert.strictEqual(pos.hedgeEx, 'a');
  assert.ok(pos.usd <= 20 && pos.wfKnown && pos.wf === 0.5);
  await eng.scanOnce(); // même opportunité : pas de second trade
  assert.strictEqual(eng.cs.positions.length, 1);
  assert.strictEqual(eng.cs.stats.opened, 1);
  // transfert terminé : le prix a bougé de −2 % pendant l'attente, le short compense
  pos.dueAt = 0;
  eng.markets.b.map.set('X', { bid: 1.012 * 0.98, ask: 1.013 * 0.98, last: 1.0125 * 0.98, vol: 1e6 });
  perp = { bid: 0.98, ask: 0.9805 };
  await eng.comboStep();
  assert.strictEqual(eng.cs.positions.length, 0);
  const t = eng.cs.trades[0];
  assert.ok(t.unhedged < -0.2, `sans couverture : ${t.unhedged}`);
  assert.ok(t.net > t.unhedged + 0.3, `couverture : ${t.net} vs ${t.unhedged}`);
  assert.ok(Math.abs(t.net - (t.spotPnl + t.hedgePnl - t.fees + t.funding)) < 1e-3);
  const sm = eng.comboSnapshot().sum;
  assert.strictEqual(sm.stats.closed, 1);
  assert.ok(sm.stats.hedgeValue > 0);
  // sans perpétuel disponible : l'opportunité est écartée et comptée
  const { eng: e2 } = fake({ PERP: { z: PERP.z } });
  e2.cs.running = true; e2.cs.startedAt = Date.now();
  await e2.scanOnce();
  assert.strictEqual(e2.cs.positions.length, 0);
  assert.strictEqual(e2.cs.stats.noHedge, 1);
});

test('combiné : réglages bornés, verrouillés pendant le test', () => {
  const { eng } = fake();
  eng.setSettings({ combo: { tradeUsd: 1, maxOpen: 9, transferMin: 15, capital: 500 } });
  const c = eng.store.data.settings.combo;
  assert.strictEqual(c.tradeUsd, 5); assert.strictEqual(c.maxOpen, 5); assert.strictEqual(c.transferMin, 15); assert.strictEqual(c.capital, 500);
  eng.cs.running = true;
  eng.setSettings({ combo: { capital: 900 } });
  assert.strictEqual(c.capital, 500);
});
