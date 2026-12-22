'use strict';
const fs = require('fs');
const path = require('path');
const { DEFAULT_SETTINGS } = require('./config');
const basis = require('./basis');
const combo = require('./combo');

// Persistance JSON. Sur Render gratuit le disque est éphémère : renseigne UPSTASH_REDIS_REST_URL/TOKEN
// (gratuit) pour garder réglages et journal après chaque redéploiement.
class Store {
  constructor(dir, remote = {}) {
    this.remote = remote.url && remote.token ? remote : null;
    this.key = 'arbiscan:data';
    this.file = path.join(dir, 'arbiscan.json');
    this.data = { settings: clone(DEFAULT_SETTINGS), journal: [], stats: { ok: 0, traps: 0, best: 0 }, basis: basis.freshState(DEFAULT_SETTINGS.basis), combo: combo.freshState(DEFAULT_SETTINGS.combo) };
    this.remoteError = null;
    this._t = null;
  }
  load() { try { this.apply(JSON.parse(fs.readFileSync(this.file, 'utf8'))); } catch (_) { /* premier démarrage */ } return this; }
  apply(raw) {
    const d = this.data, s = raw.settings || {};
    d.settings = { ...clone(DEFAULT_SETTINGS), ...s };
    for (const k of ['exchanges', 'fees', 'futFees', 'alerts', 'futures', 'spot', 'basis', 'combo']) d.settings[k] = { ...DEFAULT_SETTINGS[k], ...(s[k] || {}) };
    if (!Array.isArray(d.settings.blacklist)) d.settings.blacklist = [];
    d.journal = Array.isArray(raw.journal) ? raw.journal.slice(-500) : [];
    d.stats = { ...d.stats, ...(raw.stats || {}) };
    const fresh = basis.freshState(d.settings.basis), rb = raw.basis || {};
    d.basis = { ...fresh, ...rb, stats: { ...fresh.stats, ...(rb.stats || {}) }, bal: { ...fresh.bal, ...(rb.bal || {}) }, start: { ...fresh.start, ...(rb.start || {}) } };
    for (const k of ['trades', 'opps']) if (!Array.isArray(d.basis[k])) d.basis[k] = [];
    const fc = combo.freshState(d.settings.combo), rc = raw.combo || {};
    d.combo = { ...fc, ...rc, stats: { ...fc.stats, ...(rc.stats || {}) }, done: rc.done && typeof rc.done === 'object' ? rc.done : {} };
    for (const k of ['trades', 'positions']) if (!Array.isArray(d.combo[k])) d.combo[k] = [];
  }
  async _cmd(args) {
    const r = await fetch(this.remote.url, { method: 'POST', headers: { authorization: `Bearer ${this.remote.token}`, 'content-type': 'application/json' }, body: JSON.stringify(args), signal: AbortSignal.timeout(10000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) throw new Error(j.error || `HTTP ${r.status}`);
    return j.result;
  }
  async loadRemote() {
    if (!this.remote) return false;
    try {
      const v = await this._cmd(['GET', this.key]);
      if (v) { this.apply(JSON.parse(v)); this.remoteError = null; return true; }
      await this._cmd(['SET', this.key, JSON.stringify(this.data)]);
    } catch (e) { this.remoteError = e.message; console.error('[store] Upstash :', e.message); }
    return false;
  }
  save() {
    clearTimeout(this._t);
    this._t = setTimeout(() => this.flush(), 1500);
    if (this._t.unref) this._t.unref();
  }
  flush() {
    try { fs.mkdirSync(path.dirname(this.file), { recursive: true }); fs.writeFileSync(this.file, JSON.stringify(this.data)); } catch (e) { console.error('[store]', e.message); }
    if (this.remote) this._cmd(['SET', this.key, JSON.stringify(this.data)]).then(() => { this.remoteError = null; }).catch((e) => { this.remoteError = e.message; });
  }
}
function clone(o) { return JSON.parse(JSON.stringify(o)); }

module.exports = { Store };
