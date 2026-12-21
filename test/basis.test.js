'use strict';
const test = require('node:test');
const assert = require('node:assert');
const B = require('../src/basis');

const cfg = { ...B.DEFAULT_BASIS };
const q = (spot, perp, hs = 0.0005) => ({ spotBid: spot * (1 - hs), spotAsk: spot * (1 + hs), perpBid: perp * (1 - hs), perpAsk: perp * (1 + hs) });
const F = (rate, time = 1000) => ({ rate, time });

test('spreads : entrée au ask spot / bid perp, sortie inversée ; profit réaliste < formule simple', () => {
  const a = B.analyze({ spotBid: 99.9, spotAsk: 100, perpBid: 100.8, perpAsk: 100.9 }, { rate: 0.0001 }, cfg);
  assert.ok(Math.abs(a.entry - 0.8) < 1e-9);
  assert.ok(Math.abs(a.exit - ((100.9 - 99.9) / 99.9) * 100) < 1e-9);
  assert.ok(Math.abs(a.profitUser - (0.8 - 0.15 + 0.01)) < 1e-9);
  assert.ok(Math.abs(a.profitReal - (0.8 - 0.05 - 0.3 + 0.01)) < 1e-9);
  assert.ok(a.profitReal < a.profitUser);
});

test('pas d’entrée sans profit suffisant, ni avec un funding négatif', () => {
  const s = B.freshState(cfg);
  assert.strictEqual(B.step(s, q(1, 1.002), F(0.0001), cfg, 1).length, 0);          // spread 0.2 % : trop petit
  assert.strictEqual(B.step(s, q(1, 1.01), F(-0.0002), cfg, 2).length, 0);          // bon spread mais funding négatif
  assert.ok(s.stats.blockedFunding >= 1);
  assert.ok(/funding négatif/.test(s.opps[s.opps.length - 1].action));
  assert.strictEqual(s.position, null);
});

test('entrée : taille limitée (jamais tout le capital, risque ≤ 1 %), levier x1', () => {
  const s = B.freshState(cfg);
  const ev = B.step(s, q(2, 2.02), F(0.0001), cfg, 1);
  assert.strictEqual(ev[0].type, 'entry');
  const p = s.position;
  assert.ok(p.notional <= 5.0001 && p.notional > 4.9, `notionnel ${p.notional}`); // 50 % de 10 $
  assert.ok(p.notional * (cfg.stopPct + 0.3) / 100 <= 0.2 + 1e-9);                 // 1 % de 20 $
  assert.ok(Math.abs(p.qty * 2.001 - p.notional) < 0.01);
  // une seule position à la fois
  assert.strictEqual(B.step(s, q(2, 2.02), F(0.0001), cfg, 2).length, 0);
});

test('sortie quand le spread se referme : P&L = base + funding − frais, soldes mis à jour', () => {
  const s = B.freshState(cfg);
  B.step(s, q(2, 2.02), F(0.0003, 5000), cfg, 1000); // prochain funding à t = 5000
  const entrySpread = s.position.entrySpread;
  // la période se termine (taux 0.03 %) : la position existait, elle encaisse ; puis le spread retombe
  B.step(s, q(2, 2.02), F(0.0003, 9000), cfg, 5100);
  assert.ok(s.position.funding > 0);
  const ev = B.step(s, q(2, 2.0003, 0), F(0.0003, 9000), cfg, 6000);
  assert.strictEqual(ev[0].type, 'exit');
  const t = ev[0].trade;
  assert.ok(/Spread revenu/.test(t.reason));
  assert.ok(t.basisPnl > 0 && t.funding > 0 && t.fees > 0);
  assert.ok(Math.abs(t.net - (t.basisPnl + t.funding - t.fees)) < 1e-4);
  assert.ok(Math.abs(s.bal.binance + s.bal.okx - 20 - t.net) < 1e-4);
  assert.ok(entrySpread > 0.7 && s.position === null);
});

test('sorties : funding négatif, stop d’urgence, durée maximale', () => {
  const run = (second, now2) => {
    const s = B.freshState(cfg);
    B.step(s, q(2, 2.02), F(0.0001, 1000), cfg, 1000);
    assert.ok(s.position);
    return B.step(s, second.q, second.f, cfg, now2)[0];
  };
  assert.ok(/Funding devenu négatif/.test(run({ q: q(2, 2.02), f: F(-0.0001, 1000) }, 2000).trade.reason));
  const stop = run({ q: q(2, 2.05, 0.0005), f: F(0.0001, 1000) }, 2000); // spread 2.5 % : il s'élargit de plus de 1 %
  assert.ok(/Stop d’urgence/.test(stop.trade.reason));
  assert.ok(stop.trade.net < 0);
  assert.ok(Math.abs(stop.trade.net) <= 0.2, 'perte ≤ 1 % du capital'); // 20 $ de capital
  assert.ok(/Durée maximale/.test(run({ q: q(2, 2.02), f: F(0.0001, 1000) }, 1000 + 24 * 3600000 + 1).trade.reason));
});

test('rééquilibrage signalé quand un côté tombe sous 40 %', () => {
  const s = B.freshState({ ...cfg, binanceUsd: 10, okxUsd: 10 });
  s.bal = { binance: 13, okx: 7 };
  s.position = { openedAt: 0, qty: 1, spotPx: 2, perpPx: 2, notional: 2, notionalNow: 2, entrySpread: 1, entryFeeSpot: 0, entryFeePerp: 0, funding: 0 };
  B.step(s, { spotBid: 2, spotAsk: 2, perpBid: 2, perpAsk: 2 }, F(0.0001, 1), cfg, 10); // spread 0 : sortie
  assert.strictEqual(s.rebalance.needed, true);
  assert.strictEqual(s.rebalance.from, 'Binance');
});

test('résumé : jours de test, statistiques et taux de réussite', () => {
  const s = B.freshState(cfg); s.running = true; s.startedAt = 1;
  B.step(s, q(1, 1.0001), F(0.0001), cfg, 1);
  const sm = B.summary(s, cfg, 1 + 3 * 86400000);
  assert.strictEqual(sm.days, 3);
  assert.strictEqual(sm.doneDays, false);
  assert.strictEqual(sm.stats.scans, 1);
  assert.strictEqual(sm.stats.winRate, null);
});
