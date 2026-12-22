'use strict';
// Combiné (mode papier) : chaque opportunité « EXÉCUTABLE » entre exchanges est jouée UNE fois, sans aucun transfert.
//   • achat spot sur l'exchange A (le moins cher), avec les USDT déjà présents sur A
//   • short du perpétuel de la même pièce sur l'exchange B (le plus cher, limité à Binance / OKX / Bitget / Gate), levier x1
//   Delta-neutre : le gain vient de la fermeture de l'écart entre le spot de A et le perpétuel de B.
//   Sortie : écart refermé, funding négatif, stop d'urgence ou durée maximale.

const DEFAULT_COMBO = {
  capital: 100,          // capital papier total (USDT), réparti sur les exchanges
  tradeUsd: 20,          // montant du spot ; le même montant est mis en marge sur B (x1)
  maxOpen: 2,            // opportunités simultanées
  minProfitPct: 0.3,     // profit net réaliste minimum (frais aller-retour compris) pour entrer
  exitSpreadPct: 0.05,   // sortie quand l'écart retombe sous ce niveau
  stopPct: 1,            // stop d'urgence : perte latente sur l'écart
  maxHours: 24,
  perpFeePct: 0.05,      // frais taker du perpétuel
  hedgeMaxSpreadPct: 0.3, // spread maximum accepté sur le perpétuel
  cooldownMin: 30,       // une même opportunité n'est rejouée qu'après ce délai d'absence
  paperDays: 7,
};

function freshState(cfg) {
  return { running: false, startedAt: 0, start: cfg.capital, positions: [], trades: [], done: {}, stats: { opened: 0, noPerp: 0, lowProfit: 0, negFunding: 0, fundingPaid: 0, fundingReceived: 0 } };
}

// Évaluation d'une opportunité : écart entre le spot de A (prix moyen du carnet) et le perpétuel de B
function evaluate(opp, perp, f, cfg) {
  const spotPx = opp.sim.avgBuy;
  const entry = ((perp.bid - spotPx) / spotPx) * 100;
  const roundTrip = 2 * (opp.feeB + cfg.perpFeePct);
  const rate = f.rate * 100;
  return { entry, rate, roundTrip, profit: entry - cfg.exitSpreadPct - roundTrip - (opp.sim.slipBuy || 0) + rate };
}

function open(opp, perp, f, a, cfg, now) {
  const usd = cfg.tradeUsd, qtyNet = (usd / opp.sim.avgBuy) * (1 - opp.feeB / 100); // frais d'achat prélevés en pièce
  return {
    id: `${opp.key}@${now}`, key: opp.key, coin: opp.coin, buyEx: opp.buyEx, sellEx: opp.sellEx, usd, qty: qtyNet,
    spotPx: opp.sim.avgBuy, perpPx: perp.bid, feeA: opp.feeB, slip: opp.sim.slipBuy || 0, entrySpread: a.entry, expected: a.profit,
    fundingTime: f.time, rate: f.rate, funding: 0, openedAt: now, last: null,
    perpFeeIn: qtyNet * perp.bid * cfg.perpFeePct / 100,
  };
}

// Un contrôle de position : met à jour le funding, renvoie le trade clôturé ou null
// live : { spotBid (A), perpAsk (B), f: {rate,time} }
function check(pos, live, cfg, now) {
  const f = live.f;
  if (f && f.time && f.time !== pos.fundingTime) { // une période de funding vient de se terminer : le short encaisse (taux > 0) ou paie
    if (pos.fundingTime > pos.openedAt) pos.funding += pos.qty * live.perpAsk * pos.rate;
    pos.fundingTime = f.time;
  }
  if (f) pos.rate = f.rate;
  const exit = ((live.perpAsk - live.spotBid) / live.spotBid) * 100;
  pos.last = { exit, t: now };
  let reason = null;
  if (pos.entrySpread - exit <= -cfg.stopPct) reason = `Stop d’urgence : perte latente ${(pos.entrySpread - exit).toFixed(2)} %`;
  else if (f && f.rate < 0) reason = 'Funding devenu négatif';
  else if (exit < cfg.exitSpreadPct) reason = `Écart refermé à ${exit.toFixed(3)} %`;
  else if (now - pos.openedAt >= cfg.maxHours * 3600000) reason = `Durée maximale de ${cfg.maxHours} h`;
  if (!reason) return null;
  const proceeds = pos.qty * live.spotBid * (1 - pos.slip / 100) * (1 - pos.feeA / 100);
  const spotPnl = proceeds - pos.usd, perpPnl = pos.qty * (pos.perpPx - live.perpAsk);
  const fees = pos.perpFeeIn + (pos.qty * live.perpAsk * cfg.perpFeePct) / 100;
  const net = spotPnl + perpPnl - fees + pos.funding;
  return {
    id: pos.id, coin: pos.coin, buyEx: pos.buyEx, sellEx: pos.sellEx, usd: pos.usd, openedAt: pos.openedAt, closedAt: now, reason,
    entrySpread: +pos.entrySpread.toFixed(3), exitSpread: +exit.toFixed(3), expected: +pos.expected.toFixed(3),
    spotPnl: +spotPnl.toFixed(4), perpPnl: +perpPnl.toFixed(4), fees: +fees.toFixed(4), funding: +pos.funding.toFixed(4), net: +net.toFixed(4), netPct: +((net / pos.usd) * 100).toFixed(3),
  };
}

function summary(s, cfg, now) {
  const t = s.trades, net = t.reduce((a, x) => a + x.net, 0), days = s.startedAt ? (now - s.startedAt) / 86400000 : 0;
  const wins = t.filter((x) => x.net > 0).length;
  return {
    running: s.running, startedAt: s.startedAt, days: +days.toFixed(2), paperDays: cfg.paperDays, doneDays: days >= cfg.paperDays,
    equity: s.start + net, start: s.start, pnl: net, positions: s.positions, trades: t.slice(-50).reverse(),
    stats: { ...s.stats, closed: t.length, wins, net, winRate: t.length ? (wins / t.length) * 100 : null, funding: t.reduce((a, x) => a + x.funding, 0) },
  };
}

module.exports = { DEFAULT_COMBO, freshState, evaluate, open, check, summary };
