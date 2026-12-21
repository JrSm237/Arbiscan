'use strict';
const real = require('./exchanges');
const arb = require('./arb');
const fut = require('./futures');
const spot = require('./spot');

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const BOOK_TTL = 20000, WALLET_TTL = 10 * 60000, SPOT_TTL = 5 * 60000, FUT_TTL = 60000;

async function pool(items, n, fn) { // exécute fn sur items avec n tâches en parallèle
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k).catch((e) => ({ error: e })); }
  }));
  return out;
}

class Engine {
  constructor({ store, telegram, ex = real }) {
    this.store = store; this.tg = telegram; this.ex = ex;
    this.markets = {};          // id -> { at, map }
    this.health = {};           // id -> { ok, ms, count, err, at }
    this.scan = { at: 0, ms: 0, coins: 0, rejected: {}, n: 0 };
    this.opps = [];
    this.seen = new Map();      // key -> { first, last }
    this.vcache = new Map();    // key -> { at, v }
    this.wcache = new Map();    // ex|coin -> { at, v }
    this.alerted = new Map();   // key -> timestamp
    this.journaled = new Map();
    this.spotCache = {};        // tf -> { at, list }
    this.spotPending = {};
    this.futCache = { at: 0, data: null, health: {} };
    this.timer = null; this.running = false; this.busy = false;
    this.logs = [];
  }

  get cfg() { return this.store.data.settings; }
  log(level, msg) { this.logs.push({ t: Date.now(), level, msg }); if (this.logs.length > 150) this.logs.shift(); }

  // ------------------------------------------------------------ boucle
  start() { if (this.running) return; this.running = true; const loop = async () => { if (!this.running) return; await this.scanOnce().catch((e) => this.log('error', `scan : ${e.message}`)); this.timer = setTimeout(loop, Math.max(8, this.cfg.scanSec) * 1000); }; loop(); }
  stop() { this.running = false; clearTimeout(this.timer); }

  async scanOnce() {
    if (this.busy) return;
    this.busy = true;
    const t0 = Date.now();
    try {
      const ids = this.ex.SPOT_IDS.filter((id) => this.cfg.exchanges[id] !== false);
      await Promise.all(ids.map(async (id) => {
        const s = Date.now();
        try {
          const map = await this.ex.SPOT[id].tickers();
          if (!map.size) throw new Error('aucune paire reçue');
          this.markets[id] = { at: Date.now(), map };
          this.health[id] = { ok: true, ms: Date.now() - s, count: map.size, err: null, at: Date.now() };
        } catch (e) {
          const h = this.health[id] || {};
          this.health[id] = { ok: false, ms: Date.now() - s, count: h.count || 0, err: e.message, at: h.at || 0 };
          if (this.health[id].err !== h.err) this.log('warn', `${id} : ${e.message}`);
        }
      }));
      const now = Date.now();
      const live = {};
      for (const id of ids) if (this.markets[id] && now - this.markets[id].at < 90000) live[id] = this.markets[id].map; // données de plus de 90 s écartées
      const det = arb.detect(live, this.cfg);

      // durée de vie des écarts
      const keys = new Set(det.list.map((c) => c.key));
      for (const c of det.list) { const s = this.seen.get(c.key); if (s) s.last = now; else this.seen.set(c.key, { first: now, last: now }); }
      for (const [k, s] of this.seen) if (!keys.has(k) && now - s.last > 120000) this.seen.delete(k);

      // vérification par carnet d'ordres des meilleurs candidats
      const cands = det.list.slice(0, 80);
      const toVerify = cands.filter((c) => c.quickNet > -0.3).slice(0, this.cfg.verifyTop);
      const vmap = new Map();
      await pool(toVerify, 4, async (c) => { vmap.set(c.key, await this.verify(c)); });

      const opps = cands.map((c) => {
        const s = this.seen.get(c.key), age = s ? (now - s.first) / 60000 : 0;
        const v = vmap.get(c.key) || null;
        const j = arb.judge(c, v && !v.error ? v : null, this.cfg, age);
        if (v && v.error) j.reasons.unshift(`Carnet indisponible (${v.error.message || v.error})`);
        return { ...c, age, verified: Boolean(v && !v.error), sim: v && v.sim, best: v && v.best, wallets: v && v.wallets, drift: v && v.drift, verdict: j.verdict, reasons: j.reasons, flags: j.flags, at: v && v.at };
      });
      opps.sort((a, b) => arb.VERDICTS[a.verdict].rank - arb.VERDICTS[b.verdict].rank || (b.sim ? b.sim.netPrePct : b.quickNet - 5) - (a.sim ? a.sim.netPrePct : a.quickNet - 5));
      this.opps = opps;
      this.scan = { at: now, ms: now - t0, coins: det.coins, rejected: det.rejected, n: this.scan.n + 1 };
      await this.notify(opps);
    } finally { this.busy = false; }
  }

  // ------------------------------------------------------------ vérification d'un candidat
  async wallet(ex, coin) {
    if (!this.ex.WALLET[ex]) return undefined; // l'exchange ne publie pas ce statut sans clé API
    const k = `${ex}|${coin}`, c = this.wcache.get(k);
    if (c && Date.now() - c.at < WALLET_TTL) return c.v;
    let v = null;
    try { v = await this.ex.WALLET[ex](coin); } catch (_) { v = null; }
    this.wcache.set(k, { at: Date.now(), v });
    return v;
  }

  async verify(c) {
    const hit = this.vcache.get(c.key);
    if (hit && Date.now() - hit.at < BOOK_TTL) return hit.v;
    let v;
    try {
      const [bb, sb, wb, ws] = await Promise.all([this.ex.BOOKS[c.buyEx](c.coin), this.ex.BOOKS[c.sellEx](c.coin), this.wallet(c.buyEx, c.coin), this.wallet(c.sellEx, c.coin)]);
      if (!bb.asks.length || !sb.bids.length) throw new Error('carnet vide');
      const books = { buy: bb, sell: sb };
      const cap = this.cfg.capital, feeB = c.feeB, feeS = c.feeS;
      const wf = wb && wb.fee != null ? wb.fee : null;
      const sim = arb.simulate(books, cap, feeB, feeS, wf);
      if (wf != null) sim.withdrawFeeUsd = wf * c.buy;
      const drift = Math.max(Math.abs(bb.asks[0][0] / c.buy - 1), Math.abs(sb.bids[0][0] / c.sell - 1)) * 100;
      v = { at: Date.now(), sim, best: arb.bestSize(books, feeB, feeS), wallets: { buy: wb === undefined ? undefined : wb, sell: ws === undefined ? undefined : ws }, drift,
        top: { buy: bb.asks[0][0] * bb.asks[0][1], sell: sb.bids[0][0] * sb.bids[0][1] } };
      // wallets: undefined = non publié ; null = erreur/aucune donnée
      if (v.wallets.buy === undefined) v.wallets.buy = null;
      if (v.wallets.sell === undefined) v.wallets.sell = null;
    } catch (e) { v = { error: e }; }
    this.vcache.set(c.key, { at: Date.now(), v });
    if (this.vcache.size > 400) for (const [k, x] of this.vcache) if (Date.now() - x.at > 120000) this.vcache.delete(k);
    return v;
  }

  // ------------------------------------------------------------ journal et alertes
  async notify(opps) {
    const now = Date.now(), st = this.store.data;
    let dirty = false;
    for (const o of opps) {
      if (o.verdict === 'trap' && !this.journaled.has(`t${o.key}`)) { this.journaled.set(`t${o.key}`, now); st.stats.traps++; dirty = true; }
      if (o.verdict !== 'ok') continue;
      const last = this.journaled.get(o.key) || 0;
      if (now - last > 10 * 60000) {
        this.journaled.set(o.key, now);
        st.journal.push({ t: now, coin: o.coin, buyEx: o.buyEx, sellEx: o.sellEx, gross: +o.gross.toFixed(3), net: +o.sim.netPrePct.toFixed(3), netUsd: +o.sim.netPre.toFixed(3), capital: this.cfg.capital, best: o.best ? o.best.size : 0, age: +o.age.toFixed(1) });
        if (st.journal.length > 500) st.journal.shift();
        st.stats.ok++; st.stats.best = Math.max(st.stats.best || 0, +o.sim.netPrePct.toFixed(3));
        dirty = true;
      }
      const al = this.cfg.alerts;
      if (al.on && this.tg.linked && o.sim.netPrePct >= al.minNetPct && now - (this.alerted.get(o.key) || 0) > al.cooldownMin * 60000) {
        this.alerted.set(o.key, now);
        const B = this.ex.SPOT[o.buyEx].name, S = this.ex.SPOT[o.sellEx].name;
        this.tg.send(`<b>ArbiScan · ${esc(o.coin)}/USDT</b>\nAcheter <b>${esc(B)}</b> à ${fmt(o.buy)}\nVendre <b>${esc(S)}</b> à ${fmt(o.sell)}\nÉcart brut ${o.gross.toFixed(2)} % · <b>net ${o.sim.netPrePct.toFixed(2)} %</b> (${o.sim.netPre.toFixed(2)} $ sur ${this.cfg.capital} $)\nTaille max rentable ≈ ${o.best ? o.best.maxPositive : '?'} $ · présent depuis ${Math.round(o.age)} min\n<i>Vérifie dépôt/retrait et le carnet avant d’agir.</i>`);
      }
    }
    if (dirty) this.store.save();
  }

  // ------------------------------------------------------------ vues
  liveMarkets() {
    const now = Date.now(), out = {};
    for (const id of this.ex.SPOT_IDS) if (this.cfg.exchanges[id] !== false && this.markets[id] && now - this.markets[id].at < 90000) out[id] = this.markets[id].map;
    return out;
  }

  exchangeList() {
    return this.ex.SPOT_IDS.map((id) => ({ id, name: this.ex.SPOT[id].name, url: this.ex.SPOT[id].url || '', enabled: this.cfg.exchanges[id] !== false, fee: this.cfg.fees[id], wallet: Boolean(this.ex.WALLET[id]), ...(this.health[id] || { ok: null, ms: 0, count: 0, err: null, at: 0 }) }));
  }

  state() {
    return {
      scan: this.scan, exchanges: this.exchangeList(), opps: this.opps, stats: this.store.data.stats,
      telegram: { linked: this.tg.linked, error: this.tg.lastError }, storage: { remote: Boolean(this.store.remote), error: this.store.remoteError },
      now: Date.now(),
    };
  }

  coin(sym) {
    const coin = String(sym || '').toUpperCase().replace(/USDT$/, '').replace(/[^A-Z0-9]/g, '');
    const live = this.liveMarkets(), rows = [];
    for (const [ex, m] of Object.entries(live)) { const q = m.get(coin); if (q) rows.push({ ex, name: this.ex.SPOT[ex].name, ...q, spread: arb.spreadPct(q), url: this.ex.SPOT[ex].url.replace('{B}', coin).replace('{b}', coin.toLowerCase()) }); }
    if (!rows.length) return { coin, rows: [] };
    const med = arb.median(rows.map(arb.mid));
    for (const r of rows) r.dev = (arb.mid(r) / med - 1) * 100;
    rows.sort((a, b) => b.vol - a.vol);
    const bestAsk = rows.reduce((a, b) => (b.ask < a.ask ? b : a)), bestBid = rows.reduce((a, b) => (b.bid > a.bid ? b : a));
    return { coin, median: med, rows, bestBuy: bestAsk.ex, bestSell: bestBid.ex, gross: bestAsk.ex !== bestBid.ex ? (bestBid.bid / bestAsk.ask - 1) * 100 : 0 };
  }

  screener() {
    const live = this.liveMarkets(), byCoin = new Map();
    for (const [ex, m] of Object.entries(live)) for (const [coin, q] of m) {
      if (!byCoin.has(coin)) byCoin.set(coin, []);
      byCoin.get(coin).push({ ex, ...q });
    }
    const rows = [];
    for (const [coin, qs] of byCoin) {
      const vol = qs.reduce((a, q) => a + q.vol, 0);
      const top = qs.reduce((a, q) => (q.vol > a.vol ? q : a));
      const askMin = Math.min(...qs.map((q) => q.ask)), bidMax = Math.max(...qs.map((q) => q.bid));
      rows.push({ coin, venues: qs.length, vol, price: top.last || (top.bid + top.ask) / 2, chg: top.chg, ref: top.ex, spread: arb.spreadPct(top), gap: qs.length > 1 ? Math.max(0, (bidMax / askMin - 1) * 100) : 0 });
    }
    rows.sort((a, b) => b.vol - a.vol);
    return rows.slice(0, 150);
  }

  // ------------------------------------------------------------ trading spot : signaux EMA 12/50
  async spotSignals(tf) {
    tf = ['1h', '4h', '1d'].includes(tf) ? tf : '4h';
    const c = this.spotCache[tf];
    if (c && Date.now() - c.at < SPOT_TTL) return c;
    if (this.spotPending[tf]) return this.spotPending[tf];
    const run = (async () => {
      const coins = this.screener().filter((r) => r.venues >= 2 && r.vol > 2e6).slice(0, this.cfg.spot.count);
      const res = await pool(coins, 4, async (r) => {
        const k = await this.ex.klines(r.coin, tf);
        const a = spot.analyze(k);
        return a && { coin: r.coin, price: r.price, chg: r.chg, vol: r.vol, ...a };
      });
      const list = res.filter((x) => x && !x.error);
      const order = { buy: 0, weak_buy: 1, exit: 2, trend_up: 3, trend_down: 4 };
      list.sort((a, b) => order[a.state] - order[b.state] || b.vol - a.vol);
      this.spotCache[tf] = { at: Date.now(), tf, list, failed: res.length - list.length };
      return this.spotCache[tf];
    })();
    this.spotPending[tf] = run;
    try { return await run; } finally { delete this.spotPending[tf]; }
  }

  // ------------------------------------------------------------ futures : funding
  async futures() {
    if (this.futCache.data && Date.now() - this.futCache.at < FUT_TTL) return this.futCache.data;
    if (this.futCache.pending) return this.futCache.pending;
    const run = (async () => {
      const rows = {}, health = {};
      await Promise.all(this.ex.FUT_IDS.map(async (id) => {
        const s = Date.now();
        try { rows[id] = await this.ex.FUT[id].funding(); health[id] = { ok: true, ms: Date.now() - s, count: rows[id].length }; }
        catch (e) { health[id] = { ok: false, err: e.message, ms: Date.now() - s, count: 0 }; }
      }));
      const spotFees = this.cfg.fees;
      const data = { ...fut.analyze(rows, { minVol: this.cfg.futures.minVol, futFees: this.cfg.futFees, spotFees }), health, at: Date.now(), names: Object.fromEntries(this.ex.FUT_IDS.map((i) => [i, this.ex.FUT[i].name])) };
      this.futCache = { at: Date.now(), data };
      return data;
    })();
    this.futCache.pending = run;
    try { return await run; } finally { delete this.futCache.pending; }
  }

  // ------------------------------------------------------------ réglages
  setSettings(p) {
    const s = this.cfg, num = (v, lo, hi, d) => { const x = Number(v); return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; };
    if (p.capital != null) s.capital = num(p.capital, 10, 1e6, s.capital);
    if (p.minVolume != null) s.minVolume = num(p.minVolume, 0, 1e9, s.minVolume);
    if (p.maxSpreadPct != null) s.maxSpreadPct = num(p.maxSpreadPct, 0.05, 20, s.maxSpreadPct);
    if (p.minGrossPct != null) s.minGrossPct = num(p.minGrossPct, 0, 50, s.minGrossPct);
    if (p.minNetPct != null) s.minNetPct = num(p.minNetPct, -5, 50, s.minNetPct);
    if (p.suspectGrossPct != null) s.suspectGrossPct = num(p.suspectGrossPct, 0.5, 100, s.suspectGrossPct);
    if (p.collisionPct != null) s.collisionPct = num(p.collisionPct, 1, 200, s.collisionPct);
    if (p.persistMin != null) s.persistMin = num(p.persistMin, 1, 1440, s.persistMin);
    if (p.scanSec != null) s.scanSec = num(p.scanSec, 8, 300, s.scanSec);
    if (p.verifyTop != null) s.verifyTop = Math.round(num(p.verifyTop, 3, 40, s.verifyTop));
    if (p.exchanges) for (const id of this.ex.SPOT_IDS) if (id in p.exchanges) s.exchanges[id] = Boolean(p.exchanges[id]);
    if (p.fees) for (const id of this.ex.SPOT_IDS) if (id in p.fees) s.fees[id] = num(p.fees[id], 0, 2, s.fees[id]);
    if (Array.isArray(p.blacklist)) s.blacklist = [...new Set(p.blacklist.map((x) => String(x).toUpperCase().replace(/[^A-Z0-9]/g, '')).filter(Boolean))].slice(0, 200);
    if (p.alerts) { const a = p.alerts; if ('on' in a) s.alerts.on = Boolean(a.on); if (a.minNetPct != null) s.alerts.minNetPct = num(a.minNetPct, 0, 50, s.alerts.minNetPct); if (a.cooldownMin != null) s.alerts.cooldownMin = num(a.cooldownMin, 1, 1440, s.alerts.cooldownMin); }
    if (p.futures && p.futures.minVol != null) { s.futures.minVol = num(p.futures.minVol, 0, 1e10, s.futures.minVol); this.futCache = { at: 0, data: null }; }
    if (p.spot) { if (['1h', '4h', '1d'].includes(p.spot.tf)) s.spot.tf = p.spot.tf; if (p.spot.count != null) { s.spot.count = Math.round(num(p.spot.count, 5, 60, s.spot.count)); this.spotCache = {}; } }
    this.vcache.clear();
    this.store.save();
    return s;
  }

  journal() { return { items: [...this.store.data.journal].reverse(), stats: this.store.data.stats }; }
  clearJournal() { this.store.data.journal = []; this.store.data.stats = { ok: 0, traps: 0, best: 0 }; this.store.save(); }
}

function fmt(x) { return x >= 1 ? x.toFixed(4) : x >= 0.01 ? x.toFixed(6) : x.toPrecision(4); }
module.exports = { Engine };
