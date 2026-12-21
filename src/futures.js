'use strict';
// Analyse du funding des perpétuels : portage (spot + short perp) et écart entre exchanges.
const annual = (r) => r.rate * (24 / (r.hours || 8)) * 365 * 100; // % par an (composition ignorée)

function analyze(rowsByEx, cfg) {
  const byCoin = new Map();
  for (const [ex, rows] of Object.entries(rowsByEx)) {
    for (const r of rows) {
      if (!Number.isFinite(r.rate) || !r.coin || !(r.vol >= cfg.minVol)) continue;
      if (!byCoin.has(r.coin)) byCoin.set(r.coin, []);
      byCoin.get(r.coin).push({ ex, rate: r.rate, hours: r.hours, annual: annual(r), mark: r.mark, index: r.index, vol: r.vol });
    }
  }
  const carry = [], spread = [];
  const feeOf = (ex) => cfg.futFees[ex] ?? 0.06;
  for (const [coin, rs] of byCoin) {
    rs.sort((a, b) => b.annual - a.annual);
    const top = rs[0], low = rs[rs.length - 1];
    const basis = top.mark && top.index ? (top.mark / top.index - 1) * 100 : null;
    if (top.annual > 0) {
      // ouverture + fermeture : achat spot + vente perp, puis l'inverse = 2 × (frais spot + frais perp)
      const cost = 2 * ((cfg.spotFees[top.ex] ?? 0.1) + feeOf(top.ex));
      const perDay = top.annual / 365;
      carry.push({ coin, ex: top.ex, annual: top.annual, rate: top.rate, hours: top.hours, basis, cost, breakevenDays: perDay > 0 ? cost / perDay : null, vol: top.vol, rates: rs, flags: top.annual > 300 ? ['extreme'] : (top.hours !== 8 ? ['interval'] : []) });
    }
    if (rs.length >= 2 && top.annual - low.annual > 0) {
      const cost = 2 * (feeOf(top.ex) + feeOf(low.ex));
      const diff = top.annual - low.annual, perDay = diff / 365;
      spread.push({ coin, shortEx: top.ex, longEx: low.ex, annual: diff, cost, breakevenDays: perDay > 0 ? cost / perDay : null, rates: rs, vol: Math.min(top.vol, low.vol), flags: diff > 300 ? ['extreme'] : [] });
    }
  }
  carry.sort((a, b) => b.annual - a.annual);
  spread.sort((a, b) => b.annual - a.annual);
  return { carry: carry.slice(0, 60), spread: spread.slice(0, 60), coins: byCoin.size };
}

module.exports = { analyze, annual };
