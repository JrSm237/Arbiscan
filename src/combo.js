'use strict';
// Combiné (mode papier) : chaque opportunité « EXÉCUTABLE » entre exchanges est simulée UNE fois, avec une couverture :
//   1. achat spot sur l'exchange A  +  short du perpétuel (levier x1) sur un exchange choisi selon l'opportunité
//   2. « transfert » de la pièce vers l'exchange B (délai simulé, frais de retrait inclus si connus)
//   3. vente spot sur B  +  rachat du perpétuel
// Le short fige le prix pendant le transfert ; on compare au résultat qu'on aurait eu sans couverture.

const DEFAULT_COMBO = {
  capital: 100,        // capital papier total (USDT)
  tradeUsd: 20,        // montant par opportunité
  maxOpen: 2,          // opportunités simultanées
  transferMin: 10,     // durée simulée du transfert (minutes)
  perpFeePct: 0.05,    // frais taker du perpétuel
  hedgeMaxSpreadPct: 0.3, // spread maximum accepté sur le perpétuel de couverture
  cooldownMin: 30,     // une même opportunité n'est rejouée qu'après ce délai d'absence
  paperDays: 7,
};

function freshState(cfg) {
  return { running: false, startedAt: 0, start: cfg.capital, positions: [], trades: [], done: {}, stats: { opened: 0, noHedge: 0, waitingPrice: 0 } };
}

// Choix de l'exchange du perpétuel : celui de l'achat en priorité, puis les autres ; funding négatif ou spread trop large écartés
async function pickHedge(coin, buyEx, ex, cfg) {
  const order = [...new Set([buyEx, 'binance', 'okx', 'bitget', 'gate'])].filter((id) => ex.PERP[id]);
  for (const id of order) {
    try {
      const [q, f] = await Promise.all([ex.PERP[id].quote(coin), ex.PERP[id].funding(coin)]);
      if (!(q.bid > 0 && q.ask >= q.bid)) continue;
      if (((q.ask - q.bid) / q.bid) * 100 > cfg.hedgeMaxSpreadPct) continue;
      if (f.rate < 0) continue; // le short paierait du funding
      return { ex: id, bid: q.bid, ask: q.ask, rate: f.rate, time: f.time };
    } catch (_) { /* pas de perpétuel sur cet exchange */ }
  }
  return null;
}

function open(opp, hedge, cfg, now) {
  const sim = opp.sim, usd = Math.min(cfg.tradeUsd, sim.capital);
  const qtyBought = usd / sim.avgBuy;
  const qtyNet = qtyBought * (1 - opp.feeB / 100);              // frais d'achat prélevés en pièce
  const wf = opp.wallets && opp.wallets.buy && opp.wallets.buy.fee != null ? opp.wallets.buy.fee : null;
  return {
    id: `${opp.key}@${now}`, key: opp.key, coin: opp.coin, buyEx: opp.buyEx, sellEx: opp.sellEx, hedgeEx: hedge.ex,
    usd, qty: qtyNet, spotPx: sim.avgBuy, perpPx: hedge.bid, feeBuy: opp.feeB, feeSell: opp.feeS, wf, wfKnown: wf != null,
    gross: opp.gross, expectedNet: sim.netPrePct, slipSell: sim.slipSell || 0, rate: hedge.rate, fundingTime: hedge.time,
    perpFeeIn: qtyNet * hedge.bid * cfg.perpFeePct / 100, openedAt: now, dueAt: now + cfg.transferMin * 60000,
  };
}

// ex : { sellBid (prix de vente sur B au moment d'arriver), perpAsk }
function settle(pos, ex, cfg, now) {
  const sellPx = ex.sellBid * (1 - pos.slipSell / 100);
  const delivered = Math.max(0, pos.qty - (pos.wf || 0));
  const proceeds = delivered * sellPx * (1 - pos.feeSell / 100);
  const spotPnl = proceeds - pos.usd;
  const perpPnl = pos.qty * (pos.perpPx - ex.perpAsk);
  const perpFees = pos.perpFeeIn + pos.qty * ex.perpAsk * cfg.perpFeePct / 100;
  const funding = pos.fundingTime && pos.fundingTime > pos.openedAt && pos.fundingTime <= now ? pos.qty * pos.perpPx * pos.rate : 0;
  const net = spotPnl + perpPnl - perpFees + funding;
  return {
    id: pos.id, coin: pos.coin, buyEx: pos.buyEx, sellEx: pos.sellEx, hedgeEx: pos.hedgeEx, usd: +pos.usd.toFixed(2),
    openedAt: pos.openedAt, closedAt: now, gross: +pos.gross.toFixed(3), expectedNet: +pos.expectedNet.toFixed(3),
    exitSell: +sellPx.toFixed(8), wf: pos.wf, wfKnown: pos.wfKnown,
    spotPnl: +spotPnl.toFixed(4), hedgePnl: +perpPnl.toFixed(4), fees: +perpFees.toFixed(4), funding: +funding.toFixed(4),
    net: +net.toFixed(4), netPct: +((net / pos.usd) * 100).toFixed(3), unhedged: +spotPnl.toFixed(4),
  };
}

function summary(s, cfg, now) {
  const t = s.trades, net = t.reduce((a, x) => a + x.net, 0), unh = t.reduce((a, x) => a + x.unhedged, 0);
  const days = s.startedAt ? (now - s.startedAt) / 86400000 : 0;
  return {
    running: s.running, startedAt: s.startedAt, days: +days.toFixed(2), paperDays: cfg.paperDays, doneDays: days >= cfg.paperDays,
    equity: s.start + net, start: s.start, pnl: net, positions: s.positions, trades: t.slice(-50).reverse(),
    stats: { ...s.stats, closed: t.length, wins: t.filter((x) => x.net > 0).length, net, unhedged: unh, hedgeValue: net - unh, winRate: t.length ? (t.filter((x) => x.net > 0).length / t.length) * 100 : null },
  };
}

module.exports = { DEFAULT_COMBO, freshState, pickHedge, open, settle, summary };
