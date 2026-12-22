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
  watch: 5,              // nombre de pièces relues en continu (les plus grands écarts)
  fastMs: 2000,          // fréquence de lecture rapide (carnet de A + perpétuels)
  minProfitPct: 0.3,     // profit net réaliste minimum (frais aller-retour compris) pour entrer
  exitSpreadPct: 0.05,   // sortie quand l'écart retombe sous ce niveau
  stopPct: 1,            // stop d'urgence : perte latente sur l'écart
  maxHours: 24,
  perpFeePct: 0.05,      // frais taker du perpétuel
  hedgeMaxSpreadPct: 0.3, // spread maximum accepté sur le perpétuel
  minVolume: 500000,     // volume spot 24 h minimum (USDT) sur l'exchange A
  maxSpotSpreadPct: 0.5, // spread acheteur-vendeur maximum du spot de A
  maxEntryPct: 3,        // écart d'entrée maximum : au-delà, c'est presque toujours un piège
  maxInstantLossPct: 1,  // coût de sortie immédiat maximum (spot au prix de vente, perpétuel au prix d'achat)
  persistSec: 20,        // l'opportunité doit rester valide ce nombre de secondes avant l'entrée
  stopConfirmMs: 5000,   // le stop doit être dépassé en continu pendant ce délai
  banHours: 6,           // une pièce qui fait perdre est écartée pendant ce délai
  cooldownMin: 30,       // une même opportunité n'est rejouée qu'après ce délai d'absence
  paperDays: 7,
};

function freshState(cfg) {
  return { running: false, startedAt: 0, start: cfg.capital, positions: [], trades: [], done: {}, ban: {}, stats: { opened: 0, noPerp: 0, lowProfit: 0, negFunding: 0, thin: 0, illiquid: 0, bigGap: 0, instantLoss: 0, banned: 0, fundingPaid: 0, fundingReceived: 0 } };
}

const { buyWithQuote, sellBase } = require('./arb');

const usdQty = (usd, px) => usd / px;

// Évaluation : écart entre le spot de A (prix moyen réel du carnet pour le montant) et le perpétuel de B
function evaluate(book, perp, f, feeA, cfg) {
  const b = buyWithQuote(book.asks, cfg.tradeUsd);
  if (!b.filled || !(b.avg > 0)) return null; // carnet trop mince pour ce montant
  const avg = b.avg, slip = (avg / book.asks[0][0] - 1) * 100;
  const entry = ((perp.bid - avg) / avg) * 100, rate = f ? f.rate * 100 : 0, roundTrip = 2 * (feeA + cfg.perpFeePct);
  // coût de sortie immédiat : on revendrait la même quantité au prix de vente du carnet et on rachèterait le perpétuel à son prix d'achat
  let exitNow = null;
  if (book.bids && book.bids.length) { const q = sellBase(book.bids, usdQty(cfg.tradeUsd, avg)); if (q.filled) exitNow = ((perp.ask - q.avg) / q.avg) * 100; }
  return { avg, slip, entry, rate, roundTrip, exitNow, instantLoss: exitNow == null ? null : exitNow - entry, profit: entry - cfg.exitSpreadPct - roundTrip - slip + rate };
}

// c : { coin, buyEx, perpEx, feeA, perp:{bid,ask}, f:{rate,time}, a: évaluation }
function open(c, cfg, now) {
  const usd = cfg.tradeUsd, qtyNet = (usd / c.a.avg) * (1 - c.feeA / 100); // frais d'achat prélevés en pièce
  return {
    id: `${c.coin}|${c.buyEx}|${c.perpEx}@${now}`, key: `${c.coin}|${c.buyEx}|${c.perpEx}`, coin: c.coin, buyEx: c.buyEx, sellEx: c.perpEx, usd, qty: qtyNet,
    spotPx: c.a.avg, perpPx: c.perp.bid, feeA: c.feeA, slip: c.a.slip, entrySpread: c.a.entry, expected: c.a.profit,
    fundingTime: c.f.time, rate: c.f.rate, funding: 0, openedAt: now, last: null, fAt: now,
    perpFeeIn: qtyNet * c.perp.bid * cfg.perpFeePct / 100,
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
  const midExit = live.spotMid > 0 && live.perpMid > 0 ? ((live.perpMid - live.spotMid) / live.spotMid) * 100 : exit; // le stop se juge au prix du milieu
  pos.last = { exit, t: now };
  const lossNow = pos.entrySpread - midExit;
  if (lossNow <= -cfg.stopPct) { if (!pos.stopSince) pos.stopSince = now; } else pos.stopSince = 0; // doit durer stopConfirmMs
  let reason = null;
  if (pos.stopSince && now - pos.stopSince >= cfg.stopConfirmMs) reason = `Stop d’urgence : perte latente ${lossNow.toFixed(2)} %`;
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
