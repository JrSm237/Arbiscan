'use strict';
// Spot vs Futures delta-neutre (mode papier) : achat spot sur Binance + short du perpétuel sur OKX, levier x1.
// Logique pure : aucune requête réseau, tout passe par step(state, quotes, funding, cfg, now).

const DEFAULT_BASIS = {
  coin: 'XRP',
  binanceUsd: 10,       // capital de test sur Binance (USDT)
  okxUsd: 10,           // capital de test sur OKX (USDT)
  tradePct: 50,         // part du capital engagée par trade (règle : jamais tout le capital sur un seul trade)
  minProfitPct: 0.4,    // profit net estimé minimum pour entrer
  spotFeePct: 0.1,
  perpFeePct: 0.05,
  exitSpreadPct: 0.05,  // sortie quand le spread retombe sous ce niveau
  stopPct: 1,           // stop d'urgence : perte latente sur la base (en % du notionnel)
  maxHours: 24,
  riskPct: 1,           // risque maximum par trade (% du capital total)
  paperDays: 7,
};

function freshState(cfg) {
  const b = cfg.binanceUsd, o = cfg.okxUsd;
  return {
    running: false, startedAt: 0, coin: cfg.coin,
    start: { binance: b, okx: o }, bal: { binance: b, okx: o },
    position: null, trades: [], opps: [],
    fundingTime: 0, fundingRate: 0,
    stats: { scans: 0, positive: 0, qualified: 0, blockedFunding: 0, maxSpread: null, sumSpread: 0, fundingPaid: 0, fundingReceived: 0 },
    lastOpp: { t: 0, action: '' }, rebalance: null,
  };
}

// Calcul des spreads et du profit estimé à partir des meilleurs prix
function analyze(q, f, cfg) {
  const entry = ((q.perpBid - q.spotAsk) / q.spotAsk) * 100;   // acheter spot à l'ask, vendre le perp au bid
  const exit = ((q.perpAsk - q.spotBid) / q.spotBid) * 100;    // revendre spot au bid, racheter le perp à l'ask
  const rate = f ? f.rate * 100 : 0;                           // % par période de funding ; positif = le short encaisse
  const roundTrip = 2 * (cfg.spotFeePct + cfg.perpFeePct);
  return {
    entry, exit, rate,
    // ta formule : spread − frais d'entrée (spot + futures) + funding d'une période
    profitUser: entry - (cfg.spotFeePct + cfg.perpFeePct) + rate,
    // formule réaliste : le gain n'existe que si le spread se referme, et les frais se paient aussi à la sortie
    profitReal: entry - cfg.exitSpreadPct - roundTrip + rate,
    roundTrip,
  };
}

const totalCap = (s) => s.bal.binance + s.bal.okx;
const fee = (cfg) => (cfg.spotFeePct + cfg.perpFeePct) / 100;

function logOpp(s, now, a, action) {
  if (s.lastOpp.action === action && now - s.lastOpp.t < 60000) return;
  s.lastOpp = { t: now, action };
  s.opps.push({ t: now, spread: +a.entry.toFixed(4), profitUser: +a.profitUser.toFixed(4), profitReal: +a.profitReal.toFixed(4), funding: +a.rate.toFixed(4), action });
  if (s.opps.length > 300) s.opps.shift();
}

function settleFunding(s, now) {
  const p = s.position;
  if (!p) return;
  // une période de funding vient de se terminer : si la position existait déjà, le funding est payé / encaissé
  if (p.openedAt < s.fundingTime) {
    const amount = p.notionalNow * s.fundingRate; // short : encaisse si le taux est positif
    p.funding += amount;
    if (amount >= 0) s.stats.fundingReceived += amount; else s.stats.fundingPaid += -amount;
  }
}

function close(s, q, a, cfg, now, reason) {
  const p = s.position;
  const spotExit = q.spotBid, perpExit = q.perpAsk;
  const spotPnl = p.qty * (spotExit - p.spotPx), perpPnl = p.qty * (p.perpPx - perpExit);
  const exitFees = p.qty * (spotExit * cfg.spotFeePct + perpExit * cfg.perpFeePct) / 100;
  const spotFees = p.entryFeeSpot + p.qty * spotExit * cfg.spotFeePct / 100;
  const perpFees = p.entryFeePerp + p.qty * perpExit * cfg.perpFeePct / 100;
  const net = spotPnl + perpPnl + p.funding - p.entryFeeSpot - p.entryFeePerp - exitFees;
  s.bal.binance += spotPnl - spotFees;
  s.bal.okx += perpPnl + p.funding - perpFees;
  const t = {
    openedAt: p.openedAt, closedAt: now, reason, coin: s.coin, notional: +p.notional.toFixed(4), qty: p.qty,
    entrySpread: +p.entrySpread.toFixed(4), exitSpread: +a.exit.toFixed(4),
    basisPnl: +(spotPnl + perpPnl).toFixed(5), funding: +p.funding.toFixed(5), fees: +(spotFees + perpFees).toFixed(5), net: +net.toFixed(5), netPct: +((net / p.notional) * 100).toFixed(4),
  };
  s.trades.push(t);
  if (s.trades.length > 300) s.trades.shift();
  s.position = null;
  // rééquilibrage : un côté ne doit pas tomber sous 40 % du capital total
  const tot = totalCap(s), lo = Math.min(s.bal.binance, s.bal.okx);
  s.rebalance = tot > 0 && lo / tot < 0.4 ? { needed: true, from: s.bal.binance > s.bal.okx ? 'Binance' : 'OKX', to: s.bal.binance > s.bal.okx ? 'OKX' : 'Binance', amount: +((Math.max(s.bal.binance, s.bal.okx) - tot / 2)).toFixed(2) } : { needed: false };
  return t;
}

// Un cycle de décision. Renvoie la liste des événements ({type:'entry'|'exit', ...}).
function step(s, q, f, cfg, now) {
  const ev = [];
  if (!(q && q.spotBid > 0 && q.spotAsk > 0 && q.perpBid > 0 && q.perpAsk > 0)) return ev;
  const a = analyze(q, f, cfg);
  s.stats.scans++;
  s.stats.sumSpread += a.entry;
  if (s.stats.maxSpread == null || a.entry > s.stats.maxSpread) s.stats.maxSpread = a.entry;
  if (a.entry > 0) s.stats.positive++;

  // nouvelle période de funding : on règle la précédente
  if (f && f.time && f.time !== s.fundingTime) {
    if (s.fundingTime) settleFunding(s, now);
    s.fundingTime = f.time;
  }
  if (f) s.fundingRate = f.rate;
  if (s.position) s.position.notionalNow = s.position.qty * q.perpBid;

  const p = s.position;
  if (p) {
    let reason = null;
    const basisPnlPct = p.entrySpread - a.exit; // gain latent sur la base, en % du notionnel
    if (basisPnlPct <= -cfg.stopPct) reason = `Stop d’urgence : perte latente ${basisPnlPct.toFixed(2)} %`;
    else if (f && f.rate < 0) reason = 'Funding devenu négatif';
    else if (a.exit < cfg.exitSpreadPct) reason = `Spread revenu à ${a.exit.toFixed(3)} %`;
    else if (now - p.openedAt >= cfg.maxHours * 3600000) reason = `Durée maximale de ${cfg.maxHours} h`;
    if (reason) ev.push({ type: 'exit', trade: close(s, q, a, cfg, now, reason) });
    return ev;
  }

  if (!(a.profitReal >= cfg.minProfitPct)) return ev;
  s.stats.qualified++;
  if (!f) { logOpp(s, now, a, 'ignorée : funding inconnu'); return ev; }
  if (f.rate < 0) { s.stats.blockedFunding++; logOpp(s, now, a, 'ignorée : funding négatif'); return ev; }

  // taille : jamais tout le capital, jamais plus que 1 % de risque
  const side = Math.min(s.bal.binance, s.bal.okx);
  const byCapital = (side * cfg.tradePct) / 100;
  const lossFactor = (cfg.stopPct + a.roundTrip) / 100;
  const byRisk = (totalCap(s) * cfg.riskPct / 100) / lossFactor;
  const notional = Math.min(byCapital, byRisk);
  if (!(notional > 0.5)) { logOpp(s, now, a, 'ignorée : capital insuffisant'); return ev; }

  const qty = notional / q.spotAsk;
  s.position = {
    openedAt: now, qty, spotPx: q.spotAsk, perpPx: q.perpBid, notional, notionalNow: qty * q.perpBid, entrySpread: a.entry,
    entryFeeSpot: notional * cfg.spotFeePct / 100, entryFeePerp: qty * q.perpBid * cfg.perpFeePct / 100, funding: 0,
  };
  logOpp(s, now, a, 'ENTRÉE (papier)');
  ev.push({ type: 'entry', position: s.position, analysis: a });
  return ev;
}

function summary(s, cfg, now) {
  const closed = s.trades, wins = closed.filter((t) => t.net > 0).length;
  const net = closed.reduce((x, t) => x + t.net, 0);
  const days = s.startedAt ? (now - s.startedAt) / 86400000 : 0;
  return {
    running: s.running, startedAt: s.startedAt, days: +days.toFixed(2), paperDays: cfg.paperDays, doneDays: days >= cfg.paperDays,
    bal: s.bal, start: s.start, equity: totalCap(s), pnl: totalCap(s) - (s.start.binance + s.start.okx), position: s.position,
    trades: closed.slice(-50).reverse(), opps: s.opps.slice(-60).reverse(), rebalance: s.rebalance, coin: s.coin,
    stats: { ...s.stats, maxSpread: s.stats.scans ? s.stats.maxSpread : null, avgSpread: s.stats.scans ? s.stats.sumSpread / s.stats.scans : null, trades: closed.length, wins, net, winRate: closed.length ? wins / closed.length * 100 : null },
  };
}

module.exports = { DEFAULT_BASIS, freshState, analyze, step, summary, close };
