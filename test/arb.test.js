'use strict';
const test = require('node:test');
const assert = require('node:assert');
const arb = require('../src/arb');
const fut = require('../src/futures');
const spot = require('../src/spot');
const { DEFAULT_SETTINGS } = require('../src/config');

const cfg = { ...JSON.parse(JSON.stringify(DEFAULT_SETTINGS)) };
const q = (bid, ask, vol = 1e6, extra = {}) => ({ bid, ask, last: (bid + ask) / 2, vol, bidQty: null, askQty: null, ...extra });
const mk = (o) => Object.fromEntries(Object.entries(o).map(([ex, v]) => [ex, new Map(Object.entries(v))]));

test('détecte le cas HTX seul à bas prix : valeur isolée', () => {
  const m = mk({
    htx: { OP: q(0.0575, 0.0576) }, bitget: { OP: q(0.0603, 0.0604) }, okx: { OP: q(0.0602, 0.0603) },
    gate: { OP: q(0.0602, 0.0604) }, mexc: { OP: q(0.0603, 0.0604) },
  });
  const d = arb.detect(m, cfg);
  const c = d.list.find((x) => x.buyEx === 'htx');
  assert.ok(c, 'candidat trouvé');
  assert.ok(c.gross > 4.5 && c.gross < 4.8);
  assert.ok(c.flags.includes('isolated_buy'));
  assert.ok(c.flags.includes('big_gap'));
  const j = arb.judge(c, null, cfg, 0);
  assert.strictEqual(j.verdict, 'unverified');
});

test('filtres de base : spread, volume, carnet croisé, prix périmé, blacklist', () => {
  const m = mk({
    a: { X: q(100, 100.5), Y: q(10, 10.1, 100), Z: q(10, 9.9), W: q(10, 10.1, 1e6, { last: 12 }), B: q(10, 10.1) },
    b: { X: q(101, 101.2), Y: q(11, 11.1), Z: q(11, 11.1), W: q(11, 11.1), B: q(11, 11.1) },
  });
  const d = arb.detect(m, { ...cfg, blacklist: ['B'] });
  assert.deepStrictEqual(d.list.map((x) => x.coin).sort(), ['X']);
  assert.ok(d.rejected['volume faible'] >= 1 && d.rejected['carnet croisé'] >= 1 && d.rejected['prix périmé'] >= 1);
});

test('pièces à une seule exchange et écarts sous le seuil sont ignorés', () => {
  const m = mk({ a: { X: q(100, 100.1), S: q(5, 5.01) }, b: { X: q(100.1, 100.2) } });
  assert.strictEqual(arb.detect(m, cfg).list.length, 0);
});

test('parcours du carnet : achat, vente, glissement', () => {
  const asks = [[10, 5], [11, 10]], bids = [[12, 4], [11, 10]];
  const b = arb.buyWithQuote(asks, 100); // 5 à 10 = 50 $, puis 50 $ à 11 = 4.545
  assert.ok(Math.abs(b.base - 9.5454545) < 1e-6 && b.filled);
  assert.strictEqual(arb.buyWithQuote(asks, 1000).filled, false);
  const s = arb.sellBase(bids, 6); // 4 à 12 + 2 à 11 = 70
  assert.ok(Math.abs(s.quote - 70) < 1e-9 && s.filled);
  assert.strictEqual(arb.sellBase(bids, 100).filled, false);
});

test('simulation : frais et glissement mangent un petit écart', () => {
  const books = { buy: { asks: [[1.000, 1e6]] }, sell: { bids: [[1.004, 1e6]] } };
  const r = arb.simulate(books, 100, 0.1, 0.1, null);
  assert.ok(r.netPre < 0.3 && r.netPre > 0.1, `net ${r.netPre}`); // 0.4 % - 0.2 % ≈ 0.2 $
  const r2 = arb.simulate(books, 100, 0.2, 0.2, null);
  assert.ok(r2.netPre < 0.01 && r2.netPre > -0.01);
  const w = arb.simulate(books, 100, 0.1, 0.1, 0.5); // frais de retrait 0.5 pièce ≈ 0.5 $
  assert.ok(w.netXfer < 0);
});

test('taille maximale rentable avec carnet mince', () => {
  const books = { buy: { asks: [[1, 200], [1.01, 5000]] }, sell: { bids: [[1.02, 150], [1.0, 5000]] } };
  const b = arb.bestSize(books, 0.1, 0.1);
  assert.ok(b.size > 0 && b.size <= 250);
});

const base = { key: 'OP|htx|bitget', coin: 'OP', buyEx: 'htx', sellEx: 'bitget', buy: 1, sell: 1.01, gross: 1, flags: [] };
const okSim = { fillBuy: 1, fillSell: 1, netPre: 0.5, netPrePct: 0.5, netXfer: null };

test('verdicts : exécutable, piège wallet, mince, non rentable, suspect, faible', () => {
  const W = { buy: { deposit: true, withdraw: true }, sell: { deposit: true, withdraw: true } };
  assert.strictEqual(arb.judge(base, { sim: okSim, wallets: W, drift: 0 }, cfg).verdict, 'ok');
  assert.strictEqual(arb.judge(base, { sim: okSim, wallets: { buy: { withdraw: false, deposit: true }, sell: W.sell }, drift: 0 }, cfg).verdict, 'trap');
  assert.strictEqual(arb.judge(base, { sim: okSim, wallets: { buy: W.buy, sell: { deposit: false, withdraw: true } }, drift: 0 }, cfg).verdict, 'trap');
  assert.strictEqual(arb.judge(base, { sim: { ...okSim, fillBuy: 0.5 }, wallets: W, drift: 0 }, cfg).verdict, 'thin');
  assert.strictEqual(arb.judge(base, { sim: { ...okSim, netPre: -1, netPrePct: -1 }, wallets: W, drift: 0 }, cfg).verdict, 'unprofitable');
  assert.strictEqual(arb.judge({ ...base, flags: ['isolated_buy'] }, { sim: okSim, wallets: W, drift: 0 }, cfg).verdict, 'suspect');
  assert.strictEqual(arb.judge(base, { sim: { ...okSim, netPrePct: 0.05 }, wallets: W, drift: 0 }, cfg).verdict, 'weak');
  assert.strictEqual(arb.judge(base, { sim: okSim, wallets: W, drift: 5 }, cfg).verdict, 'trap');
  assert.strictEqual(arb.judge(base, { sim: okSim, wallets: W, drift: 0 }, cfg, 45).verdict, 'suspect'); // écart persistant
});

test('statut dépôt/retrait inconnu : exécutable mais avec mise en garde', () => {
  const j = arb.judge(base, { sim: okSim, wallets: { buy: null, sell: null }, drift: 0 }, cfg);
  assert.strictEqual(j.verdict, 'ok');
  assert.ok(j.reasons.some((r) => /dépôt\/retrait/.test(r)));
});

test('futures : portage et écart entre exchanges', () => {
  const rows = {
    binance: [{ coin: 'AAA', rate: 0.0003, hours: 8, mark: 10.1, index: 10, vol: 5e6 }, { coin: 'BBB', rate: -0.0001, hours: 8, vol: 5e6 }, { coin: 'LOW', rate: 0.01, hours: 8, vol: 10 }],
    bybit: [{ coin: 'AAA', rate: 0.0001, hours: 8, vol: 5e6 }, { coin: 'BBB', rate: 0.0004, hours: 4, vol: 5e6 }],
  };
  const r = fut.analyze(rows, { minVol: 1e6, futFees: {}, spotFees: {} });
  const a = r.carry.find((x) => x.coin === 'AAA');
  assert.ok(Math.abs(a.annual - 0.0003 * 3 * 365 * 100) < 1e-6);
  assert.ok(a.breakevenDays > 0 && a.basis > 0);
  assert.ok(!r.carry.find((x) => x.coin === 'LOW'));
  const b = r.spread.find((x) => x.coin === 'BBB');
  assert.strictEqual(b.shortEx, 'bybit'); assert.strictEqual(b.longEx, 'binance');
  assert.ok(Math.abs(b.rates.find((x) => x.ex === 'bybit').annual - 0.0004 * 6 * 365 * 100) < 1e-6); // période de 4 h
});

test('spot EMA 12/50 : croisement haussier détecté, tendance baissière sinon', () => {
  const mkc = (arr) => arr.map((c, i) => ({ t: i, o: c, h: c * 1.01, l: c * 0.99, c, v: 1 }));
  const down = Array.from({ length: 120 }, (_, i) => 100 - i * 0.3);
  const rise = Array.from({ length: 8 }, (_, i) => 64 + i * 3);
  const a = spot.analyze(mkc([...down, ...rise, 90]));
  assert.ok(a && ['buy', 'weak_buy'].includes(a.state), a && a.state);
  assert.ok(a.sl < a.close && a.tp1 > a.close && a.tp2 > a.tp1);
  const d = spot.analyze(mkc([...down, 60]));
  assert.strictEqual(d.state, 'trend_down');
  assert.strictEqual(spot.analyze(mkc([1, 2, 3])), null);
});

test('triangulaire : détection dans les deux sens, frais de 3 ordres', () => {
  const mk2 = (bid, ask, extra = {}) => ({ bid, ask, last: (bid + ask) / 2, vol: 1e6, ...extra });
  // BTC = 100 000 $, X = 10 $ ; X/BTC cotée trop cher en BTC : acheter X en USDT, le vendre en BTC, vendre le BTC
  const map = new Map([['BTC', mk2(99999, 100000)], ['X', mk2(9.99, 10.0)]]);
  map.cross = new Map([['X/BTC', mk2(0.000101, 0.000102)]]);
  const t = arb.detectTri(map, 'bin', { ...cfg }, 0.1);
  assert.strictEqual(t.length, 1);
  assert.strictEqual(t[0].dir, 'fwd');
  assert.ok(Math.abs(t[0].gross - ((1 / 10) * 0.000101 * 99999 - 1) * 100) < 1e-9);
  assert.ok(Math.abs(t[0].quickNet - (t[0].gross - 0.3)) < 1e-9);
  // marché cohérent : rien à gagner
  const m2 = new Map([['BTC', mk2(99999, 100000)], ['X', mk2(9.99, 10.0)]]);
  m2.cross = new Map([['X/BTC', mk2(0.0000999, 0.0001)]]);
  assert.strictEqual(arb.detectTri(m2, 'bin', { ...cfg }, 0.1).length, 0);
  // sens inverse
  const m3 = new Map([['BTC', mk2(99999, 100000)], ['X', mk2(10.2, 10.21)]]);
  m3.cross = new Map([['X/BTC', mk2(0.0000999, 0.0001)]]);
  assert.strictEqual(arb.detectTri(m3, 'bin', { ...cfg }, 0.1)[0].dir, 'rev');
});

test('triangulaire : simulation sur carnets, frais, profondeur et verdicts', () => {
  const books = {
    u: { asks: [[10, 1e6]], bids: [[9.99, 1e6]] },
    c: { asks: [[0.000102, 1e6]], bids: [[0.000101, 1e6]] },
    b: { asks: [[100000, 100]], bids: [[99999, 100]] },
  };
  const s = arb.simulateTri(books, 'fwd', 100, 0.1);
  const expected = 100 * (1 / 10) * 0.000101 * 99999 * 0.999 ** 3;
  assert.ok(Math.abs(s.out - expected) < 1e-6 && s.filled);
  assert.strictEqual(arb.judgeTri({}, s, cfg).verdict, 'ok');
  const thin = arb.simulateTri({ ...books, u: { asks: [[10, 1]], bids: [[9.99, 1]] } }, 'fwd', 100, 0.1);
  assert.strictEqual(arb.judgeTri({}, thin, cfg).verdict, 'thin');
  const loss = arb.simulateTri(books, 'fwd', 100, 0.5);
  assert.strictEqual(arb.judgeTri({}, loss, { ...cfg, minNetPct: 5 }).verdict, loss.net <= 0 ? 'unprofitable' : 'weak');
  assert.strictEqual(arb.judgeTri({}, null, cfg).verdict, 'unverified');
});
