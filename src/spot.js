'use strict';
// Analyse spot (achat seulement) : EMA 12/50 + filtre EMA 200 + RSI + ATR pour le stop.
const ema = (v, p) => { const k = 2 / (p + 1); const o = []; let e = v[0]; for (let i = 0; i < v.length; i++) { e = i === 0 ? v[0] : v[i] * k + e * (1 - k); o.push(i < p - 1 ? null : e); } return o; };
function rsi(c, p = 14) {
  if (c.length <= p) return null;
  let g = 0, l = 0;
  for (let i = 1; i <= p; i++) { const d = c[i] - c[i - 1]; d >= 0 ? (g += d) : (l -= d); }
  g /= p; l /= p;
  for (let i = p + 1; i < c.length; i++) { const d = c[i] - c[i - 1]; g = (g * (p - 1) + Math.max(d, 0)) / p; l = (l * (p - 1) + Math.max(-d, 0)) / p; }
  return l === 0 ? 100 : 100 - 100 / (1 + g / l);
}
function atr(rows, p = 14) {
  if (rows.length <= p) return null;
  const tr = rows.map((r, i) => (i ? Math.max(r.h - r.l, Math.abs(r.h - rows[i - 1].c), Math.abs(r.l - rows[i - 1].c)) : r.h - r.l));
  let a = tr.slice(1, p + 1).reduce((x, y) => x + y, 0) / p;
  for (let i = p + 1; i < tr.length; i++) a = (a * (p - 1) + tr[i]) / p;
  return a;
}

// candles : du plus ancien au plus récent ; la dernière (en cours) est ignorée
function analyze(candles) {
  const rows = candles.slice(0, -1);
  if (rows.length < 60) return null;
  const c = rows.map((r) => r.c);
  const e12 = ema(c, 12), e50 = ema(c, 50), e200 = rows.length >= 210 ? ema(c, 200) : null;
  const i = rows.length - 1;
  const up = (k) => e12[k] != null && e50[k] != null && e12[k] > e50[k];
  let crossUp = false, crossDown = false;
  for (let k = 0; k < 3; k++) {
    if (up(i - k) && !up(i - k - 1)) crossUp = true;
    if (!up(i - k) && up(i - k - 1)) crossDown = true;
  }
  const close = c[i], r = rsi(c), a = atr(rows);
  const above200 = e200 ? close > e200[i] : null;
  let state = 'trend_down';
  if (crossUp && above200 !== false && (r == null || r < 75)) state = 'buy';
  else if (crossUp) state = 'weak_buy'; // croisement mais sous l'EMA 200 ou RSI trop haut
  else if (crossDown) state = 'exit';
  else if (up(i) && close > e50[i]) state = 'trend_up';
  const d = a ? 2 * a : null; // stop à 2 ATR
  return {
    state, close, ema12: e12[i], ema50: e50[i], ema200: e200 ? e200[i] : null, above200, rsi: r, atr: a,
    sl: d ? close - d : null, tp1: d ? close + d : null, tp2: d ? close + 2 * d : null, tp3: d ? close + 3 * d : null, slPct: d ? (d / close) * 100 : null,
    t: rows[i].t,
  };
}

module.exports = { analyze, ema, rsi, atr };
