'use strict';
(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ls = { get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : v; } catch (_) { return d; } }, set(k, v) { try { localStorage.setItem(k, v); } catch (_) { /* ignoré */ } } };

  const TITLES = { arb: 'Arbitrage', markets: 'Marchés', spot: 'Trading spot', fut: 'Futures', journal: 'Journal', settings: 'Réglages' };
  const VD = {
    ok: ['EXÉCUTABLE', 'ok'], weak: ['FAIBLE', 'weak'], unverified: ['À VÉRIFIER', 'warn'], thin: ['TROP FIN', 'warn'],
    suspect: ['SUSPECT', 'warn'], unprofitable: ['NON RENTABLE', 'bad'], trap: ['PIÈGE', 'bad'],
  };
  const SIG = { buy: 'ACHAT', weak_buy: 'ACHAT FAIBLE', exit: 'SORTIE', trend_up: 'TENDANCE ↑', trend_down: 'TENDANCE ↓' };

  const S = { state: null, view: 'arb', filter: ls.get('arb.filter', 'ok'), q: '', open: new Set(), spot: null, spotTf: ls.get('sp.tf', '4h'), spFilter: ls.get('sp.f', 'signals'), fut: null, futMode: ls.get('fut.m', 'carry'), coin: null, journal: null, err: '' };

  // ------------------------------------------------------------ utilitaires
  const L = (x, d) => x.toLocaleString('fr-FR', { minimumFractionDigits: d, maximumFractionDigits: d });
  const px = (x) => (x == null || !isFinite(x) ? '—' : x >= 100 ? L(x, 2) : x >= 1 ? L(x, 4) : x >= 0.01 ? L(x, 6) : Number(x.toPrecision(4)).toLocaleString('fr-FR', { maximumFractionDigits: 12 }));
  const usd = (x, d = 2) => (x == null || !isFinite(x) ? '—' : (x < 0 ? '−' : '') + Math.abs(x).toLocaleString('fr-FR', { minimumFractionDigits: d, maximumFractionDigits: d }) + ' $');
  const pct = (x, d = 2, sign = false) => (x == null || !isFinite(x) ? '—' : (sign && x > 0 ? '+' : x < 0 ? '−' : '') + L(Math.abs(x), d) + ' %');
  const cmp = (v) => (v >= 1e9 ? L(v / 1e9, 2) + ' Md' : v >= 1e6 ? L(v / 1e6, 1) + ' M' : v >= 1e3 ? (v / 1e3).toFixed(0) + ' k' : Math.round(v).toString());
  const cls = (x) => (x > 0 ? 'up' : x < 0 ? 'down' : 'muted');
  const exName = (id) => { const e = S.state && S.state.exchanges.find((x) => x.id === id); return e ? e.name : id.toUpperCase(); };
  const exUrl = (id, coin) => { const e = S.state && S.state.exchanges.find((x) => x.id === id); return e && e.url ? e.url.replace('{B}', coin).replace('{b}', coin.toLowerCase()) : ''; };
  const ago = (t) => { const s = Math.max(0, Math.round((Date.now() - t) / 1000)); return s < 60 ? `${s} s` : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.round(s / 3600)} h`; };
  const dur = (m) => (m < 1 ? '< 1 min' : m < 60 ? `${Math.round(m)} min` : `${(m / 60).toFixed(1)} h`);

  async function api(path, opts = {}) {
    const headers = { ...(opts.body ? { 'content-type': 'application/json' } : {}) };
    const key = ls.get('arbi.key', '');
    if (key) headers['x-key'] = key;
    const r = await fetch(path, { ...opts, headers, signal: AbortSignal.timeout(opts.timeout || 40000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(j.error || `HTTP ${r.status}`); e.status = r.status; throw e; }
    return j;
  }

  // ------------------------------------------------------------ navigation
  function go(v) {
    S.view = v;
    $$('.view').forEach((x) => x.classList.toggle('on', x.id === 'v-' + v));
    $$('.navb').forEach((b) => { b.classList.toggle('on', b.dataset.v === v); b.setAttribute('aria-current', b.dataset.v === v ? 'page' : 'false'); });
    $('#pageTitle').textContent = TITLES[v];
    $('#pageTitle').classList.toggle('hidden', false);
    ls.set('arb.view', v);
    scrollTo(0, 0);
    if (v === 'spot') loadSpot();
    if (v === 'fut') loadFut();
    if (v === 'journal') loadJournal();
    if (v === 'settings') { fillSettings(); loadLogs(); }
    if (v === 'markets') loadScreener();
    render();
  }

  // ------------------------------------------------------------ état serveur
  async function poll() {
    try {
      S.state = await api('/api/state', { timeout: 15000 });
      S.err = '';
    } catch (e) { S.err = e.message; }
    header();
    render();
  }

  function header() {
    const st = S.state, dot = $('#liveDot'), txt = $('#liveTxt'), banner = $('#alertBanner');
    if (!st) { dot.className = 'dot bad'; txt.textContent = S.err ? 'Hors ligne' : 'Connexion…'; return; }
    const on = st.exchanges.filter((e) => e.enabled && e.ok).length, tot = st.exchanges.filter((e) => e.enabled).length;
    const fresh = st.scan.at && st.now - st.scan.at < 60000;
    dot.className = 'dot ' + (fresh && on === tot ? 'ok' : fresh && on ? 'warn' : 'bad');
    txt.textContent = st.scan.at ? `${on}/${tot} exchanges · ${ago(st.scan.at)}` : 'Premier scan…';
    const down = st.exchanges.filter((e) => e.enabled && e.ok === false);
    if (S.err) { banner.textContent = 'Connexion au serveur perdue. Nouvelle tentative…'; banner.classList.remove('hidden'); }
    else if (down.length && st.scan.at) { banner.textContent = `Indisponible : ${down.map((e) => e.name).join(', ')}. Les autres exchanges restent analysés.`; banner.classList.remove('hidden'); }
    else banner.classList.add('hidden');
  }

  function render() {
    if (!S.state) { if (S.view === 'arb') $('#arbList').innerHTML = '<div class="empty">Chargement des exchanges…</div>'; return; }
    if (S.view === 'arb') renderArb();
    if (S.view === 'markets') renderHealth();
  }

  // ------------------------------------------------------------ ARBITRAGE
  function renderArb() {
    const st = S.state, opps = st.opps;
    const n = (v) => opps.filter((o) => o.verdict === v).length;
    const on = st.exchanges.filter((e) => e.enabled && e.ok).length;
    $('#arbKpis').innerHTML = `
      <div class="card kpi"><div class="l">Exchanges en ligne</div><div class="v">${on}/${st.exchanges.filter((e) => e.enabled).length}</div></div>
      <div class="card kpi"><div class="l">Pièces comparées</div><div class="v">${st.scan.coins || '—'}</div></div>
      <div class="card kpi"><div class="l">Exécutables</div><div class="v ${n('ok') ? 'up' : ''}">${n('ok')}</div></div>
      <div class="card kpi"><div class="l">Pièges / suspects</div><div class="v ${n('trap') + n('suspect') ? 'warn' : ''}">${n('trap') + n('suspect')}</div></div>`;
    const F = [['ok', 'Exécutables'], ['all', 'Toutes'], ['risk', 'Suspects & pièges'], ['todo', 'À vérifier']];
    $('#arbChips').innerHTML = F.map(([k, l]) => `<button data-f="${k}" class="${S.filter === k ? 'on' : ''}">${l}</button>`).join('') + `<button data-f="q" class="${S.q ? 'on' : ''}">${S.q ? 'Filtre : ' + esc(S.q) + ' ✕' : 'Rechercher…'}</button>`;
    let list = opps;
    if (S.filter === 'ok') list = opps.filter((o) => o.verdict === 'ok');
    else if (S.filter === 'risk') list = opps.filter((o) => ['suspect', 'trap', 'unprofitable', 'thin'].includes(o.verdict));
    else if (S.filter === 'todo') list = opps.filter((o) => ['unverified', 'weak'].includes(o.verdict));
    if (S.q) list = list.filter((o) => o.coin.includes(S.q));
    const box = $('#arbList');
    if (!list.length) {
      const why = Object.entries(st.scan.rejected || {}).map(([k, v]) => `${v} cotations écartées (${k})`).join(' · ');
      box.innerHTML = `<div class="card empty">${!st.scan.at ? 'Premier scan en cours…' : S.filter === 'ok' ? 'Aucune opportunité exécutable pour l’instant. C’est normal : la plupart des écarts disparaissent après frais.' : 'Aucun résultat avec ce filtre.'}${why ? `<div style="font-size:12px;margin-top:8px">Filtres appliqués : ${esc(why)}</div>` : ''}</div>`;
      return;
    }
    box.innerHTML = list.slice(0, 60).map(oppCard).join('');
  }

  function oppCard(o) {
    const [lab, vc] = VD[o.verdict] || ['?', 'weak'];
    const sim = o.sim, W = o.wallets;
    const wtxt = (w) => (w === undefined || w === null ? 'non publié' : `${w.deposit ? 'dépôt ✓' : 'dépôt ✗'} · ${w.withdraw ? 'retrait ✓' : 'retrait ✗'}`);
    const reasons = (o.reasons || []).map((r) => `<div class="reason ${o.verdict === 'trap' ? 'bad' : ''}">${esc(r)}</div>`).join('');
    const net = sim
      ? `<div class="net"><div><div class="l muted" style="font-size:11px">Gain net sur ${usd(sim.capital, 0)}</div><div class="n ${cls(sim.netPre)}">${pct(sim.netPrePct, 2, true)}</div></div><div style="text-align:right"><div class="l muted" style="font-size:11px">En dollars</div><div class="v ${cls(sim.netPre)}" style="font-size:18px;font-weight:700">${usd(sim.netPre)}</div></div></div>`
      : `<div class="net"><div><div class="l muted" style="font-size:11px">Net estimé (frais seulement)</div><div class="n ${cls(o.quickNet)}">${pct(o.quickNet, 2, true)}</div></div><div class="muted" style="font-size:12px;text-align:right">non vérifié<br>par le carnet</div></div>`;
    const detail = `
      <details class="more" data-k="${esc(o.key)}" ${S.open.has(o.key) ? 'open' : ''}><summary>Détails de l’opportunité</summary>
        ${sim ? `<div class="kv"><span>Prix moyen d’achat (carnet)</span><span>${px(sim.avgBuy)}</span></div>
        <div class="kv"><span>Prix moyen de vente (carnet)</span><span>${px(sim.avgSell)}</span></div>
        <div class="kv"><span>Glissement achat / vente</span><span>${pct(sim.slipBuy, 3)} / ${pct(sim.slipSell, 3)}</span></div>
        <div class="kv"><span>Net avec transfert de la pièce</span><span>${sim.netXfer == null ? 'frais de retrait inconnus' : usd(sim.netXfer) + ' (frais ' + usd(sim.withdrawFeeUsd) + ')'}</span></div>` : ''}
        ${o.best ? `<div class="kv"><span>Taille la plus rentable</span><span>${o.best.size ? usd(o.best.size, 0) + ' → ' + usd(o.best.net) : '—'}</span></div>
        <div class="kv"><span>Taille maximale encore positive</span><span>${o.best.maxPositive ? usd(o.best.maxPositive, 0) : '< 25 $'}</span></div>` : ''}
        <div class="kv"><span>Frais pris en compte</span><span>${o.feeB}% + ${o.feeS}%</span></div>
        <div class="kv"><span>Écart brut / net estimé</span><span>${pct(o.gross)} / ${pct(o.quickNet)}</span></div>
        <div class="kv"><span>${esc(exName(o.buyEx))} : dépôt / retrait</span><span>${esc(wtxt(W && W.buy))}</span></div>
        <div class="kv"><span>${esc(exName(o.sellEx))} : dépôt / retrait</span><span>${esc(wtxt(W && W.sell))}</span></div>
        <div class="kv"><span>Volume 24 h (achat / vente)</span><span>${cmp(o.buyVol)} / ${cmp(o.sellVol)} $</span></div>
        <div class="kv"><span>Spread (achat / vente)</span><span>${pct(o.buySpread, 3)} / ${pct(o.sellSpread, 3)}</span></div>
        <div class="kv"><span>Exchanges comparés</span><span>${o.venues}</span></div>
        <div class="kv"><span>Visible depuis</span><span>${dur(o.age)}</span></div>
        <div class="links"><a href="${esc(exUrl(o.buyEx, o.coin))}" target="_blank" rel="noopener noreferrer">Ouvrir ${esc(exName(o.buyEx))}</a><a href="${esc(exUrl(o.sellEx, o.coin))}" target="_blank" rel="noopener noreferrer">Ouvrir ${esc(exName(o.sellEx))}</a><a href="#" data-cmp="${esc(o.coin)}">Comparer partout</a></div>
      </details>`;
    return `<div class="card opp">
      <div class="opp-h"><div class="coin">${esc(o.coin)}<small>/USDT</small></div><span class="vd ${vc}">${lab}</span></div>
      <div class="route">Acheter <b>${esc(exName(o.buyEx))}</b> → Vendre <b>${esc(exName(o.sellEx))}</b></div>
      <div class="m3"><div><div class="l">Prix d’achat</div><div class="v">${px(o.buy)}</div></div><div><div class="l">Prix de vente</div><div class="v">${px(o.sell)}</div></div><div><div class="l">Écart brut</div><div class="v">${pct(o.gross)}</div></div></div>
      ${net}${reasons ? `<div class="reasons">${reasons}</div>` : ''}${detail}</div>`;
  }

  // ------------------------------------------------------------ MARCHÉS
  async function loadScreener() {
    try {
      const j = await api('/api/screener', { timeout: 15000 });
      $('#screener').innerHTML = `<div class="card"><div class="trow hd"><span>Pièce</span><span class="r">Prix</span><span class="r">Volume</span><span class="r">Écart</span></div>${j.rows.slice(0, 60).map((r) => `<div class="trow click" data-coin="${esc(r.coin)}"><span><b>${esc(r.coin)}</b> <span class="muted" style="font-size:11px">${r.venues} ex.</span></span><span class="r">${px(r.price)}</span><span class="r">${cmp(r.vol)}</span><span class="r ${r.gap >= 0.4 ? 'up' : 'muted'}">${pct(r.gap)}</span></div>`).join('') || '<div class="empty">Pas encore de données</div>'}</div>`;
    } catch (e) { $('#screener').innerHTML = `<div class="card empty">${esc(e.message)}</div>`; }
  }

  async function showCoin(sym) {
    sym = String(sym || '').trim();
    if (!sym) return;
    $('#coinQ').value = sym.toUpperCase();
    const out = $('#coinOut');
    out.innerHTML = '<div class="empty">Recherche…</div>';
    try {
      const j = await api('/api/coin?q=' + encodeURIComponent(sym), { timeout: 15000 });
      if (!j.rows.length) { out.innerHTML = `<div class="empty">« ${esc(j.coin)} » introuvable en USDT sur les exchanges actifs.</div>`; return; }
      out.innerHTML = `<div style="margin-top:12px"><div style="display:flex;justify-content:space-between;align-items:baseline"><span class="coin">${esc(j.coin)}<small>/USDT</small></span><span class="muted" style="font-size:12px">Médiane ${px(j.median)}</span></div>
        <div class="trow hd" style="grid-template-columns:1fr 1fr 1fr .8fr;margin-top:10px"><span>Exchange</span><span class="r">Achat (ask)</span><span class="r">Vente (bid)</span><span class="r">Écart méd.</span></div>
        ${j.rows.map((r) => `<div class="trow" style="grid-template-columns:1fr 1fr 1fr .8fr"><span><a href="${esc(r.url)}" target="_blank" rel="noopener noreferrer" style="color:inherit;font-weight:600">${esc(r.name)}</a><br><span class="muted" style="font-size:11px">vol ${cmp(r.vol)} · spr ${pct(r.spread, 2)}</span></span><span class="r ${r.ex === j.bestBuy ? 'hi' : ''}">${px(r.ask)}</span><span class="r ${r.ex === j.bestSell ? 'hi' : ''}">${px(r.bid)}</span><span class="r ${Math.abs(r.dev) > 1 ? 'warn' : 'muted'}">${pct(r.dev, 2, true)}</span></div>`).join('')}
        <div class="muted" style="font-size:12px;margin-top:10px">${j.gross > 0 ? `Meilleur écart brut : acheter ${esc(exName(j.bestBuy))}, vendre ${esc(exName(j.bestSell))} = <b>${pct(j.gross)}</b> avant frais.` : 'Pas d’écart brut positif entre exchanges.'}</div></div>`;
    } catch (e) { out.innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
  }

  function renderHealth() {
    if (!S.state) return;
    $('#exHealth').innerHTML = S.state.exchanges.map((e) => `<div class="exh"><span class="dot ${!e.enabled ? '' : e.ok ? 'ok' : e.ok === false ? 'bad' : 'warn'}"></span><div class="grow"><b>${esc(e.name)}</b>${e.enabled ? '' : ' <span class="muted">(désactivé)</span>'}<small>${e.ok === false ? esc(e.err) : e.count ? `${e.count} paires USDT · ${e.ms} ms · il y a ${ago(e.at)}` : 'en attente'}</small></div><span class="chip">${e.wallet ? 'statut dépôt/retrait' : 'frais ' + e.fee + '%'}</span></div>`).join('');
  }

  // ------------------------------------------------------------ SPOT
  async function loadSpot() {
    $$('#spTf button').forEach((b) => b.classList.toggle('on', b.dataset.tf === S.spotTf));
    $('#spBal').value = ls.get('sp.bal', '100'); $('#spRisk').value = ls.get('sp.risk', '1');
    $('#spList').innerHTML = '<div class="card empty">Analyse des bougies en cours (jusqu’à 20 s)…</div>';
    try { S.spot = await api('/api/spot?tf=' + S.spotTf, { timeout: 60000 }); renderSpot(); }
    catch (e) { $('#spList').innerHTML = `<div class="card empty">${esc(e.message)}</div>`; }
  }

  function renderSpot() {
    if (!S.spot) return;
    const F = [['signals', 'Signaux'], ['up', 'Tendance haussière'], ['all', 'Toutes']];
    $('#spChips').innerHTML = F.map(([k, l]) => `<button data-f="${k}" class="${S.spFilter === k ? 'on' : ''}">${l}</button>`).join('');
    const bal = Number($('#spBal').value) || 0, risk = Number($('#spRisk').value) || 1;
    let list = S.spot.list;
    if (S.spFilter === 'signals') list = list.filter((x) => ['buy', 'weak_buy', 'exit'].includes(x.state));
    else if (S.spFilter === 'up') list = list.filter((x) => ['buy', 'weak_buy', 'trend_up'].includes(x.state));
    if (!list.length) { $('#spList').innerHTML = `<div class="card empty">Aucun signal pour l’instant sur ${esc(S.spot.tf)}. Sur 4 h ou 1 jour, c’est normal : il y en a peu, c’est le but.${S.spot.failed ? `<div style="font-size:12px;margin-top:6px">${S.spot.failed} pièce(s) sans bougies.</div>` : ''}</div>`; return; }
    $('#spList').innerHTML = list.map((x) => {
      const riskUsd = bal * risk / 100, d = x.close - x.sl;
      let qty = d > 0 ? riskUsd / d : 0, cost = qty * x.close, capped = false;
      if (cost > bal) { qty = bal / x.close; cost = bal; capped = true; }
      const lossAtSl = qty * d;
      return `<div class="card opp"><div class="opp-h"><div class="coin">${esc(x.coin)}<small>/USDT · ${esc(S.spot.tf)}</small></div><span class="sig ${x.state}">${SIG[x.state]}</span></div>
        <div class="route">Prix <b>${px(x.price)}</b> ${x.chg == null ? '' : `<span class="${cls(x.chg)}">${pct(x.chg, 2, true)} 24 h</span>`}</div>
        <div class="m3"><div><div class="l">Entrée (clôture)</div><div class="v">${px(x.close)}</div></div><div><div class="l">Stop (2 ATR)</div><div class="v down">${px(x.sl)}</div></div><div><div class="l">Distance stop</div><div class="v">${pct(x.slPct, 1)}</div></div></div>
        <div class="m3" style="margin-top:10px"><div><div class="l">Objectif 1R</div><div class="v up">${px(x.tp1)}</div></div><div><div class="l">Objectif 2R</div><div class="v up">${px(x.tp2)}</div></div><div><div class="l">Objectif 3R</div><div class="v up">${px(x.tp3)}</div></div></div>
        ${['buy', 'weak_buy'].includes(x.state) ? `<div class="net"><div><div class="l muted" style="font-size:11px">Taille pour ${risk}% de risque</div><div class="v" style="font-size:18px;font-weight:700">${usd(cost)}</div></div><div style="text-align:right"><div class="l muted" style="font-size:11px">Perte si le stop saute</div><div class="v down" style="font-weight:700">${usd(-lossAtSl)}</div></div></div>${capped ? '<div class="reason" style="margin-top:8px">Taille limitée par ton capital : le stop est large par rapport à ce capital.</div>' : ''}` : ''}
        <details class="more"><summary>Indicateurs</summary><div class="kv"><span>EMA 12 / EMA 50</span><span>${px(x.ema12)} / ${px(x.ema50)}</span></div><div class="kv"><span>EMA 200</span><span>${x.ema200 ? px(x.ema200) + (x.above200 ? ' (prix au-dessus)' : ' (prix en dessous)') : 'pas assez de bougies'}</span></div><div class="kv"><span>RSI 14</span><span>${x.rsi == null ? '—' : x.rsi.toFixed(0)}</span></div><div class="kv"><span>Volume 24 h</span><span>${cmp(x.vol)} $</span></div>${x.state === 'weak_buy' ? '<div class="reason" style="margin-top:8px">Croisement haussier, mais prix sous l’EMA 200 ou RSI trop élevé : signal moins fiable.</div>' : ''}</details></div>`;
    }).join('');
  }

  // ------------------------------------------------------------ FUTURES
  async function loadFut() {
    $$('#futSeg button').forEach((b) => b.classList.toggle('on', b.dataset.m === S.futMode));
    $('#futList').innerHTML = '<div class="card empty">Lecture du funding…</div>';
    try { S.fut = await api('/api/futures', { timeout: 40000 }); renderFut(); }
    catch (e) { $('#futList').innerHTML = `<div class="card empty">${esc(e.message)}</div>`; }
  }

  function renderFut() {
    const f = S.fut; if (!f) return;
    $$('#futSeg button').forEach((b) => b.classList.toggle('on', b.dataset.m === S.futMode));
    $('#futNote').textContent = S.futMode === 'carry'
      ? 'Portage : tu achètes la pièce en spot et tu vends le même montant en perpétuel. Tu encaisses le funding quand il est positif, sans parier sur le prix. Risques : le funding peut devenir négatif, la jambe short peut être liquidée si le prix monte fort (garde une marge large).'
      : 'Écart : tu vends le perpétuel sur l’exchange au funding le plus haut et tu achètes celui au funding le plus bas. Le gain vient de la différence de funding. Risques : deux marges à surveiller, et l’écart peut se refermer.';
    const down = Object.entries(f.health || {}).filter(([, h]) => !h.ok).map(([id]) => f.names[id] || id);
    const rows = S.futMode === 'carry' ? f.carry : f.spread;
    const head = down.length ? `<div class="notice" style="margin-bottom:10px">Indisponible : ${esc(down.join(', '))}</div>` : '';
    if (!rows.length) { $('#futList').innerHTML = head + '<div class="card empty">Aucune donnée de funding exploitable.</div>'; return; }
    $('#futList').innerHTML = head + rows.slice(0, 40).map((r) => {
      const chips = r.rates.map((x) => `<span class="chip ${x.annual > 0 ? '' : 'warn'}">${esc(f.names[x.ex] || x.ex)} ${pct(x.annual, 0, true)}${x.hours !== 8 ? ` · ${x.hours} h` : ''}</span>`).join('');
      const warn = (r.flags || []).includes('extreme') ? '<div class="reason" style="margin-top:8px">Rendement extrême : souvent éphémère ou lié à une pièce peu liquide.</div>' : (r.flags || []).includes('interval') ? '<div class="reason" style="margin-top:8px">Période de funding différente de 8 h (prise en compte).</div>' : '';
      return S.futMode === 'carry'
        ? `<div class="card opp"><div class="opp-h"><div class="coin">${esc(r.coin)}<small>PERP</small></div><span class="vd ok">${pct(r.annual, 0, true)} / an</span></div>
          <div class="route">Short perpétuel sur <b>${esc(f.names[r.ex] || r.ex)}</b> + achat spot</div>
          <div class="m3"><div><div class="l">Funding / période</div><div class="v">${pct(r.rate * 100, 4, true)}</div></div><div><div class="l">Frais A/R</div><div class="v">${pct(r.cost, 2)}</div></div><div><div class="l">Frais amortis en</div><div class="v">${r.breakevenDays == null ? '—' : r.breakevenDays < 1 ? '< 1 j' : Math.round(r.breakevenDays) + ' j'}</div></div></div>
          <div class="m2" style="margin-top:10px"><div><div class="l">Base (mark / index)</div><div class="v">${r.basis == null ? '—' : pct(r.basis, 3, true)}</div></div><div><div class="l">Volume 24 h</div><div class="v">${cmp(r.vol)} $</div></div></div>
          <div class="ratechips">${chips}</div>${warn}</div>`
        : `<div class="card opp"><div class="opp-h"><div class="coin">${esc(r.coin)}<small>PERP</small></div><span class="vd ok">${pct(r.annual, 0, true)} / an</span></div>
          <div class="route">Short <b>${esc(f.names[r.shortEx] || r.shortEx)}</b> · Long <b>${esc(f.names[r.longEx] || r.longEx)}</b></div>
          <div class="m3"><div><div class="l">Différence annualisée</div><div class="v">${pct(r.annual, 0)}</div></div><div><div class="l">Frais A/R</div><div class="v">${pct(r.cost, 2)}</div></div><div><div class="l">Frais amortis en</div><div class="v">${r.breakevenDays == null ? '—' : r.breakevenDays < 1 ? '< 1 j' : Math.round(r.breakevenDays) + ' j'}</div></div></div>
          <div class="ratechips">${chips}</div>${warn}</div>`;
    }).join('');
  }

  // ------------------------------------------------------------ JOURNAL
  async function loadJournal() {
    try { S.journal = await api('/api/journal', { timeout: 15000 }); } catch (e) { $('#jList').innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
    const j = S.journal, s = j.stats;
    $('#jKpis').innerHTML = `<div class="card kpi"><div class="l">Exécutables détectées</div><div class="v">${s.ok || 0}</div></div><div class="card kpi"><div class="l">Pièges repérés</div><div class="v">${s.traps || 0}</div></div><div class="card kpi"><div class="l">Meilleur net</div><div class="v up">${s.best ? pct(s.best) : '—'}</div></div><div class="card kpi"><div class="l">Gain net moyen</div><div class="v">${j.items.length ? pct(j.items.reduce((a, b) => a + b.net, 0) / j.items.length) : '—'}</div></div>`;
    $('#jList').innerHTML = j.items.length ? j.items.slice(0, 100).map((x) => `<div class="row"><div class="grow"><div class="t1">${esc(x.coin)} <span class="muted" style="font-weight:400;font-size:12px">${esc(exName(x.buyEx))} → ${esc(exName(x.sellEx))}</span></div><div class="muted" style="font-size:12px">${new Date(x.t).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })} · brut ${pct(x.gross)} · visible ${dur(x.age)}</div></div><div style="text-align:right"><div class="up" style="font-weight:700">${pct(x.net, 2, true)}</div><div class="muted" style="font-size:12px">${usd(x.netUsd)} / ${usd(x.capital, 0)}</div></div></div>`).join('') : '<div class="empty">Rien pour l’instant. Les opportunités exécutables s’inscrivent ici automatiquement : utilise ce journal pour juger, après quelques jours, si l’arbitrage vaut le coup avec ton capital.</div>';
  }

  // ------------------------------------------------------------ RÉGLAGES
  function fillSettings() {
    const st = S.state; if (!st) return;
    const s = st.settings, v = (id, x) => { $(id).value = x; };
    v('#sCapital', s.capital); v('#sMinNet', s.minNetPct); v('#sMinGross', s.minGrossPct); v('#sMinVol', s.minVolume); v('#sSpread', s.maxSpreadPct);
    v('#sSuspect', s.suspectGrossPct); v('#sColl', s.collisionPct); v('#sPersist', s.persistMin); v('#sScan', s.scanSec); v('#sTop', s.verifyTop);
    v('#sBlack', (s.blacklist || []).join(', ')); v('#sFutVol', s.futures.minVol); v('#sSpotN', s.spot.count);
    $('#sAlert').checked = s.alerts.on; v('#sAlNet', s.alerts.minNetPct); v('#sAlCd', s.alerts.cooldownMin);
    $('#sEx').innerHTML = st.exchanges.map((e) => `<div class="exrow"><label class="sw" style="min-height:40px"><span class="nm"><span class="t">${esc(e.name)}</span><small>${e.wallet ? 'statut dépôt/retrait vérifié' : 'statut non public'}</small></span><input type="checkbox" data-ex="${e.id}" ${e.enabled ? 'checked' : ''}><span class="track"></span></label><input type="number" step="0.01" min="0" max="2" data-fee="${e.id}" value="${e.fee}" aria-label="Frais ${esc(e.name)} en %"></div>`).join('');
    $('#tgStatus').textContent = st.telegram.linked ? 'Telegram relié.' + (st.telegram.error ? ` Dernière erreur : ${st.telegram.error}` : '') : 'Telegram non configuré : ajoute TELEGRAM_BOT_TOKEN et TELEGRAM_CHAT_ID dans les variables d’environnement de Render.';
    $('#sysInfo').innerHTML = `Version ${esc(st.version)}. Stockage : ${st.storage.remote ? 'Upstash (permanent)' + (st.storage.error ? ' — erreur : ' + esc(st.storage.error) : '') : 'disque du serveur (effacé à chaque redéploiement sur Render gratuit ; ajoute Upstash pour tout garder)'}.<br>Accès : ${st.secured ? 'réglages protégés par clé.' : 'public. N’importe qui ayant le lien peut changer les réglages : ajoute la variable ARBI_KEY pour les protéger.'}`;
    $('#keyBox').classList.toggle('hidden', !st.secured);
    if (st.secured) $('#sKey').value = ls.get('arbi.key', '');
  }

  async function saveSettings() {
    const num = (id) => Number($(id).value), msg = $('#sMsg');
    const body = {
      capital: num('#sCapital'), minNetPct: num('#sMinNet'), minGrossPct: num('#sMinGross'), minVolume: num('#sMinVol'), maxSpreadPct: num('#sSpread'),
      suspectGrossPct: num('#sSuspect'), collisionPct: num('#sColl'), persistMin: num('#sPersist'), scanSec: num('#sScan'), verifyTop: num('#sTop'),
      blacklist: $('#sBlack').value.split(/[,\s]+/).filter(Boolean),
      exchanges: Object.fromEntries($$('[data-ex]').map((i) => [i.dataset.ex, i.checked])),
      fees: Object.fromEntries($$('[data-fee]').map((i) => [i.dataset.fee, Number(i.value)])),
      futures: { minVol: num('#sFutVol') }, spot: { count: num('#sSpotN') },
      alerts: { on: $('#sAlert').checked, minNetPct: num('#sAlNet'), cooldownMin: num('#sAlCd') },
    };
    if (S.state && S.state.secured) ls.set('arbi.key', $('#sKey').value.trim());
    msg.style.color = 'var(--muted)'; msg.textContent = 'Enregistrement…';
    try { await api('/api/settings', { method: 'POST', body: JSON.stringify(body) }); msg.style.color = 'var(--up)'; msg.textContent = 'Réglages enregistrés. Appliqués au prochain scan.'; await poll(); }
    catch (e) { msg.style.color = 'var(--down)'; msg.textContent = e.status === 401 ? 'Clé incorrecte ou manquante.' : e.message; }
  }

  async function loadLogs() {
    try { const j = await api('/api/logs', { timeout: 10000 }); $('#logBox').innerHTML = j.logs.length ? j.logs.map((l) => `<div class="${esc(l.level)}">${new Date(l.t).toLocaleTimeString('fr-FR')} ${esc(l.msg)}</div>`).join('') : '<div class="muted">Rien à signaler.</div>'; } catch (_) { /* ignoré */ }
  }

  // ------------------------------------------------------------ événements
  document.addEventListener('click', (e) => {
    const t = e.target;
    const nav = t.closest('.navb'); if (nav) return go(nav.dataset.v);
    const chip = t.closest('#arbChips button');
    if (chip) {
      if (chip.dataset.f === 'q') { const q = S.q ? '' : (prompt('Pièce à rechercher (ex. OP)') || ''); S.q = q.trim().toUpperCase(); }
      else { S.filter = chip.dataset.f; ls.set('arb.filter', S.filter); }
      return renderArb();
    }
    const cmpA = t.closest('[data-cmp]'); if (cmpA) { e.preventDefault(); go('markets'); return showCoin(cmpA.dataset.cmp); }
    const row = t.closest('[data-coin]'); if (row) { showCoin(row.dataset.coin); return $('#coinQ').scrollIntoView({ behavior: 'smooth', block: 'center' }); }
    const tf = t.closest('#spTf button'); if (tf) { S.spotTf = tf.dataset.tf; ls.set('sp.tf', S.spotTf); return loadSpot(); }
    const sf = t.closest('#spChips button'); if (sf) { S.spFilter = sf.dataset.f; ls.set('sp.f', S.spFilter); return renderSpot(); }
    const fm = t.closest('#futSeg button'); if (fm) { S.futMode = fm.dataset.m; ls.set('fut.m', S.futMode); return renderFut(); }
  });
  document.addEventListener('toggle', (e) => { const d = e.target; if (d.matches && d.matches('details.more[data-k]')) { d.open ? S.open.add(d.dataset.k) : S.open.delete(d.dataset.k); } }, true);
  $('#coinGo').addEventListener('click', () => showCoin($('#coinQ').value));
  $('#coinQ').addEventListener('keydown', (e) => { if (e.key === 'Enter') showCoin($('#coinQ').value); });
  $('#sSave').addEventListener('click', saveSettings);
  $('#spBal').addEventListener('input', () => { ls.set('sp.bal', $('#spBal').value); renderSpot(); });
  $('#spRisk').addEventListener('input', () => { ls.set('sp.risk', $('#spRisk').value); renderSpot(); });
  $('#jClear').addEventListener('click', async () => { if (!confirm('Effacer tout le journal ?')) return; try { await api('/api/journal/clear', { method: 'POST', body: '{}' }); loadJournal(); } catch (e) { alert(e.status === 401 ? 'Clé requise (Réglages).' : e.message); } });
  $('#tgTest').addEventListener('click', async () => { const m = $('#sMsg'); try { await api('/api/telegram/test', { method: 'POST', body: '{}' }); m.style.color = 'var(--up)'; m.textContent = 'Message envoyé sur Telegram.'; } catch (e) { m.style.color = 'var(--down)'; m.textContent = e.message; } });
  $('#refreshBtn').addEventListener('click', async () => {
    const b = $('#refreshBtn'); b.classList.add('spin');
    try { await api('/api/scan', { method: 'POST', body: '{}', timeout: 60000 }); } catch (e) { if (e.status !== 429) S.err = e.message; }
    await poll(); b.classList.remove('spin');
    if (S.view === 'spot') loadSpot(); if (S.view === 'fut') loadFut();
  });

  // ------------------------------------------------------------ démarrage
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  go(['arb', 'markets', 'spot', 'fut', 'journal', 'settings'].includes(ls.get('arb.view', 'arb')) ? ls.get('arb.view', 'arb') : 'arb');
  poll();
  setInterval(() => { if (!document.hidden) { poll(); if (S.view === 'markets') loadScreener(); } }, 6000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
})();
