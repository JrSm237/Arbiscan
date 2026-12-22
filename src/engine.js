'use strict';
const real = require('./exchanges');
const arb = require('./arb');
const fut = require('./futures');
const spot = require('./spot');
const basis = require('./basis');
const combo = require('./combo');
const { Feed } = require('./ws');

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

// prix du perpétuel : WebSocket s'il est frais, sinon REST
async function perpQuote(eng, id, coin) {
  if (eng.feed && eng.feed.want('perp', id, coin)) { const w = eng.feed.get('perp', id, coin, 3000); if (w) return { bid: w.bid, ask: w.ask, ws: true }; }
  return eng.ex.PERP[id].quote(coin);
}

class Engine {
  constructor({ store, telegram, ex = real }) {
    this.store = store; this.tg = telegram; this.ex = ex;
    this.feed = ex.feed !== undefined ? ex.feed : (ex === real && process.env.NO_WS !== '1' ? new Feed() : null); // flux temps réel (absent dans les tests)
    this.markets = {};          // id -> { at, map }
    this.health = {};           // id -> { ok, ms, count, err, at }
    this.scan = { at: 0, ms: 0, coins: 0, rejected: {}, n: 0 };
    this.opps = [];
    this.lastCands = [];
    this.cRadar = [];
    this.noPerp = new Map();
    this.cPend = new Map();
    this.cSeen = new Map();
    this.cTimer = null; this.cBusy = false;
    this.tri = [];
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
    this.bLive = { q: null, a: null, f: null, at: 0, fAt: 0, err: null };
    this.bTimer = null; this.bBusy = false; this.bLastErr = '';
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
      this.lastCands = det.list;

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
      this.tri = await this.scanTri(live).catch((e) => { this.log('warn', `triangulaire : ${e.message}`); return []; });
      this.scan = { at: now, ms: now - t0, coins: det.coins, rejected: det.rejected, n: this.scan.n + 1 };
      await this.notify(opps);
    } finally { this.busy = false; }
  }

  // ------------------------------------------------------------ arbitrage triangulaire
  async scanTri(live) {
    const all = [];
    for (const [ex, map] of Object.entries(live)) all.push(...arb.detectTri(map, ex, this.cfg, this.cfg.fees[ex] ?? 0.1));
    all.sort((a, b) => b.quickNet - a.quickNet);
    const top = all.slice(0, 40);
    const sims = new Map();
    await pool(top.slice(0, 6), 3, async (c) => { sims.set(c.key, await this.verifyTri(c)); });
    const out = top.map((c) => {
      const v = sims.get(c.key), sim = v && !v.error ? v.sim : null;
      const j = arb.judgeTri(c, sim, this.cfg);
      if (v && v.error) j.reasons.unshift(`Carnet indisponible (${v.error.message || v.error})`);
      return { ...c, sim, verified: Boolean(sim), verdict: j.verdict, reasons: j.reasons, X: c.coin };
    });
    out.sort((a, b) => arb.VERDICTS[a.verdict].rank - arb.VERDICTS[b.verdict].rank || (b.sim ? b.sim.netPct : b.quickNet - 5) - (a.sim ? a.sim.netPct : a.quickNet - 5));
    const now = Date.now(), st = this.store.data;
    for (const o of out) {
      if (o.verdict !== 'ok' || now - (this.journaled.get(o.key) || 0) < 10 * 60000) continue;
      this.journaled.set(o.key, now);
      st.journal.push({ t: now, kind: 'tri', coin: `${o.coin}/${o.bridge}`, buyEx: o.ex, sellEx: o.ex, gross: +o.gross.toFixed(3), net: +o.sim.netPct.toFixed(3), netUsd: +o.sim.net.toFixed(3), capital: this.cfg.capital, best: 0, age: 0 });
      if (st.journal.length > 500) st.journal.shift();
      st.stats.ok++; st.stats.best = Math.max(st.stats.best || 0, +o.sim.netPct.toFixed(3));
      this.store.save();
    }
    return out;
  }

  async verifyTri(c) {
    const hit = this.vcache.get(c.key);
    if (hit && Date.now() - hit.at < 15000) return hit.v;
    let v;
    try {
      const B = this.ex.BOOKS[c.ex];
      const [u, cc, b] = await Promise.all([B(c.coin, 'USDT'), B(c.coin, c.bridge), B(c.bridge, 'USDT')]);
      if (![u, cc, b].every((x) => x.asks.length && x.bids.length)) throw new Error('carnet vide');
      v = { at: Date.now(), sim: arb.simulateTri({ u, c: cc, b }, c.dir, this.cfg.capital, c.fee) };
    } catch (e) { v = { error: e }; }
    this.vcache.set(c.key, { at: Date.now(), v });
    return v;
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
      scan: this.scan, exchanges: this.exchangeList(), opps: this.opps, tri: this.tri.slice(0, 30), stats: this.store.data.stats,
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

  // ------------------------------------------------------------ spot vs futures (papier)
  get bs() { return this.store.data.basis; }
  basisStart() {
    const s = this.bs;
    s.running = true;
    if (!s.startedAt) s.startedAt = Date.now();
    this.store.save();
    this.basisLoop();
  }
  basisStop() {
    const s = this.bs;
    if (s.position && this.bLive.q) { const a = basis.analyze(this.bLive.q, this.bLive.f, this.cfg.basis); const t = basis.close(s, this.bLive.q, a, this.cfg.basis, Date.now(), 'Arrêt manuel'); this.log('info', `papier : position fermée à l’arrêt (${t.net.toFixed(4)} $)`); }
    s.running = false;
    clearTimeout(this.bTimer);
    this.store.save();
  }
  basisReset() {
    clearTimeout(this.bTimer);
    this.store.data.basis = basis.freshState(this.cfg.basis);
    this.bLive = { q: null, a: null, f: null, at: 0, fAt: 0, err: null };
    this.store.save();
  }
  basisLoop() {
    clearTimeout(this.bTimer);
    if (!this.bs.running) return;
    this.basisTick().finally(() => { if (this.bs.running) { this.bTimer = setTimeout(() => this.basisLoop(), 2000); } });
  }
  async basisFetch() { // une lecture : prix toutes les 2 s, funding toutes les 30 s
    const cfg = this.cfg.basis, L = this.bLive;
    const needF = Date.now() - L.fAt > 30000;
    const [q, f] = await Promise.all([this.ex.basisQuotes(cfg.coin), needF ? this.ex.okxFunding(cfg.coin).catch((e) => { L.fErr = e.message; return null; }) : null]);
    L.q = q; L.at = Date.now(); L.err = null;
    if (f) { L.f = f; L.fAt = Date.now(); L.fErr = null; }
    L.a = basis.analyze(q, L.f, cfg);
    return L;
  }
  async basisTick() {
    if (this.bBusy) return;
    this.bBusy = true;
    try {
      const L = await this.basisFetch();
      const ev = basis.step(this.bs, L.q, L.f, this.cfg.basis, Date.now());
      for (const e of ev) {
        if (e.type === 'entry') this.log('info', `papier : ENTRÉE ${this.cfg.basis.coin} spread ${e.analysis.entry.toFixed(3)} %`);
        else this.log('info', `papier : SORTIE (${e.trade.reason}) net ${e.trade.net.toFixed(4)} $`);
      }
      if (ev.length || Date.now() - (this.bSavedAt || 0) > 30000) { this.bSavedAt = Date.now(); this.store.save(); }
    } catch (e) {
      this.bLive.err = e.message;
      if (e.message !== this.bLastErr) { this.bLastErr = e.message; this.log('warn', `papier : ${e.message}`); }
    } finally { this.bBusy = false; }
  }
  async basisSnapshot() {
    if (!this.bs.running && Date.now() - this.bLive.at > 3000) { try { await this.basisFetch(); } catch (e) { this.bLive.err = e.message; } }
    const L = this.bLive;
    return { cfg: this.cfg.basis, sum: basis.summary(this.bs, this.cfg.basis, Date.now()), live: { q: L.q, a: L.a, f: L.f, at: L.at, err: L.err, fErr: L.fErr || null } };
  }

  // ------------------------------------------------------------ combiné : spot sur A + short du perpétuel sur B (papier, sans transfert)
  get cs() { return this.store.data.combo; }
  comboStart() { const s = this.cs; s.running = true; if (!s.startedAt) s.startedAt = Date.now(); this.store.save(); this.comboLoop(); }
  comboStop() { this.cs.running = false; clearTimeout(this.cTimer); this.store.save(); }
  comboReset() { clearTimeout(this.cTimer); this.store.data.combo = combo.freshState(this.cfg.combo); this.cRadar = []; this.cSeen.clear(); this.store.save(); }
  comboSnapshot() { return { ws: this.feed ? this.feed.status() : null, cfg: this.cfg.combo, sum: combo.summary(this.cs, this.cfg.combo, Date.now()), radar: this.cRadar, radarAt: this.cRadarAt || 0 }; }
  comboLoop() {
    clearTimeout(this.cTimer);
    if (!this.cs.running) return;
    this.comboTick().catch((e) => this.log('warn', `combiné : ${e.message}`)).finally(() => { if (this.cs.running) this.cTimer = setTimeout(() => this.comboLoop(), this.cfg.combo.fastMs); });
  }

  async comboTick() {
    if (this.cBusy) return;
    this.cBusy = true;
    try { await this.comboManage(); await this.comboDiscover(); } finally { this.cBusy = false; }
    this.store.save();
  }

  // suivi rapide des positions : prix frais du carnet de A et du perpétuel de B
  async comboManage() {
    const s = this.cs, cfg = this.cfg.combo, now = Date.now();
    await pool([...s.positions], 3, async (pos) => {
      const ws = this.feed && this.feed.want('spot', pos.buyEx, pos.coin) ? this.feed.get('spot', pos.buyEx, pos.coin, 3000) : null;
      const [book, perpQ] = await Promise.all([ws ? { bids: [[ws.bid, 0]], asks: [[ws.ask, 0]] } : this.ex.BOOKS[pos.buyEx](pos.coin), perpQuote(this, pos.sellEx, pos.coin)]);
      let f = null;
      if (now - (pos.fAt || 0) > 20000) { f = await this.ex.PERP[pos.sellEx].funding(pos.coin).catch(() => null); if (f) pos.fAt = now; }
      if (!book.bids.length || !(perpQ.ask > 0)) return;
      const t = combo.check(pos, { spotBid: book.bids[0][0], perpAsk: perpQ.ask, spotMid: book.asks && book.asks.length ? (book.bids[0][0] + book.asks[0][0]) / 2 : 0, perpMid: perpQ.bid > 0 ? (perpQ.bid + perpQ.ask) / 2 : 0, f }, cfg, now);
      if (!t) return;
      s.positions = s.positions.filter((x) => x.id !== pos.id);
      s.trades.push(t); if (s.trades.length > 300) s.trades.shift();
      if (t.net < 0 && cfg.banHours > 0) s.ban[t.coin] = now + cfg.banHours * 3600000; // pièce perdante : écartée un moment
      if (t.funding > 0) s.stats.fundingReceived += t.funding; else s.stats.fundingPaid += -t.funding;
      this.log('info', `combiné : ${t.coin} clôturé (${t.reason}) ${t.net.toFixed(4)} $`);
    });
  }

  // découverte : les coins au plus grand écart du dernier scan sont relus toutes les ~2 s (carnet de A + perpétuels)
  async comboDiscover() {
    const s = this.cs, cfg = this.cfg.combo, now = Date.now();
    const live = new Set(this.opps.map((o) => o.key));
    for (const [k, t] of Object.entries(s.done)) if (now - t > cfg.cooldownMin * 60000 && !live.has(k)) delete s.done[k];
    s.ban = s.ban || {};
    for (const [k, t] of Object.entries(s.ban)) if (t < now) delete s.ban[k];
    const perpIds = Object.keys(this.ex.PERP || {});
    const black = new Set((this.cfg.blacklist || []).map((x) => x.toUpperCase()));
    const byCoin = new Map();
    for (const c of this.lastCands) { // le moins cher à l'achat pour chaque pièce, hors collision de symboles
      if (c.flags.includes('collision') || black.has(c.coin)) continue;
      if (s.ban[c.coin]) { this.noteOnce(`bn|${c.coin}`, 'banned'); continue; }
      const cur = byCoin.get(c.coin);
      if (!cur || c.buy < cur.buy) byCoin.set(c.coin, c);
    }
    const coins = [...byCoin.values()].sort((a, b) => b.gross - a.gross).slice(0, cfg.watch).filter((c) => !s.positions.some((p) => p.coin === c.coin));
    const radar = [];
    await pool(coins, 3, async (c) => {
      if (c.buyVol < cfg.minVolume || c.buySpread > cfg.maxSpotSpreadPct) { this.noteOnce(`il|${c.coin}`, 'illiquid'); this.cPend.delete(`${c.coin}`); return; }
      const book = await this.ex.BOOKS[c.buyEx](c.coin).catch(() => null);
      if (!book || !book.asks.length) return;
      const ids = perpIds.filter((id) => (this.noPerp.get(`${id}|${c.coin}`) || 0) < now);
      const tries = await Promise.all(ids.map(async (id) => {
        try { return { id, perp: await perpQuote(this, id, c.coin) }; }
        catch (_) { this.noPerp.set(`${id}|${c.coin}`, now + 120000); return null; }
      }));
      const quotes = tries.filter((x) => x && x.perp.bid > 0 && x.perp.ask >= x.perp.bid && ((x.perp.ask - x.perp.bid) / x.perp.bid) * 100 <= cfg.hedgeMaxSpreadPct);
      if (!quotes.length) { this.noteOnce(`np|${c.coin}`, 'noPerp'); return; }
      const scored = quotes.map((x) => ({ ...x, a: combo.evaluate(book, x.perp, null, c.feeB, cfg) })).filter((x) => x.a).sort((x, y) => y.a.profit - x.a.profit);
      if (!scored.length) { this.noteOnce(`th|${c.coin}`, 'thin'); return; }
      const best = scored[0];
      radar.push({ coin: c.coin, buyEx: c.buyEx, perpEx: best.id, entry: best.a.entry, profit: best.a.profit, gross: c.gross });
      if (best.a.profit < cfg.minProfitPct) { this.noteOnce(`lp|${c.coin}|${c.buyEx}`, 'lowProfit'); this.cPend.delete(c.coin); return; }
      if (best.a.entry > cfg.maxEntryPct) { this.noteOnce(`bg|${c.coin}`, 'bigGap'); this.cPend.delete(c.coin); return; }
      if (best.a.instantLoss == null || best.a.instantLoss > cfg.maxInstantLossPct) { this.noteOnce(`il2|${c.coin}`, 'instantLoss'); this.cPend.delete(c.coin); return; }
      const key = `${c.coin}|${c.buyEx}|${best.id}`;
      if (s.done[key] || s.positions.length >= cfg.maxOpen) return;
      const pend = this.cPend.get(c.coin); // l'opportunité doit rester valide persistSec secondes
      if (!pend || pend.key !== key) { this.cPend.set(c.coin, { key, since: now }); if (cfg.persistSec > 0) return; }
      else if (now - pend.since < cfg.persistSec * 1000) return;
      const net = s.trades.reduce((a, x) => a + x.net, 0), used = s.positions.reduce((a, p) => a + 2 * p.usd, 0);
      if (used + 2 * cfg.tradeUsd > s.start + net) return; // spot sur A + marge sur B
      const f = await this.ex.PERP[best.id].funding(c.coin).catch(() => null);
      if (!f) return;
      if (f.rate < 0) { this.noteOnce(`nf|${key}`, 'negFunding'); return; }
      const a = combo.evaluate(book, best.perp, f, c.feeB, cfg);
      if (!a || a.profit < cfg.minProfitPct || a.instantLoss == null || a.instantLoss > cfg.maxInstantLossPct) { this.noteOnce(`lp|${c.coin}|${c.buyEx}`, 'lowProfit'); return; }
      s.done[key] = now;
      s.positions.push(combo.open({ coin: c.coin, buyEx: c.buyEx, perpEx: best.id, feeA: c.feeB, perp: best.perp, f, a }, cfg, now)); s.stats.opened++;
      this.log('info', `combiné : ENTRÉE ${c.coin} spot ${c.buyEx} + short ${best.id}, écart ${a.entry.toFixed(2)} %, profit réaliste ${a.profit.toFixed(2)} %`);
    });
    this.cRadar = radar.sort((a, b) => b.profit - a.profit).slice(0, 8);
    this.cRadarAt = now;
  }

  noteOnce(key, stat) { // compte un motif d'écart une seule fois par pièce toutes les 10 minutes
    const now = Date.now();
    if (now - (this.cSeen.get(key) || 0) < 600000) return;
    this.cSeen.set(key, now);
    this.cs.stats[stat] = (this.cs.stats[stat] || 0) + 1;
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
    if (p.basis) {
      const b = p.basis, t = s.basis, run = this.bs.running || this.bs.position;
      if (typeof b.coin === 'string' && /^[A-Za-z0-9]{2,10}$/.test(b.coin) && !run) t.coin = b.coin.toUpperCase();
      const keys = { tradePct: [5, 100], minProfitPct: [0, 20], spotFeePct: [0, 1], perpFeePct: [0, 1], exitSpreadPct: [0, 5], stopPct: [0.1, 10], maxHours: [1, 720], riskPct: [0.1, 5], paperDays: [1, 90] };
      for (const [k, [lo, hi]] of Object.entries(keys)) if (b[k] != null) t[k] = num(b[k], lo, hi, t[k]);
      if (!run) { if (b.binanceUsd != null) t.binanceUsd = num(b.binanceUsd, 5, 1e6, t.binanceUsd); if (b.okxUsd != null) t.okxUsd = num(b.okxUsd, 5, 1e6, t.okxUsd); }
    }
    if (p.combo) {
      const b = p.combo, t = s.combo, run = this.cs.running || this.cs.positions.length;
      const keys = { fastMs: [500, 10000], watch: [1, 12], tradeUsd: [5, 1e5], maxOpen: [1, 5], minProfitPct: [0, 20], exitSpreadPct: [0, 5], stopPct: [0.1, 10], maxHours: [1, 720], perpFeePct: [0, 1], hedgeMaxSpreadPct: [0.02, 5], cooldownMin: [1, 1440], paperDays: [1, 90], minVolume: [0, 1e9], maxSpotSpreadPct: [0.01, 10], maxEntryPct: [0.5, 50], maxInstantLossPct: [0.1, 10], persistSec: [0, 300], stopConfirmMs: [0, 60000], banHours: [0, 72] };
      for (const [k, [lo, hi]] of Object.entries(keys)) if (b[k] != null) t[k] = num(b[k], lo, hi, t[k]);
      t.maxOpen = Math.round(t.maxOpen); t.watch = Math.round(t.watch); t.fastMs = Math.round(t.fastMs);
      if (!run && b.capital != null) t.capital = num(b.capital, 10, 1e6, t.capital);
    }
    this.vcache.clear();
    this.store.save();
    return s;
  }

  journal() { return { items: [...this.store.data.journal].reverse(), stats: this.store.data.stats }; }
  clearJournal() { this.store.data.journal = []; this.store.data.stats = { ok: 0, traps: 0, best: 0 }; this.store.save(); }
}

function fmt(x) { return x >= 1 ? x.toFixed(4) : x >= 0.01 ? x.toFixed(6) : x.toPrecision(4); }
module.exports = { Engine };
