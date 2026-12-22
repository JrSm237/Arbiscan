'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { config } = require('./config');
const { Store } = require('./store');
const { Telegram } = require('./telegram');
const { Engine } = require('./engine');
const pkg = require('../package.json');

const store = new Store(config.dataDir, config.upstash).load();
const telegram = new Telegram(config.telegram);
const engine = new Engine({ store, telegram });
const PUB = path.join(__dirname, '..', 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

function send(res, code, body, headers = {}) {
  const obj = typeof body === 'object' && !Buffer.isBuffer(body);
  res.writeHead(code, { 'content-type': obj ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
  res.end(obj ? JSON.stringify(body) : body);
}
const readBody = (req) => new Promise((ok, ko) => { let d = ''; req.on('data', (c) => { d += c; if (d.length > 100000) { ko(new Error('trop gros')); req.destroy(); } }); req.on('end', () => { try { ok(d ? JSON.parse(d) : {}); } catch (e) { ko(e); } }); });
const authorized = (req) => !config.adminKey || req.headers['x-key'] === config.adminKey;
let lastForce = 0;

async function api(req, res, url) {
  const p = url.pathname, get = req.method === 'GET';
  if (get && p === '/api/state') return send(res, 200, { ...engine.state(), settings: store.data.settings, secured: Boolean(config.adminKey), version: pkg.version });
  if (get && p === '/api/coin') return send(res, 200, engine.coin(url.searchParams.get('q')));
  if (get && p === '/api/screener') return send(res, 200, { rows: engine.screener() });
  if (get && p === '/api/spot') return send(res, 200, await engine.spotSignals(url.searchParams.get('tf') || store.data.settings.spot.tf).then((r) => ({ tf: r.tf, at: r.at, list: r.list, failed: r.failed })));
  if (get && p === '/api/futures') return send(res, 200, await engine.futures());
  if (get && p === '/api/journal') return send(res, 200, engine.journal());
  if (get && p === '/api/basis') return send(res, 200, await engine.basisSnapshot());
  if (get && p === '/api/combo') return send(res, 200, engine.comboSnapshot());
  if (get && p === '/api/logs') return send(res, 200, { logs: engine.logs.slice(-60).reverse() });
  if (!get && req.method === 'POST') {
    if (!authorized(req)) return send(res, 401, { error: 'Clé requise' });
    if (p === '/api/settings') return send(res, 200, { settings: engine.setSettings(await readBody(req)) });
    if (p === '/api/basis/start') { engine.basisStart(); return send(res, 200, { ok: true }); }
    if (p === '/api/basis/stop') { engine.basisStop(); return send(res, 200, { ok: true }); }
    if (p === '/api/basis/reset') { engine.basisReset(); return send(res, 200, { ok: true }); }
    if (p === '/api/combo/start') { engine.comboStart(); return send(res, 200, { ok: true }); }
    if (p === '/api/combo/stop') { engine.comboStop(); return send(res, 200, { ok: true }); }
    if (p === '/api/combo/reset') { engine.comboReset(); return send(res, 200, { ok: true }); }
    if (p === '/api/scan') { if (Date.now() - lastForce < 5000) return send(res, 429, { error: 'Patiente quelques secondes' }); lastForce = Date.now(); await engine.scanOnce(); return send(res, 200, { ok: true }); }
    if (p === '/api/journal/clear') { engine.clearJournal(); return send(res, 200, { ok: true }); }
    if (p === '/api/telegram/test') { const ok = await telegram.send('<b>ArbiScan</b> · test de connexion réussi ✅'); return send(res, ok ? 200 : 400, ok ? { ok } : { error: telegram.linked ? (telegram.lastError || 'Envoi impossible') : 'TELEGRAM_BOT_TOKEN et TELEGRAM_CHAT_ID non renseignés' }); }
  }
  return send(res, 404, { error: 'Introuvable' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/health') return send(res, 200, { ok: true, version: pkg.version, scans: engine.scan.n });
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    let f = url.pathname === '/' ? '/index.html' : url.pathname;
    const file = path.join(PUB, path.normalize(f).replace(/^(\.\.[/\\])+/, ''));
    if (!file.startsWith(PUB) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(res, 404, 'Introuvable');
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': f === '/sw.js' ? 'no-cache' : 'public, max-age=300', 'x-content-type-options': 'nosniff' });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    if (!res.headersSent) send(res, 500, { error: e.message }); else res.end();
  }
});

function keepalive() { // Render gratuit s'endort après 15 min sans visite
  if (!config.publicUrl) return;
  const target = config.publicUrl.replace(/\/$/, '') + '/health';
  setInterval(() => fetch(target, { signal: AbortSignal.timeout(10000) }).catch(() => {}), config.keepaliveMin * 60000).unref();
}

async function main() {
  await store.loadRemote();
  server.listen(config.port, () => console.log(`ArbiScan ${pkg.version} sur le port ${config.port}`));
  engine.start();
  if (store.data.basis.running) engine.basisLoop();
  if (store.data.combo.running) engine.comboLoop(); // reprise automatique du test papier après un redémarrage
  keepalive();
}
process.on('SIGTERM', () => { store.flush(); process.exit(0); });
process.on('unhandledRejection', (e) => console.error('[unhandled]', e && e.message));
if (require.main === module) main();
module.exports = { server, engine };
