'use strict';
// Connecteurs d'exchanges : API publiques uniquement (aucune clé, aucune dépendance).
// Ticker normalisé : { bid, ask, bidQty, askQty, last, vol (USDT sur 24 h), chg (% 24 h) }
const UA = { 'user-agent': 'ArbiScan/2.0', accept: 'application/json' };

async function getJson(url, timeout = 9000) {
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(timeout) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

// Extrait une liste d'une réponse d'exchange ; si elle manque (blocage régional, erreur API), l'erreur affichée est le message de l'exchange
function need(j, pick) {
  let v; try { v = pick(j); } catch (_) { v = null; }
  if (!Array.isArray(v)) throw new Error(String((j && (j.retMsg || j.msg || j.message || j.code)) || 'réponse inattendue') + (j && j.retCode ? ` (code ${j.retCode})` : ''));
  return v;
}
const n = (x) => { const v = Number(x); return Number.isFinite(v) && v > 0 ? v : 0; };
const nn = (x) => { const v = Number(x); return Number.isFinite(v) ? v : null; };
const STABLE = new Set(['USDT', 'USDC', 'DAI', 'TUSD', 'FDUSD', 'USDP', 'USDE', 'PYUSD', 'BUSD', 'USD1', 'USDD', 'EUR', 'EURT', 'GBP', 'AEUR', 'XUSD', 'USDJ', 'UST', 'USTC']);
const junk = (b) => !b || STABLE.has(b) || /\d[LS]$/.test(b) || /(BULL|BEAR)$/.test(b) || !/^[A-Z0-9]{2,15}$/.test(b);

// Convertit une liste brute en Map(base -> ticker) pour les paires cotées en USDT.
// Les paires cotées en BTC / ETH (arbitrage triangulaire) sont rangées dans map.cross : 'ETH/BTC' -> ticker
function collect(rows, pick) {
  const m = new Map();
  m.cross = new Map();
  for (const row of rows) {
    const t = pick(row);
    if (!t || junk(t.base)) continue;
    if (!(t.bid > 0 && t.ask > 0)) continue;
    const o = { bid: t.bid, ask: t.ask, bidQty: t.bidQty || null, askQty: t.askQty || null, last: t.last || 0, vol: t.vol || 0, chg: t.chg == null ? null : t.chg };
    if (t.quote === 'USDT') m.set(t.base, o);
    else if (t.quote === 'BTC' || t.quote === 'ETH') m.cross.set(`${t.base}/${t.quote}`, o);
  }
  return m;
}
// 'BTCUSDT' | 'BTC-USDT' | 'BTC_USDT' -> { base, quote } pour les cotations USDT, BTC et ETH
const parts = (s, sep) => {
  const u = String(s).toUpperCase();
  if (sep) { const [base, quote] = u.split(sep); return ['USDT', 'BTC', 'ETH'].includes(quote) ? { base, quote } : { base: null, quote: null }; }
  for (const quote of ['USDT', 'BTC', 'ETH']) if (u.endsWith(quote) && u.length > quote.length) return { base: u.slice(0, -quote.length), quote };
  return { base: null, quote: null };
};
const stripQuote = (s, sep) => parts(s, sep).base;

// ---------------------------------------------------------------- SPOT : tickers
async function getAny(hosts, path) { // essaie plusieurs noms de domaine d'un même exchange
  let err;
  for (const h of hosts) { try { return await getJson(h + path, 12000); } catch (e) { err = e; } }
  throw err;
}

const SPOT = {
  binance: {
    name: 'Binance', fee: 0.1, url: 'https://www.binance.com/en/trade/{B}_USDT',
    async tickers() {
      let err;
      for (const host of ['https://api.binance.com', 'https://data-api.binance.vision']) {
        try {
          const rows = await getJson(`${host}/api/v3/ticker/24hr`, 12000);
          return collect(rows, (r) => ({ ...parts(r.symbol), bid: n(r.bidPrice), ask: n(r.askPrice), bidQty: n(r.bidQty), askQty: n(r.askQty), last: n(r.lastPrice), vol: n(r.quoteVolume), chg: nn(r.priceChangePercent) }));
        } catch (e) { err = e; }
      }
      throw err;
    },
  },
  okx: {
    name: 'OKX', fee: 0.1, url: 'https://www.okx.com/trade-spot/{b}-usdt',
    async tickers() {
      const j = await getJson('https://www.okx.com/api/v5/market/tickers?instType=SPOT', 12000);
      return collect(need(j, (x) => x.data), (r) => ({ ...parts(r.instId, '-'), bid: n(r.bidPx), ask: n(r.askPx), bidQty: n(r.bidSz), askQty: n(r.askSz), last: n(r.last), vol: n(r.volCcy24h), chg: n(r.open24h) ? (n(r.last) / n(r.open24h) - 1) * 100 : null }));
    },
  },
  bitget: {
    name: 'Bitget', fee: 0.1, url: 'https://www.bitget.com/spot/{B}USDT',
    async tickers() {
      const j = await getJson('https://api.bitget.com/api/v2/spot/market/tickers', 12000);
      return collect(need(j, (x) => x.data), (r) => ({ ...parts(r.symbol), bid: n(r.bidPr), ask: n(r.askPr), bidQty: n(r.bidSz), askQty: n(r.askSz), last: n(r.lastPr), vol: n(r.usdtVolume) || n(r.quoteVolume), chg: r.change24h === '' ? null : nn(r.change24h) * 100 }));
    },
  },
  gate: {
    name: 'Gate', fee: 0.2, url: 'https://www.gate.io/trade/{B}_USDT',
    async tickers() {
      const rows = await getJson('https://api.gateio.ws/api/v4/spot/tickers', 12000);
      return collect(rows, (r) => ({ ...parts(r.currency_pair, '_'), bid: n(r.highest_bid), ask: n(r.lowest_ask), last: n(r.last), vol: n(r.quote_volume), chg: nn(r.change_percentage) }));
    },
  },
  mexc: {
    name: 'MEXC', fee: 0.05, url: 'https://www.mexc.com/exchange/{B}_USDT',
    async tickers() {
      const [book, day] = await Promise.all([getJson('https://api.mexc.com/api/v3/ticker/bookTicker', 12000), getJson('https://api.mexc.com/api/v3/ticker/24hr', 12000)]);
      const vol = new Map(day.map((r) => [r.symbol, r]));
      return collect(book, (r) => { const d = vol.get(r.symbol) || {}; return { ...parts(r.symbol), bid: n(r.bidPrice), ask: n(r.askPrice), bidQty: n(r.bidQty), askQty: n(r.askQty), last: n(d.lastPrice), vol: n(d.quoteVolume) }; });
    },
  },
  htx: {
    name: 'HTX', fee: 0.2, url: 'https://www.htx.com/trade/{b}_usdt',
    async tickers() {
      const j = await getJson('https://api.huobi.pro/market/tickers', 12000);
      return collect(need(j, (x) => x.data), (r) => ({ ...parts(r.symbol), bid: n(r.bid), ask: n(r.ask), bidQty: n(r.bidSize), askQty: n(r.askSize), last: n(r.close), vol: n(r.vol), chg: n(r.open) ? (n(r.close) / n(r.open) - 1) * 100 : null }));
    },
  },
};

// ---------------------------------------------------------------- SPOT : carnet d'ordres
const lv = (a) => (a || []).map((x) => [Number(x[0]), Number(x[1])]).filter((x) => x[0] > 0 && x[1] > 0);
const BOOKS = { // (pièce, cotation = 'USDT')
  binance: async (b, q = 'USDT') => { const j = await getJson(`https://api.binance.com/api/v3/depth?symbol=${b}${q}&limit=50`).catch(() => getJson(`https://data-api.binance.vision/api/v3/depth?symbol=${b}${q}&limit=50`)); return { asks: lv(j.asks), bids: lv(j.bids) }; },
  okx: async (b, q = 'USDT') => { const j = await getJson(`https://www.okx.com/api/v5/market/books?instId=${b}-${q}&sz=50`); return { asks: lv(j.data[0].asks), bids: lv(j.data[0].bids) }; },
  bitget: async (b, q = 'USDT') => { const j = await getJson(`https://api.bitget.com/api/v2/spot/market/orderbook?symbol=${b}${q}&type=step0&limit=50`); return { asks: lv(j.data.asks), bids: lv(j.data.bids) }; },
  gate: async (b, q = 'USDT') => { const j = await getJson(`https://api.gateio.ws/api/v4/spot/order_book?currency_pair=${b}_${q}&limit=50`); return { asks: lv(j.asks), bids: lv(j.bids) }; },
  mexc: async (b, q = 'USDT') => { const j = await getJson(`https://api.mexc.com/api/v3/depth?symbol=${b}${q}&limit=50`); return { asks: lv(j.asks), bids: lv(j.bids) }; },
  htx: async (b, q = 'USDT') => { const j = await getJson(`https://api.huobi.pro/market/depth?symbol=${b.toLowerCase()}${q.toLowerCase()}&type=step0&depth=20`); return { asks: lv(j.tick.asks), bids: lv(j.tick.bids) }; },
};

// ---------------------------------------------------------------- Dépôts / retraits (public chez ces 4 exchanges)
// Résultat : { deposit, withdraw, fee (en pièce, ou null), chains } — null si l'exchange ne le publie pas sans clé API
const bool = (v) => v === true || v === 'true' || v === 1 || v === '1' || v === 'allowed';
const WALLET = {
  bitget: async (c) => {
    const j = await getJson(`https://api.bitget.com/api/v2/spot/public/coins?coin=${c}`);
    const ch = (j.data && j.data[0] && j.data[0].chains) || [];
    if (!ch.length) return null;
    const w = ch.filter((x) => bool(x.withdrawable));
    const fees = w.map((x) => nn(x.withdrawFee)).filter((x) => x != null);
    return { deposit: ch.some((x) => bool(x.rechargeable)), withdraw: w.length > 0, fee: fees.length ? Math.min(...fees) : null, chains: ch.length };
  },
  htx: async (c) => {
    const j = await getJson(`https://api.huobi.pro/v2/reference/currencies?currency=${c.toLowerCase()}`);
    const ch = (j.data && j.data[0] && j.data[0].chains) || [];
    if (!ch.length) return null;
    const w = ch.filter((x) => x.withdrawStatus === 'allowed');
    const fees = w.map((x) => nn(x.transactFeeWithdraw)).filter((x) => x != null);
    return { deposit: ch.some((x) => x.depositStatus === 'allowed'), withdraw: w.length > 0, fee: fees.length ? Math.min(...fees) : null, chains: ch.length };
  },
  gate: async (c) => {
    const j = await getJson(`https://api.gateio.ws/api/v4/wallet/currency_chains?currency=${c}`);
    if (!Array.isArray(j) || !j.length) return null;
    return { deposit: j.some((x) => !x.is_deposit_disabled && !x.is_disabled), withdraw: j.some((x) => !x.is_withdraw_disabled && !x.is_disabled), fee: null, chains: j.length };
  },
};

// ---------------------------------------------------------------- FUTURES (perpétuels USDT) : funding
// Ligne : { coin, rate (par période), hours (période), mark, index, vol }
const frow = (coin, rate, hours, mark, index, vol) => ({ coin, rate, hours: hours || 8, mark, index, vol });
const FUT = {
  binance: {
    name: 'Binance', fee: 0.05,
    async funding() {
      let host = 'https://fapi.binance.com';
      const get = async (p) => { try { return await getJson(host + p, 12000); } catch (e) { host = 'https://fapi.binance.com'; throw e; } };
      const [prem, tick, info] = await Promise.all([get('/fapi/v1/premiumIndex'), get('/fapi/v1/ticker/24hr'), get('/fapi/v1/fundingInfo').catch(() => [])]);
      const vol = new Map(tick.map((t) => [t.symbol, n(t.quoteVolume)]));
      const hrs = new Map(info.map((i) => [i.symbol, Number(i.fundingIntervalHours) || 8]));
      return prem.filter((p) => p.symbol.endsWith('USDT')).map((p) => frow(p.symbol.slice(0, -4), Number(p.lastFundingRate), hrs.get(p.symbol), n(p.markPrice), n(p.indexPrice), vol.get(p.symbol) || 0));
    },
  },
  gate: {
    name: 'Gate', fee: 0.05,
    async funding() {
      const rows = await getJson('https://api.gateio.ws/api/v4/futures/usdt/tickers', 12000);
      return rows.filter((p) => p.contract.endsWith('_USDT')).map((p) => frow(p.contract.slice(0, -5), Number(p.funding_rate), 8, n(p.mark_price), n(p.index_price), n(p.volume_24h_quote)));
    },
  },
  bitget: {
    name: 'Bitget', fee: 0.06,
    async funding() {
      const j = await getJson('https://api.bitget.com/api/v2/mix/market/tickers?productType=USDT-FUTURES', 12000);
      return j.data.map((p) => frow(String(p.symbol).replace(/USDT$/, ''), Number(p.fundingRate), 8, n(p.markPrice), n(p.indexPrice), n(p.usdtVolume) || n(p.quoteVolume)));
    },
  },
};

// ---------------------------------------------------------------- Bougies (trading spot)
// Retourne [{t,o,h,l,c,v}] du plus ancien au plus récent (bougie en cours incluse)
const KL = {
  binance: async (b, tf) => {
    const q = `symbol=${b}USDT&interval=${tf}&limit=300`;
    const rows = await getJson(`https://api.binance.com/api/v3/klines?${q}`).catch(() => getJson(`https://data-api.binance.vision/api/v3/klines?${q}`));
    return rows.map((r) => ({ t: r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5] }));
  },
  okx: async (b, tf) => {
    const bar = { '1h': '1H', '4h': '4H', '1d': '1D' }[tf];
    const j = await getJson(`https://www.okx.com/api/v5/market/candles?instId=${b}-USDT&bar=${bar}&limit=300`);
    return need(j, (x) => x.data).map((r) => ({ t: +r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5] })).reverse();
  },
};
async function klines(base, tf) {
  let err;
  for (const ex of ['binance', 'okx']) { try { const r = await KL[ex](base, tf); if (r.length > 60) return r; } catch (e) { err = e; } }
  throw err || new Error('pas de bougies');
}

// ---------------------------------------------------------------- Spot Binance vs perpétuel OKX (mode papier)
async function basisQuotes(coin) {
  const bin = (host) => getJson(`${host}/api/v3/ticker/bookTicker?symbol=${coin}USDT`, 5000);
  const [sp, pp] = await Promise.all([
    bin('https://api.binance.com').catch(() => bin('https://data-api.binance.vision')),
    getJson(`https://www.okx.com/api/v5/market/ticker?instId=${coin}-USDT-SWAP`, 5000),
  ]);
  if (!sp || !sp.bidPrice) throw new Error(`Binance : ${(sp && sp.msg) || 'paire introuvable'}`);
  const t = pp && pp.data && pp.data[0];
  if (!t) throw new Error(`OKX : ${(pp && pp.msg) || 'contrat perpétuel introuvable'}`);
  return { spotBid: n(sp.bidPrice), spotAsk: n(sp.askPrice), perpBid: n(t.bidPx), perpAsk: n(t.askPx), t: Date.now() };
}
async function okxFunding(coin) {
  const j = await getJson(`https://www.okx.com/api/v5/public/funding-rate?instId=${coin}-USDT-SWAP`, 5000);
  const d = j && j.data && j.data[0];
  if (!d) throw new Error(`OKX funding : ${(j && j.msg) || 'indisponible'}`);
  return { rate: Number(d.fundingRate), time: Number(d.fundingTime) || 0 };
}

// ---------------------------------------------------------------- Perpétuels : cotation et funding d'une pièce (couverture)
const next8h = (now = Date.now()) => { const d = 8 * 3600000; return Math.ceil((now + 1) / d) * d; };
const PERP = {
  binance: {
    name: 'Binance',
    async quote(c) { const j = await getJson(`https://fapi.binance.com/fapi/v1/ticker/bookTicker?symbol=${c}USDT`, 5000); if (!j.bidPrice) throw new Error(j.msg || 'contrat introuvable'); return { bid: n(j.bidPrice), ask: n(j.askPrice) }; },
    async funding(c) { const j = await getJson(`https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${c}USDT`, 5000); if (j.lastFundingRate == null) throw new Error(j.msg || 'funding indisponible'); return { rate: Number(j.lastFundingRate), time: Number(j.nextFundingTime) || next8h() }; },
  },
  okx: {
    name: 'OKX',
    async quote(c) { const j = await getJson(`https://www.okx.com/api/v5/market/ticker?instId=${c}-USDT-SWAP`, 5000); const t = j.data && j.data[0]; if (!t) throw new Error(j.msg || 'contrat introuvable'); return { bid: n(t.bidPx), ask: n(t.askPx) }; },
    funding: (c) => okxFunding(c),
  },
  bitget: {
    name: 'Bitget',
    async quote(c) { const j = await getJson(`https://api.bitget.com/api/v2/mix/market/ticker?symbol=${c}USDT&productType=USDT-FUTURES`, 5000); const t = j.data && j.data[0]; if (!t) throw new Error(j.msg || 'contrat introuvable'); return { bid: n(t.bidPr), ask: n(t.askPr) }; },
    async funding(c) { const j = await getJson(`https://api.bitget.com/api/v2/mix/market/current-fund-rate?symbol=${c}USDT&productType=USDT-FUTURES`, 5000); const t = j.data && j.data[0]; if (!t) throw new Error(j.msg || 'funding indisponible'); return { rate: Number(t.fundingRate), time: next8h() }; },
  },
  gate: {
    name: 'Gate',
    async quote(c) { const j = await getJson(`https://api.gateio.ws/api/v4/futures/usdt/tickers?contract=${c}_USDT`, 5000); const t = Array.isArray(j) && j[0]; if (!t) throw new Error('contrat introuvable'); return { bid: n(t.highest_bid), ask: n(t.lowest_ask) }; },
    async funding(c) { const j = await getJson(`https://api.gateio.ws/api/v4/futures/usdt/tickers?contract=${c}_USDT`, 5000); const t = Array.isArray(j) && j[0]; if (!t) throw new Error('funding indisponible'); return { rate: Number(t.funding_rate), time: next8h() }; },
  },
};

const SPOT_IDS = Object.keys(SPOT);
const FUT_IDS = Object.keys(FUT);
module.exports = { PERP, basisQuotes, okxFunding, SPOT, FUT, BOOKS, WALLET, klines, SPOT_IDS, FUT_IDS, getJson, junk };
