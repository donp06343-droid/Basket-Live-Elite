/*
 * Basket-Live-Elite · Lector Pro (UI)
 * ----------------------------------------------------------------------------
 * Pestaña "Lector Pro": subís una captura de una app de apuestas y:
 *   1. se lee y estructura (servicio OCR opcional del servidor o Tesseract.js en el navegador),
 *   2. se muestran los datos detectados (editables: reloj y cuotas pre-partido),
 *   3. se analiza cada partido con BLA (analysis.js),
 *   4. se muestra la recomendación (APOSTAR / ESPERAR / NO APOSTAR) con stake.
 *
 * No toca el OCR clásico (pestaña "OCR", Tesseract + CLAHE en app.js), que sigue igual.
 * Para pasar un partido al flujo clásico se usa "Usar en Partido", que llena el formulario
 * existente y aprieta "Actualizar".
 *
 * Solo analiza y recomienda: no se conecta a ninguna casa de apuestas.
 */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pct = (x, d = 1) => (x == null || !Number.isFinite(x) ? '—' : (x * 100).toFixed(d) + '%');
  const ars = n => (n == null ? '—' : '$' + Math.round(n).toLocaleString('es-AR'));
  if (!$('lpInput') || !window.BLR || !window.BLA) return;

  const state = { file: null, dataUrl: null, reading: null, analyses: [], perMatch: {}, source: '' };

  function setStatus(msg, cls) { const el = $('lpStatus'); el.textContent = msg; el.className = 'status' + (cls ? ' ' + cls : ''); }
  function setProgress(p) { $('lpProgress').style.width = Math.round(Math.max(0, Math.min(1, p)) * 100) + '%'; }

  // --------------------------------------------------------------------------
  // Imagen
  // --------------------------------------------------------------------------
  $('lpInput').onchange = e => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    state.file = f;
    const rd = new FileReader();
    rd.onload = () => {
      state.dataUrl = rd.result;
      $('lpPreview').src = rd.result; $('lpPreview').classList.remove('hidden');
      $('lpRead').disabled = false;
      setStatus('Imagen lista. Tocá "Leer y analizar".');
    };
    rd.readAsDataURL(f);
  };

  function loadImage(src) {
    return new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = src; });
  }
  function canvasFrom(img, scale) {
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * scale); c.height = Math.round(img.naturalHeight * scale);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, c.width, c.height);
    return c;
  }

  // --------------------------------------------------------------------------
  // OCR en el navegador: dos pasadas de Tesseract.js (original + preprocesada x2)
  // --------------------------------------------------------------------------
  function wordsOf(data, scale) {
    const out = [];
    for (const b of data.blocks || []) for (const p of b.paragraphs || []) for (const l of p.lines || []) for (const w of l.words || [])
      out.push({ text: w.text, conf: w.confidence, bbox: { x0: w.bbox.x0 / scale, y0: w.bbox.y0 / scale, x1: w.bbox.x1 / scale, y1: w.bbox.y1 / scale } });
    return out;
  }
  async function browserRead(img) {
    if (!window.Tesseract) throw new Error('Tesseract.js no cargó (¿sin internet?)');
    let pass = 0;
    const worker = await Tesseract.createWorker('spa+eng', 1, {
      logger: m => { if (m.status === 'recognizing text') setProgress(0.15 + 0.4 * pass + 0.4 * (m.progress || 0)); }
    });
    try {
      const W = img.naturalWidth, H = img.naturalHeight;
      setStatus('Leyendo la captura (1/2)…');
      const c1 = canvasFrom(img, 1);
      const r1 = await worker.recognize(c1, {}, { blocks: true });
      const a = BLR.parseTokens(wordsOf(r1.data, 1), { width: W, height: H, engine: 'tesseract.js' });
      pass = 1;
      setStatus('Leyendo la captura (2/2, contraste mejorado)…');
      const c2 = canvasFrom(img, 2);
      const ctx = c2.getContext('2d', { willReadFrequently: true });
      const id = ctx.getImageData(0, 0, c2.width, c2.height);
      BLR.preprocessRgba(id.data, c2.width, c2.height, { tile: 64 });
      ctx.putImageData(id, 0, 0);
      await worker.setParameters({ tessedit_pageseg_mode: '11', preserve_interword_spaces: '1' });
      const r2 = await worker.recognize(c2, {}, { blocks: true });
      const b = BLR.parseTokens(wordsOf(r2.data, 2), { width: W, height: H, engine: 'tesseract.js-pre' });
      const merged = BLR.mergeResults(a, b);
      merged.engine = 'tesseract.js x2';
      return merged;
    } finally {
      await worker.terminate();
    }
  }

  async function serverRead() {
    try {
      const r = await fetch('/api/read-image', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image: state.dataUrl, engine: $('lpEngine').value === 'vlm' ? 'vlm' : 'auto' })
      });
      if (!r.ok) return null;
      const d = await r.json();
      return d && d.ok ? d : null;
    } catch (_) { return null; }
  }

  $('lpRead').onclick = async () => {
    if (!state.dataUrl) return;
    $('lpRead').disabled = true; setProgress(0.05); state.perMatch = {};
    try {
      const mode = $('lpEngine').value;
      let reading = null, srv = null;
      if (mode !== 'browser') {
        setStatus('Probando el lector del servidor…');
        srv = await serverRead();
        if (srv) reading = srv.reading;
      }
      // El servicio con Tesseract como 2ª lectura ya es completo; si no, sumamos la lectura del navegador.
      const complete = reading && /\+tesseract/.test(reading.engine || '') && !(reading.warnings || []).length;
      if (!complete) {
        const img = await loadImage(state.dataUrl);
        const local = await browserRead(img);
        reading = reading ? BLR.mergeResults(local, reading) : local;
        if (srv) reading.engine = local.engine + ' + ' + srv.reading.engine;
      }
      state.reading = reading;
      state.source = reading.engine;
      setProgress(1);
      const n = reading.matches.length;
      setStatus(n ? `Leí ${n} partido${n > 1 ? 's' : ''} (${reading.engine}). Revisá los datos y mirá el análisis.` : 'No encontré partidos en la captura.', n ? 'success' : 'warn');
      analyzeAll();
    } catch (e) {
      setStatus('Error leyendo la imagen: ' + (e && e.message || e), 'danger');
    } finally {
      $('lpRead').disabled = false;
    }
  };

  // --------------------------------------------------------------------------
  // Análisis + render
  // --------------------------------------------------------------------------
  function globalOpts() {
    return { bankroll: Number($('bankroll') && $('bankroll').value) || 0, kellyFraction: Number($('kellyFrac') && $('kellyFrac').value) || 0.25 };
  }
  function analyzeAll() {
    if (!state.reading) return;
    state.analyses = BLA.analyzeReading(state.reading, globalOpts(), state.perMatch);
    render();
  }

  const ACTION_CLASS = { 'APOSTAR': 'enter', 'ESPERAR': 'hold', 'NO APOSTAR': 'no', 'SIN DATOS': 'hold' };

  function matchHeader(m) {
    const sc = m.score ? `${m.score.home} : ${m.score.away}` : 'vs';
    const parts = [];
    if (m.status === 'live') parts.push('🔴 en vivo'); else if (m.status === 'prematch') parts.push('pre-partido'); else if (m.status) parts.push(m.status);
    if (m.clock && m.clock.periodLabel) parts.push(m.clock.periodLabel);
    if (m.clock && m.clock.clock) parts.push(m.clock.clock);
    if (m.clock && m.clock.minute != null) parts.push(m.clock.minute + "'");
    if (m.format && m.format.label) parts.push(m.format.label);
    if (m.startTime) parts.push(new Date(m.startTime).toLocaleString('es-AR', { dateStyle: 'short', timeStyle: 'short' }));
    return `<div class="lp-head"><b>${esc(m.home.name)}${m.home.truncated ? '…' : ''}</b><span class="lp-score">${esc(sc)}</span><b>${esc(m.away.name)}${m.away.truncated ? '…' : ''}</b></div>
      <p class="small" style="text-align:center;margin:2px 0 6px">${esc([m.league, ...parts].filter(Boolean).join(' · '))}</p>`;
  }
  function marketsTable(m) {
    if (!m.markets.length) return '<p class="small muted">Sin mercados legibles.</p>';
    return '<table class="lp-mk">' + m.markets.map(k =>
      `<tr><td>${esc(k.name)}${k.special ? ' <span class="small warn">(especial)</span>' : ''}</td><td>${k.selections.map(s =>
        `<span class="lp-sel">${esc(s.label)} <b>${s.odds}</b>${s.trend === 'up' ? ' ▲' : s.trend === 'down' ? ' ▼' : ''}</span>`).join(' ')}</td></tr>`).join('') + '</table>';
  }
  function inputsFor(m, a) {
    const pm = state.perMatch[m.id] || {};
    const isB = a.sport === 'basketball', isS = a.sport === 'soccer';
    const est = a.model && a.model.elapsed != null && !a.model.elapsedKnown ? `estimado ${a.model.elapsed.toFixed(0)}'` : '';
    let h = '<div class="grid lp-inp">';
    if (isB) h += `<label>Min jugados${est ? ` (${esc(est)})` : ''}<input type="number" min="0" max="70" step="0.5" data-k="elapsed" value="${pm.elapsed != null ? pm.elapsed : ''}" placeholder="${a.model && a.model.elapsed != null ? a.model.elapsed.toFixed(1) : ''}"></label>`;
    if (isS && m.status === 'live') h += `<label>Minuto<input type="number" min="0" max="130" data-k="minute" value="${pm.minute != null ? pm.minute : ''}"></label>`;
    if (isB || isS) {
      h += `<label>Cuota pre ${esc(m.home.name.split(' ')[0])}<input type="number" min="1.01" step="0.01" data-k="preHome" value="${pm.pre ? pm.pre.home : ''}"></label>`;
      h += `<label>Cuota pre ${esc(m.away.name.split(' ')[0])}<input type="number" min="1.01" step="0.01" data-k="preAway" value="${pm.pre ? pm.pre.away : ''}"></label>`;
    }
    return h + '</div>';
  }
  function reportHtml(a) {
    const vals = a.values.length ? '<table class="lp-vals"><tr><th>Selección</th><th>Cuota</th><th>P modelo</th><th>Justa</th><th>EV</th><th>Stake</th></tr>' + a.values.map(v =>
      `<tr${v.special ? ' class="muted"' : ''}><td>${esc(v.selection)}</td><td>${v.odds}</td><td>${pct(v.pModel)}</td><td>${v.fairOdds ? v.fairOdds.toFixed(2) : '—'}</td><td class="${v.ev >= 0.05 ? 'success' : v.ev < 0 ? 'danger' : ''}">${pct(v.ev)}</td><td>${v.blocked ? '<span class="small">' + esc(v.blocked) + '</span>' : pct(v.kellyPct, 2)}</td></tr>`).join('') + '</table>' : '';
    return vals + a.report.map(s => `<h3>${esc(s.title)}</h3><ul class="lp-ul">${s.bullets.map(b => `<li>${esc(b)}</li>`).join('')}</ul>`).join('');
  }

  function render() {
    const R = state.reading, box = $('lpResults');
    if (!R) { box.innerHTML = ''; return; }
    const summary = state.analyses.map((a, i) => `<tr><td><a href="#lp-${esc(R.matches[i].id)}" class="link">${esc(a.title)}</a></td><td><span class="lp-tag ${ACTION_CLASS[a.recommendation.action] || ''}">${esc(a.recommendation.action)}</span></td><td>${esc(a.confidence.level)}</td></tr>`).join('');
    let html = `<div class="card"><h2>📋 Resumen (${R.matches.length} partido${R.matches.length === 1 ? '' : 's'})</h2>
      <table>${summary}</table>
      ${(R.warnings || []).map(w => `<p class="note warn">${esc(w)}</p>`).join('')}
      <p class="small">Lectura: ${esc(R.engine)} · formato ${esc(R.layout)}${R.league ? ' · ' + esc(R.league) : ''}. Bankroll ${ars(globalOpts().bankroll)} (se cambia en la pestaña Kelly).</p></div>`;
    R.matches.forEach((m, i) => {
      const a = state.analyses[i], rec = a.recommendation;
      html += `<div class="card" id="lp-${esc(m.id)}">
        ${matchHeader(m)}
        ${marketsTable(m)}
        ${(m.warnings || []).map(w => `<p class="small warn">⚠ ${esc(w)}</p>`).join('')}
        <div class="rec ${ACTION_CLASS[rec.action] || 'hold'}">${esc(rec.action)}${rec.action === 'APOSTAR' && rec.stakeAmount ? ' · ' + ars(rec.stakeAmount) : ''}</div>
        <p style="margin:4px 0"><b>${esc(a.prediction)}</b></p>
        <p class="note">${esc(rec.text)}</p>
        <div class="metrics">
          <div class="metric"><small>Confianza</small><b>${esc(a.confidence.level)} (${a.confidence.score})</b></div>
          <div class="metric"><small>Selección</small><b>${esc(rec.selection || '—')}</b></div>
          <div class="metric"><small>EV</small><b>${pct(rec.ev)}</b></div>
          <div class="metric"><small>Stake</small><b>${pct(rec.stakePct, 2)}</b></div>
        </div>
        ${inputsFor(m, a)}
        <div class="actions"><button data-act="recalc" data-id="${esc(m.id)}" class="primary">Recalcular con estos datos</button>${a.sport === 'basketball' ? `<button data-act="legacy" data-id="${esc(m.id)}">Usar en Partido</button>` : ''}</div>
        <details><summary>Análisis completo</summary>${reportHtml(a)}</details>
      </div>`;
    });
    html += `<div class="card"><details><summary>JSON de la lectura</summary><textarea rows="12" readonly>${esc(JSON.stringify(R, null, 2))}</textarea></details></div>`;
    box.innerHTML = html;
  }

  $('lpResults').addEventListener('click', e => {
    const btn = e.target.closest('button[data-act]');
    if (!btn || !state.reading) return;
    const id = btn.dataset.id, m = state.reading.matches.find(x => x.id === id);
    if (!m) return;
    if (btn.dataset.act === 'recalc') {
      const card = $('lp-' + id), o = {};
      const val = k => { const el = card.querySelector(`[data-k="${k}"]`); const v = el && el.value.trim() !== '' ? Number(el.value) : null; return Number.isFinite(v) ? v : null; };
      if (val('elapsed') != null) o.elapsed = val('elapsed');
      if (val('minute') != null) o.minute = val('minute');
      if (val('preHome') > 1 && val('preAway') > 1) o.pre = { home: val('preHome'), away: val('preAway') };
      state.perMatch[id] = o;
      analyzeAll();
      const el = $('lp-' + id); if (el && el.scrollIntoView) el.scrollIntoView({ block: 'start' });
    } else if (btn.dataset.act === 'legacy') {
      const L = BLR.toLegacyInputs(m);
      const set = (k, v) => { const el = $(k); if (el && v != null && v !== '') el.value = v; };
      for (const k of ['teamA', 'teamB', 'ptsA', 'ptsB', 'periodLength', 'period', 'clock', 'lineTotal', 'oddsOver', 'oddsUnder', 'oddsA', 'oddsB']) set(k, L[k]);
      const pm = state.perMatch[id];
      if (pm && pm.pre) { set('preA', pm.pre.home); set('preB', pm.pre.away); }
      if ($('league') && L.periodLength && ![10, 12].includes(L.periodLength)) $('league').value = 'CUSTOM';
      // Sin reloj en la captura: período y reloj del formulario clásico (4 períodos) salen de los
      // minutos jugados que cargaste, o del estimado del análisis.
      const a = state.analyses[state.reading.matches.indexOf(m)];
      const el = pm && pm.elapsed != null ? pm.elapsed : (a && a.model && a.model.elapsed != null ? a.model.elapsed : null);
      const plen = Number(L.periodLength) || Number($('periodLength') && $('periodLength').value) || 10;
      if (!L.clock && el != null) {
        const per = Math.min(4, Math.floor(el / plen) + 1);
        const rem = Math.max(0, per * plen - el);
        set('period', String(per));
        set('clock', `${Math.floor(rem)}:${String(Math.round((rem % 1) * 60)).padStart(2, '0')}`);
        setStatus(pm && pm.elapsed != null ? 'Pasé el partido a la pestaña Partido con los minutos que cargaste.' : 'Pasé el partido a la pestaña Partido. La captura no traía reloj: usé el tiempo estimado, revisalo.', pm && pm.elapsed != null ? 'success' : 'warn');
      }
      $('calc') && $('calc').click();
      document.querySelector('[data-tab="game"]') && document.querySelector('[data-tab="game"]').click();
    }
  });

  // Si cambia el bankroll o la fracción de Kelly, se recalcula el stake.
  ['bankroll', 'kellyFrac'].forEach(k => { const el = $(k); if (el) el.addEventListener('change', analyzeAll); });

  // Exponer para depuración / pruebas manuales en consola.
  window.BLE_LectorPro = { state, analyzeAll, browserRead };
})();
