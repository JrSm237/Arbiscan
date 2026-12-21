'use strict';
// Logique d'arbitrage pure (sans réseau) : détection, vérification par carnet d'ordres, verdict.

const median = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const mid = (q) => (q.bid + q.ask) / 2;
const spreadPct = (q) => ((q.ask - q.bid) / q.ask) * 100;

// Filtres de base sur une cotation : renvoie null si elle est utilisable, sinon la raison du rejet
function rejectQuote(q, cfg) {
  if (!(q.bid > 0 && q.ask > 0)) return 'prix nul';
  if (q.ask < q.bid) return 'carnet croisé';
  if (spreadPct(q) > cfg.maxSpreadPct) return 'spread trop large';
  if (q.vol < cfg.minVolume) return 'volume faible';
  const m = mid(q);
  if (q.last > 0 && Math.abs(q.last - m) / m > Math.max(0.02, (3 * spreadPct(q)) / 100)) return 'prix périmé'; // dernier échange loin du carnet
  return null;
}

// markets : { exchangeId: Map(base -> ticker) }. Renvoie les écarts bruts triés + statistiques de filtrage.
function detect(markets, cfg) {
  const byCoin = new Map();
  const rejected = {};
  const black = new Set((cfg.blacklist || []).map((s) => s.toUpperCase()));
  for (const [ex, m] of Object.entries(markets)) {
    if (cfg.exchanges && cfg.exchanges[ex] === false) continue;
    for (const [coin, q] of m) {
      if (black.has(coin)) continue;
      const why = rejectQuote(q, cfg);
      if (why) { rejected[why] = (rejected[why] || 0) + 1; continue; }
      if (!byCoin.has(coin)) byCoin.set(coin, []);
      byCoin.get(coin).push({ ex, ...q });
    }
  }
  const out = [];
  for (const [coin, qs] of byCoin) {
    if (qs.length < 2) continue;
    const med = median(qs.map(mid));
    const cands = [];
    for (const b of qs) for (const s of qs) {
      if (b.ex === s.ex || s.bid <= b.ask) continue;
      cands.push({ buy: b, sell: s, gross: (s.bid / b.ask - 1) * 100 });
    }
    cands.sort((x, y) => y.gross - x.gross);
    for (const c of cands.slice(0, 2)) {
      if (c.gross < cfg.minGrossPct) continue;
      const feeB = cfg.fees[c.buy.ex] ?? 0.1, feeS = cfg.fees[c.sell.ex] ?? 0.1;
      const others = qs.filter((q) => q.ex !== c.buy.ex && q.ex !== c.sell.ex);
      let nearSell = 0, nearBuy = 0;
      for (const o of others) (Math.abs(mid(o) - c.sell.bid) < Math.abs(mid(o) - c.buy.ask) ? nearSell++ : nearBuy++);
      const flags = [];
      if (nearSell >= 2 && nearBuy === 0) flags.push('isolated_buy');
      if (nearBuy >= 2 && nearSell === 0) flags.push('isolated_sell');
      if (c.gross >= cfg.suspectGrossPct) flags.push('big_gap');
      if (c.gross >= cfg.collisionPct) flags.push('collision');
      out.push({
        key: `${coin}|${c.buy.ex}|${c.sell.ex}`, coin, buyEx: c.buy.ex, sellEx: c.sell.ex,
        buy: c.buy.ask, sell: c.sell.bid, gross: c.gross, quickNet: c.gross - feeB - feeS, feeB, feeS,
        buyVol: c.buy.vol, sellVol: c.sell.vol, buySpread: spreadPct(c.buy), sellSpread: spreadPct(c.sell),
        buyTop: c.buy.askQty ? c.buy.askQty * c.buy.ask : null, sellTop: c.sell.bidQty ? c.sell.bidQty * c.sell.bid : null,
        venues: qs.length, median: med, flags,
      });
    }
  }
  out.sort((a, b) => b.quickNet - a.quickNet);
  return { list: out, rejected, coins: byCoin.size };
}

// ---------------------------------------------------------------- carnets d'ordres
// Achète avec `quote` USDT en parcourant les ventes (asks)
function buyWithQuote(asks, quote) {
  let left = quote, base = 0;
  for (const [p, q] of asks) {
    const cost = p * q;
    if (cost >= left) { base += left / p; left = 0; break; }
    base += q; left -= cost;
  }
  const spent = quote - left;
  return { base, spent, avg: base ? spent / base : 0, filled: left <= quote * 1e-9 };
}
// Vend `base` unités en parcourant les achats (bids)
function sellBase(bids, qty) {
  let left = qty, quote = 0;
  for (const [p, q] of bids) {
    if (q >= left) { quote += left * p; left = 0; break; }
    quote += q * p; left -= q;
  }
  const sold = qty - left;
  return { quote, sold, avg: sold ? quote / sold : 0, filled: left <= qty * 1e-9 };
}

// Rentabilité réelle pour un capital donné
//  netPre  : fonds déjà placés sur les deux exchanges (aucun transfert)
//  netXfer : avec transfert de la pièce (frais de retrait en pièce, si connus)
function simulate(books, capital, feeB, feeS, withdrawFee) {
  const b = buyWithQuote(books.buy.asks, capital);
  if (!b.spent) return { capital, fillBuy: 0, fillSell: 0, netPre: -capital, netPrePct: -100, netXfer: null, avgBuy: 0, avgSell: 0, slipBuy: 0, slipSell: 0 };
  const qty = b.base * (1 - feeB / 100);
  const s = sellBase(books.sell.bids, qty);
  const proceeds = s.quote * (1 - feeS / 100);
  const netPre = proceeds - b.spent;
  let netXfer = null;
  if (withdrawFee != null) {
    const s2 = sellBase(books.sell.bids, Math.max(0, qty - withdrawFee));
    netXfer = s2.quote * (1 - feeS / 100) - b.spent;
  }
  const bestAsk = books.buy.asks[0][0], bestBid = books.sell.bids[0][0];
  return {
    capital, fillBuy: b.spent / capital, fillSell: qty ? s.sold / qty : 0,
    netPre, netPrePct: (netPre / b.spent) * 100, netXfer, netXferPct: netXfer == null ? null : (netXfer / b.spent) * 100,
    avgBuy: b.avg, avgSell: s.avg, slipBuy: (b.avg / bestAsk - 1) * 100, slipSell: (1 - s.avg / bestBid) * 100,
    bestAsk, bestBid,
  };
}

const SIZES = [25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 25000];
function bestSize(books, feeB, feeS) {
  let best = { size: 0, net: 0 }, maxPositive = 0;
  for (const sz of SIZES) {
    const r = simulate(books, sz, feeB, feeS, null);
    if (r.fillBuy < 0.99 || r.fillSell < 0.99) break;
    if (r.netPre > 0) maxPositive = sz;
    if (r.netPre > best.net) best = { size: sz, net: r.netPre };
  }
  return { size: best.size, net: best.net, maxPositive };
}

// ---------------------------------------------------------------- verdict
const VERDICTS = {
  ok: { label: 'EXÉCUTABLE', rank: 0 },
  weak: { label: 'FAIBLE', rank: 1 },
  unverified: { label: 'À VÉRIFIER', rank: 2 },
  thin: { label: 'TROP FIN', rank: 3 },
  suspect: { label: 'SUSPECT', rank: 4 },
  unprofitable: { label: 'NON RENTABLE', rank: 5 },
  trap: { label: 'PIÈGE', rank: 6 },
};

// c : candidat ; v : { sim, bestSize, wallets:{buy,sell}, buyBook/sellBook, tickerDrift } (ou null si non vérifié) ; age en minutes
function judge(c, v, cfg, ageMin = 0) {
  const reasons = [];
  const flags = [...c.flags];
  if (ageMin >= cfg.persistMin && c.gross >= 1) flags.push('persistent');
  const W = v && v.wallets;
  const blockedBuyW = W && W.buy && W.buy.withdraw === false;
  const blockedSellD = W && W.sell && W.sell.deposit === false;
  const blockedBuyD = W && W.buy && W.buy.deposit === false;
  const blockedSellW = W && W.sell && W.sell.withdraw === false;
  if (blockedBuyW) reasons.push(`Retrait suspendu sur ${c.buyEx.toUpperCase()}`);
  if (blockedSellD) reasons.push(`Dépôt suspendu sur ${c.sellEx.toUpperCase()}`);
  if (blockedBuyD || blockedSellW) reasons.push('Rééquilibrage impossible (dépôt/retrait fermé)');
  if (flags.includes('isolated_buy')) reasons.push(`${c.buyEx.toUpperCase()} est seul à ce prix : les autres exchanges sont d’accord avec le prix de vente`);
  if (flags.includes('isolated_sell')) reasons.push(`${c.sellEx.toUpperCase()} est seul à ce prix : les autres exchanges sont d’accord avec le prix d’achat`);
  if (flags.includes('collision')) reasons.push('Écart énorme : possible pièces différentes sous le même symbole');
  else if (flags.includes('big_gap')) reasons.push(`Écart brut supérieur à ${cfg.suspectGrossPct} % : rarement réel`);
  if (flags.includes('persistent')) reasons.push(`Écart présent depuis ${Math.round(ageMin)} min : un vrai écart se referme vite`);
  if (v && v.drift > 1) reasons.push(`Prix du carnet différent du ticker (${v.drift.toFixed(1)} %) : donnée périmée`);

  if (!v) return { verdict: 'unverified', reasons, flags };
  const sim = v.sim;
  const strong = blockedBuyW || blockedSellD || blockedBuyD || blockedSellW;
  if (strong || (v.drift > 3)) return { verdict: 'trap', reasons, flags };
  if (sim.fillBuy < 0.98 || sim.fillSell < 0.98) { reasons.push(`Profondeur insuffisante pour ${cfg.capital} $ (achat ${Math.round(sim.fillBuy * 100)} %, vente ${Math.round(sim.fillSell * 100)} %)`); return { verdict: 'thin', reasons, flags }; }
  if (sim.netPre <= 0) { reasons.push(`Après frais et glissement : ${sim.netPre.toFixed(2)} $`); return { verdict: 'unprofitable', reasons, flags }; }
  const bad = flags.some((f) => ['isolated_buy', 'isolated_sell', 'collision', 'big_gap', 'persistent'].includes(f));
  if (bad) return { verdict: 'suspect', reasons, flags };
  if (sim.netPrePct < cfg.minNetPct) { reasons.push(`Gain net ${sim.netPrePct.toFixed(2)} % sous le seuil de ${cfg.minNetPct} %`); return { verdict: 'weak', reasons, flags }; }
  if (W && (!W.buy || !W.sell)) reasons.push('Statut dépôt/retrait non disponible sans clé API : à vérifier sur l’exchange');
  else if (!W) reasons.push('Statut dépôt/retrait non vérifié');
  if (sim.netXfer != null && sim.netXfer <= 0) reasons.push('Avec transfert de la pièce, les frais de retrait annulent le gain');
  return { verdict: 'ok', reasons, flags };
}

module.exports = { detect, rejectQuote, buyWithQuote, sellBase, simulate, bestSize, judge, VERDICTS, median, mid, spreadPct };
