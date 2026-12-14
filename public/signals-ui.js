/* Basket Live Elite — pantalla "Señales" (estilo Tinder) + seguimiento en vivo (v2.9)
 *
 * Qué hace, en criollo:
 *  - No te hace buscar partidos: trae los que valen la pena y te muestra UNO a la vez.
 *  - El filtro es ESTRICTO y está a la vista/configurable: un partido entra solo si su mejor
 *    jugada es APOSTAR y supera un umbral de valor esperado (EV) y de confianza. Eso lo decide
 *    window.BLA.screen() (el mismo motor del informe), no una corazonada.
 *  - Si marcás "Seguir en vivo", la app le hace seguimiento sola: cada ~30 s recalcula y te da
 *    una señal de SALIDA (mantener / tomar ganancia / cortar), con el porqué. Siempre es aviso,
 *    nunca una apuesta automática: la app no entra a ninguna casa de apuestas.
 *
 * Fuente de datos: /api/live-feed (fuentes deportivas abiertas, con respaldo y caché). Las cuotas
 * finas (ganador, escalera de puntos) salen mejor de una captura: por eso, si no hay señales en
 * vivo, te manda al Lector Pro. Las capturas son la fuente que siempre está disponible.
 */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const LS = 'ble.tracked.v1';
  const SPORTS = [['nba', 'NBA'], ['ncaab', 'NCAA'], ['wnba', 'WNBA']];
  const SIGNAL_LABEL = { mantener: ['Mantené', 'hold'], tomar_ganancia: ['Tomá ganancia', 'enter'], cortar: ['Cortá', 'no'], cerrar: ['Cerrá', 'no'] };
  let feed = { signals: [], analyses: [], matches: [], source: null, note: '' };
  let idx = 0, timer = null;

  const read = () => { try { return JSON.parse(localStorage.getItem(LS)) || []; } catch (_) { return []; } };
  const write = a => { try { localStorage.setItem(LS, JSON.stringify(a)); } catch (_) { } };
  const bankroll = () => Math.max(0, Number(($('sigBank') || {}).value) || Number(($('bankroll') || {}).value) || 0);

  function panelHTML() {
    return `
    <div class="card">
      <h2>🎯 Señales</h2>
      <p class="muted" style="margin:.2rem 0 .6rem">Análisis y aviso. La app no apuesta ni entra a ninguna casa de apuestas.</p>
      <div class="actions" style="align-items:center">
        <label>Deporte <select id="sigSport">${SPORTS.map(s => `<option value="${s[0]}">${s[1]}</option>`).join('')}</select></label>
        <label>Bankroll <input id="sigBank" type="number" min="0" step="1000" value="100000" style="width:120px"></label>
        <button id="sigGo" class="primary">Buscar señales</button>
      </div>
      <div class="actions" style="align-items:center">
        <label title="Valor esperado mínimo para mostrar un partido">EV mínimo <input id="sigMinEv" type="number" min="0" max="0.5" step="0.01" value="0.06" style="width:80px"></label>
        <label>Confianza mínima <select id="sigMinConf"><option value="media" selected>media</option><option value="alta">alta</option></select></label>
        <span id="sigStatus" class="muted" style="font-size:.85rem"></span>
      </div>
      <div id="sigCard" style="margin-top:8px"></div>
    </div>
    <div class="card">
      <h2>📡 Siguiendo en vivo <button id="sigRefresh" style="float:right;padding:4px 10px">Actualizar</button></h2>
      <div id="sigTracked" class="muted">No estás siguiendo ningún partido todavía.</div>
    </div>`;
  }

  function fmtPct(x) { return (x > 0 ? '+' : '') + (x * 100).toFixed(1) + '%'; }

  function renderCard() {
    const box = $('sigCard'); if (!box) return;
    const list = feed.signals || [];
    if (!list.length) {
      box.innerHTML = `<div class="lp-tag no" style="display:inline-block;margin-bottom:6px">Sin señales ahora</div>
        <p class="muted">Ningún partido en vivo pasa el filtro estricto (EV y confianza) en este momento. Esto es normal: casi nunca hay valor claro, y preservar el bankroll es ganar.</p>
        <p class="muted">${feed.note || ''} Las cuotas finas (ganador, escalera de puntos) se leen mejor de una captura: subí una en <b>Lector Pro</b> para un informe completo.</p>
        <button id="sigToLector" class="primary">Ir a Lector Pro</button>`;
      const b = $('sigToLector'); if (b) b.onclick = () => document.querySelector('[data-tab="lector"]') && document.querySelector('[data-tab="lector"]').click();
      return;
    }
    if (idx >= list.length) idx = 0;
    const s = list[idx], a = s.analysis || {};
    box.innerHTML = `
      <div style="border:1px solid var(--line);border-radius:12px;padding:12px;background:var(--panel2)">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <b style="font-size:1.05rem">${s.title}</b>
          <span class="muted">${idx + 1}/${list.length} · ${a.sport || ''}</span>
        </div>
        <div class="lp-tag enter" style="display:inline-block;margin:8px 0">APOSTAR · ${s.selection} @ ${s.odds}</div>
        <p style="margin:.3rem 0">${s.why}</p>
        <table class="lp-vals" style="width:100%;border-collapse:collapse"><tbody>
          <tr><td>EV</td><td><b>${fmtPct(s.ev)}</b></td><td>Confianza</td><td><b>${s.confidence} (${s.confScore}/100)</b></td></tr>
          <tr><td>Stake sugerido</td><td><b>${(s.stakePct * 100).toFixed(2)}%</b>${s.stakeAmount ? ' · ' + s.stakeAmount.toLocaleString('es-AR') + ' ARS' : ''}</td><td>Cuota</td><td><b>${s.odds}</b></td></tr>
        </tbody></table>
        ${a.prediction ? `<p class="muted" style="margin:.3rem 0">${a.prediction}</p>` : ''}
        <div class="actions" style="margin-top:8px">
          <button id="sigSkip">Saltar</button>
          <button id="sigTrack" class="success">Seguir en vivo</button>
          <button id="sigDetail">Ver informe</button>
        </div>
        <div id="sigDetailBox"></div>
      </div>`;
    $('sigSkip').onclick = () => { idx = (idx + 1) % list.length; renderCard(); };
    $('sigTrack').onclick = () => { track(s); idx = (idx + 1) % list.length; renderCard(); renderTracked(); };
    $('sigDetail').onclick = () => {
      const d = $('sigDetailBox');
      d.innerHTML = (a.report || []).map(sec => `<details><summary>${sec.title}</summary><ul class="lp-ul">${sec.bullets.map(b => `<li>${b}</li>`).join('')}</ul></details>`).join('');
    };
  }

  function track(s) {
    const a = s.analysis || {}, v = (a.values || []).find(x => x.selection === s.selection) || {};
    const list = read().filter(t => !(t.sport === $('sigSport').value && t.matchId === s.matchId));
    list.push({ sport: $('sigSport').value, matchId: s.matchId, title: s.title,
      entry: { key: v.key || null, selection: s.selection, odds: s.odds, pModel: v.pModel != null ? v.pModel : null, ev: s.ev }, addedAt: Date.now() });
    write(list);
  }

  async function analyzeFor(sport) {
    const r = await fetch(`/api/live-feed/${sport}?analyze=1&bankroll=${bankroll()}`).then(x => x.json()).catch(() => null);
    return (r && r.analyses) || [];
  }

  async function renderTracked() {
    const box = $('sigTracked'); if (!box) return;
    const list = read();
    if (!list.length) { box.innerHTML = 'No estás siguiendo ningún partido todavía. Marcá "Seguir en vivo" en una señal.'; return; }
    box.innerHTML = '<p class="muted">Actualizando…</p>';
    const bySport = {};
    for (const t of list) (bySport[t.sport] = bySport[t.sport] || []).push(t);
    const current = {};
    for (const sp of Object.keys(bySport)) current[sp] = await analyzeFor(sp);
    box.innerHTML = list.map((t, i) => {
      const cur = (current[t.sport] || []).find(a => a.matchId === t.matchId);
      let sig = { signal: 'cerrar', reason: 'Ese partido ya no está en el feed en vivo (terminó o no hay datos). Cerrá o revisá con una captura.' };
      if (cur && window.BLA) sig = window.BLA.exitSignal(t.entry, cur);
      const lab = SIGNAL_LABEL[sig.signal] || ['—', 'hold'];
      const prob = sig.pNow != null ? ` · modelo ahora ${(sig.pNow * 100).toFixed(0)}%` : '';
      return `<div style="border:1px solid var(--line);border-radius:10px;padding:10px;margin:6px 0;background:var(--panel2)">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <b>${t.title}</b><span class="lp-tag ${lab[1]}">${lab[0]}</span>
        </div>
        <div class="muted" style="font-size:.86rem;margin:.25rem 0">Entraste: ${t.entry.selection} @ ${t.entry.odds}${prob}</div>
        <div style="font-size:.9rem">${sig.reason}</div>
        <button data-rm="${i}" style="margin-top:6px;padding:4px 10px">Quitar</button>
      </div>`;
    }).join('');
    box.querySelectorAll('[data-rm]').forEach(b => b.onclick = () => { const a = read(); a.splice(+b.dataset.rm, 1); write(a); renderTracked(); });
  }

  async function search() {
    const sport = $('sigSport').value, st = $('sigStatus');
    st.textContent = 'Buscando partidos en vivo…';
    const minEv = Number($('sigMinEv').value) || 0.06, minConf = $('sigMinConf').value;
    try {
      const r = await fetch(`/api/live-feed/${sport}?analyze=1&bankroll=${bankroll()}&minEv=${minEv}&minConf=${minConf}`).then(x => x.json());
      feed = r || feed; idx = 0;
      st.textContent = `${r.count || 0} partidos · fuente ${r.source || 'ninguna'}${r.stale ? ' (en caché)' : ''} · ${(r.signals || []).length} señal(es)`;
      renderCard();
    } catch (e) { st.textContent = 'No se pudo consultar el feed; probá con una captura en Lector Pro.'; feed = { signals: [] }; renderCard(); }
  }

  function mount() {
    const panel = $('senalesBody') || $('senales'); if (!panel || panel.dataset.ready) return;
    panel.innerHTML = panelHTML(); panel.dataset.ready = '1';
    $('sigGo').onclick = search;
    $('sigRefresh').onclick = renderTracked;
    renderCard(); renderTracked();
  }

  // montar al abrir la pestaña y refrescar el seguimiento cada 30 s mientras esté visible
  document.addEventListener('click', e => {
    const b = e.target.closest && e.target.closest('[data-tab="senales"]');
    if (b) { setTimeout(mount, 0); if (!timer) timer = setInterval(() => { if ($('senales') && $('senales').classList.contains('active')) renderTracked(); }, 30000); }
  });
  if (document.readyState !== 'loading') { if ($('senales') && $('senales').classList.contains('active')) mount(); }
  // auto-mount on load since Señales is now the default home
  setTimeout(mount, 50);

  window.BLE_Signals = { mount, search, renderTracked };
})();
