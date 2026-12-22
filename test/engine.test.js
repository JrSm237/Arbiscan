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

test('combiné : spot sur A + short du perpétuel sur B, sans transfert, une seule fois, puis sortie à la fermeture de l’écart', async () => {
  // A = « a » (spot 1.0), B = « b » (spot 1.012) ; le perpétuel de B suit à 1.012
  let perp = { bid: 1.012, ask: 1.0125 }, rate = 0.0001;
  const PERP = { b: { name: 'B', quote: async () => perp, funding: async () => ({ rate, time: Date.now() + 3600000 }) } };
  const { eng } = fake({ PERP });
  eng.setSettings({ combo: { persistSec: 0 } });
  eng.cs.running = true; eng.cs.startedAt = Date.now();
  await eng.scanOnce(); await eng.comboTick();
  assert.strictEqual(eng.cs.positions.length, 1);
  const pos = eng.cs.positions[0];
  assert.strictEqual(pos.buyEx, 'a'); assert.strictEqual(pos.sellEx, 'b');
  assert.ok(pos.usd === 20 && pos.entrySpread > 1 && pos.expected >= 0.3);
  await eng.comboTick(); // même opportunité : pas de second trade
  assert.strictEqual(eng.cs.positions.length, 1);
  assert.strictEqual(eng.cs.stats.opened, 1);
  // l'écart se referme : le spot de A monte vers le perpétuel de B
  eng.ex.BOOKS.a = async () => ({ asks: [[1.012, 1e6]], bids: [[1.0115, 1e6]] });
  perp = { bid: 1.0116, ask: 1.0118 };
  await eng.comboTick();
  assert.strictEqual(eng.cs.positions.length, 0);
  const t = eng.cs.trades[0];
  assert.ok(/Écart refermé/.test(t.reason), t.reason);
  assert.ok(t.spotPnl > 0.15 && Math.abs(t.net - (t.spotPnl + t.perpPnl - t.fees + t.funding)) < 1e-3);
  assert.ok(t.net > 0, `net ${t.net}`);
  assert.strictEqual(eng.comboSnapshot().sum.stats.closed, 1);
});

test('combiné : B sans perpétuel, funding négatif et profit trop faible sont écartés', async () => {
  const mkPerp = (r, bid = 1.012) => ({ b: { name: 'B', quote: async () => ({ bid, ask: bid + 0.0005 }), funding: async () => ({ rate: r, time: Date.now() + 3600000 }) } });
  const run = async (PERP) => { const { eng } = fake({ PERP }); eng.setSettings({ combo: { persistSec: 0 } }); eng.cs.running = true; eng.cs.startedAt = Date.now(); await eng.scanOnce(); await eng.comboTick(); return eng; };
  let e = await run({});                      // aucun perpétuel sur B
  assert.strictEqual(e.cs.positions.length, 0); assert.strictEqual(e.cs.stats.noPerp, 1);
  e = await run(mkPerp(-0.0003));            // funding négatif
  assert.strictEqual(e.cs.positions.length, 0); assert.strictEqual(e.cs.stats.negFunding, 1);
  e = await run(mkPerp(0.0001, 1.0015));     // le perpétuel est bien moins cher que le spot de B : écart trop faible
  assert.strictEqual(e.cs.positions.length, 0); assert.strictEqual(e.cs.stats.lowProfit, 1);
});

test('combiné : stop d’urgence, funding négatif et durée maximale', () => {
  const combo = require('../src/combo');
  const cfg = { ...combo.DEFAULT_COMBO };
  const mk = () => ({ id: 'x', coin: 'X', buyEx: 'a', sellEx: 'b', usd: 20, qty: 19.98, spotPx: 1, perpPx: 1.012, feeA: 0.1, slip: 0, entrySpread: 1.2, expected: 0.5, fundingTime: 100, rate: 0.0001, funding: 0, openedAt: 0, perpFeeIn: 0.01 });
  const L = (spotBid, perpAsk, f) => ({ spotBid, perpAsk, f });
  assert.strictEqual(combo.check(mk(), L(1, 1.012, { rate: 0.0001, time: 100 }), cfg, 1000), null);
  const pos = mk(); // l'écart s'élargit de plus de 1 % : le stop n'agit qu'après 5 s continues
  assert.strictEqual(combo.check(pos, L(0.99, 1.012, { rate: 0.0001, time: 100 }), cfg, 1000), null);
  assert.strictEqual(combo.check(pos, L(1, 1.012, { rate: 0.0001, time: 100 }), cfg, 3000), null); // retour à la normale : compteur remis à zéro
  assert.strictEqual(combo.check(pos, L(0.99, 1.012, { rate: 0.0001, time: 100 }), cfg, 4000), null);
  const stop = combo.check(pos, L(0.99, 1.012, { rate: 0.0001, time: 100 }), cfg, 9500);
  assert.ok(stop && /Stop d’urgence/.test(stop.reason) && stop.net < 0);
  assert.ok(/Funding devenu négatif/.test(combo.check(mk(), L(1, 1.012, { rate: -0.0001, time: 100 }), cfg, 1000).reason));
  assert.ok(/Durée maximale/.test(combo.check(mk(), L(1, 1.012, { rate: 0.0001, time: 100 }), cfg, 25 * 3600000).reason));
  // le funding d'une période terminée est encaissé par le short
  const p = mk(); p.openedAt = 50;
  combo.check(p, L(1, 1.012, { rate: 0.0002, time: 999 }), cfg, 1000);
  assert.ok(p.funding > 0 && p.fundingTime === 999);
});

test('combiné : réglages bornés, capital verrouillé pendant le test', () => {
  const { eng } = fake();
  eng.setSettings({ combo: { tradeUsd: 1, maxOpen: 9, stopPct: 50, capital: 500 } });
  const c = eng.store.data.settings.combo;
  assert.strictEqual(c.tradeUsd, 5); assert.strictEqual(c.maxOpen, 5); assert.strictEqual(c.stopPct, 10); assert.strictEqual(c.capital, 500);
  eng.cs.running = true;
  eng.setSettings({ combo: { capital: 900 } });
  assert.strictEqual(c.capital, 500);
});

test('combiné : le prix du perpétuel vient du WebSocket quand il est frais, sinon du REST', async () => {
  let rest = 0;
  const PERP = { b: { name: 'B', quote: async () => { rest++; return { bid: 1.012, ask: 1.0125 }; }, funding: async () => ({ rate: 0.0001, time: Date.now() + 3600000 }) } };
  const fresh = { bid: 1.013, ask: 1.0135 };
  const feed = { want: () => true, get: (k) => (k === 'perp' ? fresh : null), status: () => ({}) };
  const { eng } = fake({ PERP, feed });
  eng.setSettings({ combo: { persistSec: 0 } });
  eng.cs.running = true; eng.cs.startedAt = Date.now();
  await eng.scanOnce(); await eng.comboTick();
  assert.strictEqual(rest, 0);
  assert.strictEqual(eng.cs.positions[0].perpPx, 1.013);
  fresh.bid = 0; feed.get = () => null; // flux muet : retour au REST
  await eng.comboTick();
  assert.ok(rest > 0);
});

test('combiné : filtres anti-pièges (illiquide, écart énorme, coût de sortie, persistance, blacklist)', async () => {
  const PERP = { b: { name: 'B', quote: async () => ({ bid: 1.012, ask: 1.0125 }), funding: async () => ({ rate: 0.0001, time: Date.now() + 3600000 }) } };
  const mk = async (combo, ex = {}) => { const { eng } = fake({ PERP, ...ex }); eng.setSettings({ combo: { persistSec: 0, ...combo } }); eng.cs.running = true; eng.cs.startedAt = Date.now(); await eng.scanOnce(); await eng.comboTick(); return eng; };
  let e = await mk({ minVolume: 5e6 });          assert.strictEqual(e.cs.positions.length, 0); assert.strictEqual(e.cs.stats.illiquid, 1);
  e = await mk({ maxEntryPct: 0.8 });             assert.strictEqual(e.cs.positions.length, 0); assert.strictEqual(e.cs.stats.bigGap, 1);
  // carnet de A large : revendre coûterait cher tout de suite
  e = await mk({}, { BOOKS: { a: async () => ({ asks: [[1.0, 1e6]], bids: [[0.93, 1e6]] }), b: async () => ({ bids: [[1.012, 1e6]], asks: [[1.013, 1e6]] }) } });
  assert.strictEqual(e.cs.positions.length, 0); assert.strictEqual(e.cs.stats.instantLoss, 1);
  // persistance : pas d'entrée au premier passage
  const { eng } = fake({ PERP }); eng.setSettings({ combo: { persistSec: 20 } }); eng.cs.running = true; eng.cs.startedAt = Date.now();
  await eng.scanOnce(); await eng.comboTick(); assert.strictEqual(eng.cs.positions.length, 0);
  eng.cPend.get('X').since -= 21000; await eng.comboTick(); assert.strictEqual(eng.cs.positions.length, 1);
  // pièce perdante : bannie
  eng.cs.positions[0].stopSince = 1; eng.cs.positions[0].entrySpread = -5; // simule une perte confirmée
  await eng.comboTick();
  assert.ok(eng.cs.ban.X > Date.now());
});
