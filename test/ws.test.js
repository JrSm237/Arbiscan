'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Feed } = require('../src/ws');

class FakeWS {
  constructor(url) { this.url = url; this.sent = []; FakeWS.all.push(this); setTimeout(() => this.onopen && this.onopen(), 0); }
  send(m) { this.sent.push(JSON.parse(m)); }
  close() { this.onclose && this.onclose(); }
  emit(o) { this.onmessage({ data: typeof o === 'string' ? o : JSON.stringify(o) }); }
}
FakeWS.all = [];
const tick = () => new Promise((r) => setTimeout(r, 5));

test('flux : abonnement, lecture des prix, fraîcheur et formats des 4 exchanges', async () => {
  FakeWS.all = [];
  const f = new Feed({ WS: FakeWS, retryMs: 5 });
  assert.ok(f.want('perp', 'binance', 'XRP')); assert.ok(f.want('perp', 'okx', 'XRP')); assert.ok(f.want('perp', 'bitget', 'XRP')); assert.ok(f.want('perp', 'gate', 'XRP')); assert.ok(f.want('spot', 'binance', 'XRP'));
  assert.strictEqual(f.want('perp', 'mexc', 'XRP'), false);
  await tick();
  const by = (k) => FakeWS.all.find((w) => w.url.includes(k));
  assert.deepStrictEqual(by('fstream').sent[0].params, ['xrpusdt@bookTicker']);
  by('fstream').emit({ s: 'XRPUSDT', b: '2.0', B: '1', a: '2.001', A: '1' });
  FakeWS.all.find((w) => w.url.includes('ws.okx')).emit({ data: [{ instId: 'XRP-USDT-SWAP', bidPx: '2.01', askPx: '2.011' }] });
  by('bitget').emit({ data: [{ instId: 'XRPUSDT', bidPr: '2.02', askPr: '2.021' }] });
  by('fx-ws.gateio').emit({ event: 'update', result: { s: 'XRP_USDT', b: '2.03', a: '2.031' } });
  assert.deepStrictEqual([f.get('perp', 'binance', 'XRP').bid, f.get('perp', 'okx', 'XRP').ask, f.get('perp', 'bitget', 'XRP').bid, f.get('perp', 'gate', 'XRP').ask], [2.0, 2.011, 2.02, 2.031]);
  assert.strictEqual(f.get('spot', 'binance', 'XRP'), null);   // aucun message spot reçu
  assert.strictEqual(f.get('perp', 'okx', 'XRP', -1), null);   // périmé
  by('bitget').emit('pong'); // ignoré sans erreur
  f.want('perp', 'okx', 'DOGE'); // abonnement ajouté à chaud
  assert.strictEqual(FakeWS.all.find((w) => w.url.includes('ws.okx') && w.sent.length > 1).sent.pop().args[0].instId, 'DOGE-USDT-SWAP');
  f.close();
});

test('flux : reconnexion et réabonnement après coupure', async () => {
  FakeWS.all = [];
  const f = new Feed({ WS: FakeWS, retryMs: 5 });
  f.want('perp', 'gate', 'XRP'); await tick();
  FakeWS.all[0].close(); await tick(); await tick();
  assert.strictEqual(FakeWS.all.length, 2);
  assert.strictEqual(FakeWS.all[1].sent[0].payload[0], 'XRP_USDT');
  assert.strictEqual(f.status()['perp:gate'].open, true);
  f.close();
});
