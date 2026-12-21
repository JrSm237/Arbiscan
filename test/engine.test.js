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
