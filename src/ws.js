'use strict';
// Flux temps réel (WebSocket natif de Node 22, sans dépendance) : meilleur achat / vente du spot et des perpétuels.
// Binance, OKX, Bitget, Gate. MEXC et HTX restent en REST (leurs flux sont compressés / en protobuf).
const strip = (s) => String(s).replace(/[-_]?USDT(-SWAP)?$/, '');
const num = Number;

const DEFS = {
  'spot:binance': { url: 'wss://stream.binance.com:9443/ws', sub: (c, i) => ({ method: 'SUBSCRIBE', params: [`${c.toLowerCase()}usdt@bookTicker`], id: i }), parse: (m) => (m.s && m.b ? { coin: strip(m.s), bid: num(m.b), ask: num(m.a) } : null) },
  'perp:binance': { url: 'wss://fstream.binance.com/ws', sub: (c, i) => ({ method: 'SUBSCRIBE', params: [`${c.toLowerCase()}usdt@bookTicker`], id: i }), parse: (m) => (m.s && m.b ? { coin: strip(m.s), bid: num(m.b), ask: num(m.a) } : null) },
  'spot:okx': { url: 'wss://ws.okx.com:8443/ws/v5/public', ping: () => 'ping', sub: (c) => ({ op: 'subscribe', args: [{ channel: 'tickers', instId: `${c}-USDT` }] }), parse: (m) => { const d = m.data && m.data[0]; return d && d.bidPx ? { coin: strip(d.instId), bid: num(d.bidPx), ask: num(d.askPx) } : null; } },
  'perp:okx': { url: 'wss://ws.okx.com:8443/ws/v5/public', ping: () => 'ping', sub: (c) => ({ op: 'subscribe', args: [{ channel: 'tickers', instId: `${c}-USDT-SWAP` }] }), parse: (m) => { const d = m.data && m.data[0]; return d && d.bidPx ? { coin: strip(d.instId), bid: num(d.bidPx), ask: num(d.askPx) } : null; } },
  'spot:bitget': { url: 'wss://ws.bitget.com/v2/ws/public', ping: () => 'ping', sub: (c) => ({ op: 'subscribe', args: [{ instType: 'SPOT', channel: 'ticker', instId: `${c}USDT` }] }), parse: (m) => { const d = m.data && m.data[0]; return d && d.bidPr ? { coin: strip(d.instId), bid: num(d.bidPr), ask: num(d.askPr) } : null; } },
  'perp:bitget': { url: 'wss://ws.bitget.com/v2/ws/public', ping: () => 'ping', sub: (c) => ({ op: 'subscribe', args: [{ instType: 'USDT-FUTURES', channel: 'ticker', instId: `${c}USDT` }] }), parse: (m) => { const d = m.data && m.data[0]; return d && d.bidPr ? { coin: strip(d.instId), bid: num(d.bidPr), ask: num(d.askPr) } : null; } },
  'spot:gate': { url: 'wss://api.gateio.ws/ws/v4/', ping: () => JSON.stringify({ time: Math.floor(Date.now() / 1e3), channel: 'spot.ping' }), sub: (c) => ({ time: Math.floor(Date.now() / 1e3), channel: 'spot.book_ticker', event: 'subscribe', payload: [`${c}_USDT`] }), parse: (m) => (m.event === 'update' && m.result && m.result.b ? { coin: strip(m.result.s), bid: num(m.result.b), ask: num(m.result.a) } : null) },
  'perp:gate': { url: 'wss://fx-ws.gateio.ws/v4/ws/usdt', ping: () => JSON.stringify({ time: Math.floor(Date.now() / 1e3), channel: 'futures.ping' }), sub: (c) => ({ time: Math.floor(Date.now() / 1e3), channel: 'futures.book_ticker', event: 'subscribe', payload: [`${c}_USDT`] }), parse: (m) => (m.event === 'update' && m.result && m.result.b ? { coin: strip(m.result.s), bid: num(m.result.b), ask: num(m.result.a) } : null) },
};

class Feed {
  constructor({ WS = globalThis.WebSocket, defs = DEFS, retryMs = 3000, maxSubs = 40 } = {}) {
    this.WS = WS; this.defs = defs; this.retryMs = retryMs; this.maxSubs = maxSubs;
    this.conns = new Map(); // « perp:okx » -> { ws, open, subs:Set, timer, ping, msgs, at, retry }
    this.px = new Map();    // « perp:okx|XRP » -> { bid, ask, t }
    this.on = !!WS;
  }
  supports(kind, ex) { return !!this.defs[`${kind}:${ex}`]; }

  // demande la lecture temps réel d'une pièce (idempotent)
  want(kind, ex, coin) {
    const id = `${kind}:${ex}`, d = this.defs[id];
    if (!this.on || !d) return false;
    let c = this.conns.get(id);
    if (!c) { c = { id, ws: null, open: false, subs: new Set(), msgs: 0, at: 0, seq: 1 }; this.conns.set(id, c); this._connect(c); }
    if (c.subs.has(coin)) return true;
    if (c.subs.size >= this.maxSubs) return false;
    c.subs.add(coin);
    if (c.open) this._send(c, d.sub(coin, c.seq++));
    return true;
  }
  get(kind, ex, coin, maxAgeMs = 3000) {
    const v = this.px.get(`${kind}:${ex}|${coin}`);
    return v && Date.now() - v.t <= maxAgeMs ? v : null;
  }
  _send(c, o) { try { c.ws.send(typeof o === 'string' ? o : JSON.stringify(o)); } catch (_) { /* reconnexion gérée par close */ } }
  _connect(c) {
    const d = this.defs[c.id];
    try { c.ws = new this.WS(d.url); } catch (_) { return this._retry(c); }
    c.ws.onopen = () => {
      c.open = true; c.seq = 1;
      for (const coin of c.subs) this._send(c, d.sub(coin, c.seq++));
      if (d.ping) c.ping = setInterval(() => this._send(c, d.ping()), 20000);
    };
    c.ws.onmessage = (e) => {
      const raw = typeof e.data === 'string' ? e.data : String(e.data);
      if (raw === 'pong') return;
      let m; try { m = JSON.parse(raw); } catch (_) { return; }
      const q = d.parse(m);
      if (!q || !(q.bid > 0) || !(q.ask > 0)) return;
      c.msgs++; c.at = Date.now();
      this.px.set(`${c.id}|${q.coin}`, { bid: q.bid, ask: q.ask, t: c.at });
    };
    c.ws.onerror = () => {};
    c.ws.onclose = () => { c.open = false; clearInterval(c.ping); this._retry(c); };
  }
  _retry(c) { if (this.closed) return; clearTimeout(c.retry); c.retry = setTimeout(() => this._connect(c), this.retryMs); if (c.retry.unref) c.retry.unref(); }
  status() {
    const o = {};
    for (const [id, c] of this.conns) o[id] = { open: c.open, subs: c.subs.size, msgs: c.msgs, ageMs: c.at ? Date.now() - c.at : null };
    return o;
  }
  close() { this.closed = true; for (const c of this.conns.values()) { clearTimeout(c.retry); clearInterval(c.ping); try { c.ws && c.ws.close(); } catch (_) {} } }
}

module.exports = { Feed, DEFS };
