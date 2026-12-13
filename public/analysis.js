/* Basket Live Elite — Motor de análisis profesional v1.0
 *
 * Toma un partido en el formato del lector (public/reader.js) y produce un análisis completo:
 * situación, análisis por equipo, proyección de total y resultado, valor esperado (EV) contra
 * cada cuota, Kelly, nivel de confianza, riesgos, escenarios, lectura psicológica del mercado
 * y una recomendación clara (qué, por qué y con qué % del bankroll).
 *
 * Se apoya en las primitivas de model.js (window.BLM / require('./model.js')): proyección de
 * ritmo, probabilidad de victoria en vivo, totales, momentum y escenarios. model.js no cambia:
 * su analyze() sigue alimentando la pestaña Análisis clásica.
 *
 * Principio de diseño: no inventar ventaja. Cuando la única información es el propio mercado
 * (sin reloj y sin cuotas pre-partido), el motor proyecta y explica, pero no recomienda entrar.
 *
 * Navegador: window.BLA · Node: module.exports.
 */
(function (root) {
  'use strict';
  const BLM = root.BLM || (typeof require === 'function' ? require('./model.js') : null);
  if (!BLM) throw new Error('analysis.js necesita model.js cargado antes');

  const VERSION = '1.1';
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  const pct = (x, d = 1) => (x > 0.995 && x < 1 ? '>99%' : x < 0.005 && x > 0 ? '<1%' : `${(x * 100).toFixed(d)}%`);
  const pp = x => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)} pp`;
  const sgn = x => (x > 0 ? '+' : '') + x;
  const lower = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

  /** Reglas por defecto, iguales a las del modelo clásico (README: ¼ Kelly, máx 2.5%). */
  const DEFAULTS = { kellyFraction: 0.25, maxStakePct: 0.025, minEv: 0.05, minEdge: 0.035, maxEdge: 0.15, minOdds: 1.25, maxOdds: 8, bankroll: 0 };

  /** Ritmos de referencia por competición (puntos totales por partido, minutos). */
  const LEAGUES = [
    { re: /ncaa|collegiate|college/, name: 'NCAA', G: 40, periods: 2, total: 140 },
    { re: /\bwnba\b/, name: 'WNBA', G: 40, periods: 4, total: 165 },
    { re: /\bnba\b/, name: 'NBA', G: 48, periods: 4, total: 228 },
    { re: /femenin|women|\(f\)/, name: 'Femenino FIBA', G: 40, periods: 4, total: 140 },
    { re: /.*/, name: 'FIBA', G: 40, periods: 4, total: 160 }
  ];
  /** Equipos con mucho público apostador (tendencia general: su precio suele venir más corto). */
  const POPULAR = /duke|kansas|kentucky|north carolina|unc\b|ucla|gonzaga|michigan|lakers|celtics|warriors|knicks|boca|river|real madrid|barcelona|flamengo/;

  // ------------------------------------------------------ utilidades de mercado
  /** Probabilidades sin margen por el método de Shin (corrige el sesgo favorito–batacazo). */
  function shin(odds) {
    const pi = odds.map(o => 1 / o), S = pi.reduce((a, b) => a + b, 0);
    if (odds.length < 2 || S <= 1) return { probs: pi.map(x => x / S), z: 0, overround: S - 1 };
    const probsFor = z => pi.map(p => (Math.sqrt(z * z + 4 * (1 - z) * p * p / S) - z) / (2 * (1 - z)));
    let lo = 0, hi = 0.4;
    for (let i = 0; i < 60; i++) { const mid = (lo + hi) / 2; const s = probsFor(mid).reduce((a, b) => a + b, 0); if (s > 1) lo = mid; else hi = mid; }
    const z = (lo + hi) / 2, probs = probsFor(z), t = probs.reduce((a, b) => a + b, 0);
    return { probs: probs.map(p => p / t), z, overround: S - 1 };
  }
  /** EV por unidad apostada con probabilidad de devolución (push). */
  const evOf = (pWin, pPush, odds) => pWin * (odds - 1) - (1 - pWin - (pPush || 0));
  /** Kelly fraccionado con tope. */
  function kelly(pWin, pPush, odds, frac, cap) {
    const b = odds - 1, q = 1 - pWin - (pPush || 0);
    const f = b > 0 ? (pWin * b - q) / b : 0;
    return clamp(f * frac, 0, cap);
  }
  const fair = p => (p > 0 ? 1 / p : Infinity);

  // ---------------------------------------------------------------- básquet
  function leagueOf(m) {
    const s = lower(`${m.league || ''} ${m.home && m.home.name} ${m.away && m.away.name}`);
    return LEAGUES.find(l => l.re.test(s));
  }

  /**
   * Minutos jugados. Prioridad: valor del usuario > reloj de la captura > estimación por
   * puntos y período (las tarjetas de lista no muestran el reloj).
   */
  function basketElapsed(m, lg, opts, paceTotal) {
    const periods = (m.format && m.format.periods) || lg.periods;
    const G = m.format && m.format.periods && m.format.periodLength ? m.format.periods * m.format.periodLength : lg.G;
    const L = G / periods;
    const pts = m.score ? m.score.home + m.score.away : 0;
    const per = m.clock && m.clock.period ? Math.min(m.clock.period, periods) : null;
    if (Number.isFinite(opts.elapsed)) return { G, L, periods, elapsed: clamp(opts.elapsed, 0, G), known: true, source: 'ingresado' };
    if (m.clock && Number.isFinite(m.clock.elapsed)) return { G, L, periods, elapsed: clamp(m.clock.elapsed, 0, G), known: true, source: 'tiempo jugado de la captura' };
    if (m.clock && m.clock.halftime) return { G, L, periods, elapsed: G / 2, known: true, source: 'descanso' };
    if (m.clock && Number.isFinite(m.clock.minute)) return { G, L, periods, elapsed: clamp(m.clock.minute, 0, G), known: true, source: 'reloj' };
    if (m.clock && m.clock.clock && per) {
      const [mm, ss] = m.clock.clock.split(':').map(Number);
      return { G, L, periods, elapsed: clamp((per - 1) * L + (L - Math.min(L, mm + ss / 60)), 0, G), known: true, source: 'reloj' };
    }
    // ventana del período ∩ ventana por ritmo (±20% sobre el ritmo de referencia)
    const pLo = per ? (per - 1) * L : 0, pHi = per ? per * L : G;
    const ppm = paceTotal / G;
    let lo = pLo, hi = pHi;
    if (pts > 0) { lo = clamp(pts / (ppm * 1.2), pLo, pHi); hi = clamp(pts / (ppm * 0.8), pLo, pHi); if (hi - lo < 1) { lo = Math.max(pLo, hi - 1); } }
    const est = pts === 0 ? pLo : clamp((lo + hi) / 2, pLo + 0.5, pHi - 0.5);
    return { G, L, periods, elapsed: est, known: false, range: [Math.round(lo), Math.round(hi)], source: per ? `estimado (${per}º período, por puntos)` : 'estimado por puntos' };
  }

  /** Probabilidad pre-partido del local que el mercado en vivo "tiene en la cabeza". */
  function impliedPre(diff, rem, G, pLive) {
    let lo = 0.001, hi = 0.999;
    for (let i = 0; i < 60; i++) { const mid = (lo + hi) / 2; if (BLM.winA({ rem, diff, G }, mid) < pLive) lo = mid; else hi = mid; }
    return (lo + hi) / 2;
  }
  /** Probabilidad pre-partido → diferencia de puntos equivalente (misma escala que model.js). */
  const preToSpread = (p, G) => 1.7 * Math.sqrt(G) * BLM.PhiInv(clamp(p, 0.001, 0.999));

  function analyzeBasketball(m, o) {
    const lg = leagueOf(m);
    const H = m.home.name, A = m.away.name;
    const live = !!m.score && m.status !== 'prematch';
    const sh = m.score ? m.score.home : 0, sa = m.score ? m.score.away : 0, pts = sh + sa, diff = sh - sa;
    const mlCands = m.markets.filter(k => (k.type === 'moneyline' || k.type === '1x2') && !k.special && k.selections.some(s => s.key === 'home') && k.selections.some(s => s.key === 'away'));
    const ml = mlCands.find(k => k.type === 'moneyline') || mlCands.find(k => !k.selections.some(s => s.key === 'draw')) || mlCands[0] || null;
    const reg1x2 = mlCands.find(k => k !== ml && k.selections.some(s => s.key === 'draw')) || null;
    const tot = m.markets.find(k => k.type === 'total' && !k.special && k.selections.some(s => s.key === 'over' || s.key === 'under'));
    const totLine = tot ? (tot.line != null ? tot.line : (tot.selections.find(s => s.line != null) || {}).line) : null;
    const paceTotal = o.paceTotal || lg.total;
    const t = basketElapsed(m, lg, o, paceTotal);
    const G = t.G, el = t.elapsed, rem = Math.max(G - el, 0);
    const proj = BLM.project({ pts, elapsed: el, G, pre: paceTotal });
    const mom = BLM.momentum({ elapsed: el, rem, diff, G }, proj);

    // ---- probabilidades de victoria
    const pScore = BLM.winA({ rem, diff, G }, null);
    let pre = null, preSource = null;
    if (o.pre && o.pre.home > 1 && o.pre.away > 1) { pre = shin([o.pre.home, o.pre.away]).probs[0]; preSource = 'cuotas pre-partido'; }
    let mk = null, pMk = null, implied = null;
    if (ml) {
      const h = ml.selections.find(s => s.key === 'home'), a = ml.selections.find(s => s.key === 'away');
      mk = { h, a, ...shin([h.odds, a.odds]) };
      pMk = mk.probs[0];
      if (live) implied = impliedPre(diff, rem, G, pMk);
    }
    let pModel, modelSource, independent = false;
    if (pre != null) { pModel = BLM.winA({ rem, diff, G }, pre); modelSource = `marcador + ${preSource}`; independent = true; }
    else if (pMk != null) { pModel = pMk; modelSource = 'marcador + fuerza que asume el mercado'; }
    else { pModel = pScore; modelSource = 'solo marcador'; }
    // con reloj estimado, mostrar el rango de la probabilidad
    let pRange = null;
    if (!t.known && t.range) {
      const strength = pre != null ? pre : implied;
      const at = e => BLM.winA({ rem: Math.max(G - e, 0), diff, G }, strength);
      pRange = [at(t.range[0] + 0.5), at(t.range[1] - 0.5)].sort((x, y) => x - y);
    }
    const preStrength = pre != null ? pre : implied;
    const spreadPre = preStrength != null ? preToSpread(preStrength, G) : 0;
    const projMargin = diff + (rem / G) * spreadPre;

    // ---- valor por selección
    const values = [];
    if (mk) {
      // probabilidad final: con info independiente se mezcla modelo y mercado (como model.js)
      const wModel = independent ? (t.known ? 0.55 : 0.35) : 0;
      const pH = wModel * pModel + (1 - wModel) * pMk;
      values.push(val('Ganador', `Gana ${H}`, mk.h, pH, 0, mk.probs[0]));
      values.push(val('Ganador', `Gana ${A}`, mk.a, 1 - pH, 0, mk.probs[1]));
    }
    // 1X2 reglamentario (básquet): el empate manda a prórroga; es un mercado de nicho, no guía la recomendación
    if (reg1x2) {
      const h = reg1x2.selections.find(s => s.key === 'home'), a = reg1x2.selections.find(s => s.key === 'away'), d = reg1x2.selections.find(s => s.key === 'draw');
      if (h && a && d) {
        const sh3 = shin([h.odds, a.odds, d.odds]);
        const otBase = 0.07, closeness = 1 - Math.min(1, Math.abs(diff) / Math.max(rem, 1) / 2);
        const pDraw = clamp(otBase * (0.5 + closeness) * (live ? clamp(rem / (G / 2), 0.3, 1.4) : 1), 0.01, 0.16);
        const base = pMk != null ? pMk : pModel;
        values.push({ ...val('1X2 reglamentario', `Gana ${H} en reglamentario`, h, base * (1 - pDraw), 0, sh3.probs[0]), special: true });
        values.push({ ...val('1X2 reglamentario', `Gana ${A} en reglamentario`, a, (1 - base) * (1 - pDraw), 0, sh3.probs[1]), special: true });
        values.push({ ...val('1X2 reglamentario', 'Empate reglamentario (a prórroga)', d, pDraw, 0, sh3.probs[2]), special: true });
      }
    }
    let pOverModel = null, totInfo = null;
    if (tot && totLine != null) {
      const ov = tot.selections.find(s => s.key === 'over'), un = tot.selections.find(s => s.key === 'under');
      const tp = BLM.totals(proj, totLine);
      const mkO = ov && un ? shin([ov.odds, un.odds]).probs[0] : ov ? 0.96 / ov.odds : 1 - 0.96 / un.odds;
      const wModel = t.known ? 0.6 : 0.25;
      pOverModel = tp.over;
      const pO = wModel * tp.over + (1 - wModel) * mkO, pU = wModel * tp.under + (1 - wModel) * (1 - mkO);
      if (ov) values.push(val('Total', `Más de ${totLine}`, ov, pO, tp.push, mkO));
      if (un) values.push(val('Total', `Menos de ${totLine}`, un, pU, tp.push, 1 - mkO));
      totInfo = { line: totLine, pOverModel: tp.over, pOverMarket: mkO };
    }
    // escalera de puntos por equipo ("Equipo N anotará X puntos — Sí/No")
    const ttMarkets = m.markets.filter(k => k.type === 'team_total' && !k.special);
    const teamProj = { home: (proj.proj + projMargin) / 2, away: (proj.proj - projMargin) / 2 };
    const sdTeam = Math.max(3, proj.sd / Math.SQRT2);
    const ladderInfo = [];
    for (const k of ttMarkets) {
      const side = k.team === 'away' ? 'away' : 'home';
      const who = side === 'home' ? H : A, mu = teamProj[side];
      const byLine = {};
      for (const sel of k.selections) { if (sel.line == null || sel.locked) continue; (byLine[sel.line] = byLine[sel.line] || {})[sel.key] = sel; }
      let bestLine = null, bestGap = Infinity;
      for (const lineStr of Object.keys(byLine)) {
        const line = +lineStr, pair = byLine[lineStr];
        const pOver = 1 - BLM.Phi((line - 0.5 - mu) / sdTeam); // "N o más" → P(final ≥ N)
        const near = Math.abs(line - mu) <= 1.8 * sdTeam;
        const mp = pair.over && pair.under ? shin([pair.over.odds, pair.under.odds]).probs : null;
        if (pair.over) values.push({ ...val(`Puntos ${who}`, `${who}: ${line} o más`, pair.over, pOver, 0, mp ? mp[0] : 0.96 / pair.over.odds), special: !near });
        if (pair.under) values.push({ ...val(`Puntos ${who}`, `${who}: menos de ${line}`, pair.under, 1 - pOver, 0, mp ? mp[1] : 0.96 / pair.under.odds), special: !near });
        const gap = Math.abs(line - mu); if (gap < bestGap) { bestGap = gap; bestLine = line; }
      }
      if (bestLine != null) ladderInfo.push(`${who}: puntos proyectados ${mu.toFixed(0)} ± ${sdTeam.toFixed(0)}. Línea más cercana de la escalera: ${bestLine} (P de llegar ${pct(1 - BLM.Phi((bestLine - 0.5 - mu) / sdTeam), 0)}).`);
    }

    // ---- confianza
    const conf = confidence([
      [t.known, 25, t.known ? `reloj ${t.source}` : 'sin reloj: tiempo estimado'],
      [independent, 20, independent ? 'hay cuotas pre-partido (información propia)' : 'sin cuotas pre-partido: el modelo depende del mercado'],
      [el >= 8, 15, el >= 8 ? `${el.toFixed(0)}' jugados: muestra suficiente` : `solo ${el.toFixed(0)}' jugados`],
      [!!(ml || tot), 15, ml || tot ? 'hay cuotas para medir valor' : 'sin cuotas'],
      [(m.confidence || 0) >= 0.85, 15, `lectura OCR ${pct(m.confidence || 0, 0)}`],
      [!(m.home.truncated || m.away.truncated), 10, m.home.truncated || m.away.truncated ? 'nombres cortados en la captura' : 'nombres completos']
    ]);

    // ---- secciones
    const situation = [
      live ? `Marcador ${H} ${sh}–${sa} ${A} (diferencia ${sgn(diff)}) · ${m.clock && m.clock.periodLabel ? m.clock.periodLabel + ' · ' : ''}${el.toFixed(1)}' jugados de ${G} (${t.source})` : `Previa · ${H} vs ${A}`,
      t.known ? `Restan ${rem.toFixed(1)}'` : `Restan ~${rem.toFixed(0)}' (la captura no muestra reloj; rango posible ${t.range[0]}'–${t.range[1]}' jugados)`,
      `Ritmo ${proj.obs.toFixed(2)} pts/min (referencia ${lg.name}: ${(paceTotal / G).toFixed(2)}) · clima ${mom.mood.replace('_', ' ')}`,
      ...mom.notes
    ];
    const teams = teamNotes();
    const projection = [
      `Total proyectado ${proj.proj.toFixed(1)} ± ${proj.sd.toFixed(1)} pts${totLine != null ? ` (línea ${totLine})` : ''}`,
      `Resultado proyectado: ${H} ${Math.round((proj.proj + projMargin) / 2)} – ${Math.round((proj.proj - projMargin) / 2)} ${A} (margen ${sgn(Math.round(projMargin))})`,
      `P(gana ${H}) ${pct(pModel)} · P(gana ${A}) ${pct(1 - pModel)} [${modelSource}]` + (pRange ? ` · rango por reloj ${pct(pRange[0], 0)}–${pct(pRange[1], 0)}` : ''),
      `Solo con el marcador (sin calidad de equipos): ${H} ${pct(pScore)}`
    ];
    if (totInfo) projection.push(`Más de ${totLine}: modelo ${pct(totInfo.pOverModel)} · mercado ${pct(totInfo.pOverMarket)}`);
    const scen = scenariosBasket();
    const risks = riskList();
    // chequeos de cordura: si el modelo y el mercado discrepan demasiado, casi siempre falta un dato
    const sanity = [];
    if (totInfo && Math.abs(proj.proj - totLine) > 2.5 * proj.sd + 6) sanity.push(`La línea ${totLine} no cuadra con la proyección ${proj.proj.toFixed(0)}: revisá el reloj cargado (o hay prórroga/garbage time).`);
    if (independent && pMk != null && Math.abs(pModel - pMk) > 0.3) sanity.push(`Modelo (${pct(pModel, 0)}) y mercado (${pct(pMk, 0)}) discrepan demasiado: el mercado puede saber algo (lesión, expulsión, reloj distinto).`);
    risks.push(...sanity);
    const psych = psychology();
    const quarter = [];
    if (m.periodScores && m.periodScores.length) {
      m.periodScores.forEach((p2, i) => { const d2 = p2[0] - p2[1]; quarter.push(`${i + 1}º período: ${H} ${p2[0]}–${p2[1]} ${A} (${d2 === 0 ? 'igualado' : `${d2 > 0 ? H : A} +${Math.abs(d2)}`})`); });
      const wins = { h: 0, a: 0 }; m.periodScores.forEach(p2 => { if (p2[0] > p2[1]) wins.h++; else if (p2[1] > p2[0]) wins.a++; });
      quarter.push(`Períodos ganados: ${H} ${wins.h} · ${A} ${wins.a}. El último lo ganó ${(() => { const l = m.periodScores[m.periodScores.length - 1]; return l[0] === l[1] ? 'nadie' : l[0] > l[1] ? H : A; })()} (inercia actual).`);
    }
    const intangibles = intangiblesList();
    const oddsCompare = oddsCompareList();
    if (ladderInfo.length) projection.push(...ladderInfo);
    const fav = pModel >= 0.5 ? H : A;
    const prediction = `Pronóstico: gana ${fav} (${pct(Math.max(pModel, 1 - pModel), 0)}) · total ~${proj.proj.toFixed(0)} pts${totLine != null ? ` (${proj.proj > totLine ? 'por encima' : 'por debajo'} de ${totLine})` : ''}`;
    return finish({ sport: 'basketball', m, o, values, conf, independent, clockKnown: t.known, sane: !sanity.length, situation, teams, projection, scen, risks, psych, prediction, quarter, intangibles, oddsCompare,
      extra: { elapsed: el, elapsedKnown: t.known, elapsedRange: t.range || null, G, pHome: pModel, pScoreOnly: pScore, projTotal: proj.proj, projMargin, impliedPreSpread: implied != null ? spreadPre : null, league: lg.name } });

    function val(market, name, sel, p, push, pMarket) {
      return { market, selection: name, key: sel.key, odds: sel.odds, trend: sel.trend || null, pModel: p, pPush: push, pMarket, fairOdds: fair(p), ev: evOf(p, push, sel.odds), edge: p - pMarket };
    }
    function teamNotes() {
      const out = { home: [], away: [] };
      const add = (side, name, mine, other, ppmRef) => {
        const arr = out[side];
        if (live) {
          arr.push(`${mine} pts · ${(mine / Math.max(el, 0.5)).toFixed(2)} pts/min (${pct(mine / Math.max(pts, 1), 0)} de los puntos)`);
          if (el >= 6 && mine / Math.max(el, .5) > ppmRef * 1.12) arr.push('Ataque por encima de su ritmo esperado: fortaleza del día.');
          if (el >= 6 && other / Math.max(el, .5) > ppmRef * 1.12) arr.push('Le están anotando por encima de lo normal: debilidad defensiva hoy.');
        }
        if (mk) arr.push(`Mercado en vivo: ${pct(side === 'home' ? mk.probs[0] : mk.probs[1])} de ganar (cuota ${side === 'home' ? mk.h.odds : mk.a.odds})`);
        const c = o.ctx && o.ctx[side];
        if (c) {
          if (c.record) arr.push(`Récord ${c.record}${c.homeAway ? ` (${side === 'home' ? 'local' : 'visitante'} ${c.homeAway})` : ''}${c.streak ? ` · racha ${c.streak}` : ''}`);
          if (c.last10) arr.push(`Últimos 10: ${c.last10}`);
          if (Number.isFinite(c.pointsForAvg) && Number.isFinite(c.pointsAgainstAvg)) arr.push(`Promedios temporada: anota ${c.pointsForAvg.toFixed(1)} · recibe ${c.pointsAgainstAvg.toFixed(1)}`);
          if (c.injuries && c.injuries.length) arr.push(`Bajas: ${c.injuries.slice(0, 4).join(', ')}`);
          if (c.form) arr.push(`Forma reciente: ${c.form}`);
        }
        if (POPULAR.test(lower(name))) arr.push('Equipo de mucho público: su cuota suele venir algo más corta de lo justo.');
      };
      const ref = paceTotal / G / 2;
      add('home', H, sh, sa, ref); add('away', A, sa, sh, ref);
      if (implied != null && Math.abs(spreadPre) >= 1 && (t.known || Math.abs(spreadPre) <= 25)) {
        const fav = spreadPre > 0 ? H : A;
        out[spreadPre > 0 ? 'home' : 'away'].push(`El mercado lo considera ~${Math.abs(spreadPre).toFixed(0)} pts mejor en un partido completo (calidad previa${t.known ? '' : '; aprox., depende del reloj'}).`);
        if (live && Math.sign(diff) !== Math.sign(spreadPre) && diff !== 0) out[spreadPre > 0 ? 'home' : 'away'].push(`${fav} va abajo pero el mercado confía en su calidad para darlo vuelta.`);
      }
      return out;
    }
    function scenariosBasket() {
      const out = [];
      const strength = preStrength;
      for (const s of BLM.scenarios(proj, pts, totLine)) out.push(`${s.name}: total ~${s.proj.toFixed(0)}${s.pOver != null ? ` · Más de ${totLine} ${pct(s.pOver, 0)}` : ''}`);
      if (live && rem > 2) {
        const w = Math.min(3, rem / 2), run = Math.max(4, Math.round(w * 2.4));
        const at = d => BLM.winA({ rem: Math.max(rem - w, 0.5), diff: d, G }, strength);
        out.push(`Parcial ${run}-0 de ${H} en los próximos ${w.toFixed(w < 3 ? 1 : 0)}': P(gana ${H}) pasa a ${pct(at(diff + run), 0)}`);
        out.push(`Parcial ${run}-0 de ${A}: P(gana ${H}) baja a ${pct(at(diff - run), 0)}`);
      }
      return out;
    }
    function riskList() {
      const r = [];
      if (!t.known) r.push('Sin reloj en la captura: el tiempo es estimado y puede errar varios minutos. Cargá el reloj para un análisis firme.');
      if (el < 8 && live) r.push('Muy temprano: el marcador todavía dice poco.');
      if (mom.closeLate) r.push('Cierre parejo: varianza muy alta en el ganador (faltas, tiros libres, triples).');
      if (mom.blowout) r.push('Partido definido: riesgo de "garbage time" (suplentes) que cambia el ritmo de anotación.');
      if (mk && Math.min(mk.h.odds, mk.a.odds) < 1.12) r.push('Cuota del favorito muy corta: arriesgás mucho para ganar poco.');
      if (mk && Math.max(mk.h.odds, mk.a.odds) > 6) r.push('El batacazo paga mucho pero gana poco: no confundir cuota alta con valor.');
      if (m.home.truncated || m.away.truncated) r.push('Nombres cortados: confirmá que es el partido correcto antes de cualquier decisión.');
      if ((m.confidence || 1) < 0.8) r.push('Lectura de la imagen con confianza baja: revisá cuotas y marcador.');
      return r;
    }
    function intangiblesList() {
      const out = [];
      const ch = o.ctx && o.ctx.home, ca = o.ctx && o.ctx.away;
      if (ch && ca && Number.isFinite(ch.restDays) && Number.isFinite(ca.restDays) && ch.restDays !== ca.restDays) {
        out.push(`Descanso: ${H} ${ch.restDays}d vs ${A} ${ca.restDays}d. Piernas más frescas para ${ch.restDays > ca.restDays ? H : A}.`);
      }
      if ((ch && ch.restDays === 0) || (ca && ca.restDays === 0)) out.push(`${ch && ch.restDays === 0 ? H : A} juega en back-to-back: suele caer el ritmo y la defensa en el cierre.`);
      out.push(`Localía: ${H} juega en casa (ventaja típica ~2-3 pts, ya incluida en el modelo).`);
      if ((ch && ch.injuries && ch.injuries.length) || (ca && ca.injuries && ca.injuries.length)) out.push('Hay bajas reportadas: pesan más en cierres ajustados y en el total.');
      out.push(`Clima del partido: ${mom.mood.replace('_', ' ')}${mom.closeLate ? ' · definición pareja, muy emocional' : ''}${mom.blowout ? ' · diferencia amplia, posible relajación' : ''}.`);
      if (POPULAR.test(lower(H)) || POPULAR.test(lower(A))) out.push('Partido mediático: más presión y público, y precio recreativo cargado hacia el favorito.');
      if (!o.ctx) out.push('Sin contexto de temporada cargado (récords, bajas, descanso): se analiza con marcador y mercado. Con datos en vivo conectados se enriquece.');
      return out;
    }
    function oddsCompareList() {
      const out = [];
      out.push(`Sin mirar cuotas (solo modelo): gana ${pModel >= 0.5 ? H : A} ${pct(Math.max(pModel, 1 - pModel))}, total proyectado ~${proj.proj.toFixed(0)} pts.`);
      if (mk) out.push(`Con las cuotas (mercado en vivo, sin margen): ${H} ${pct(mk.probs[0])} · ${A} ${pct(mk.probs[1])}.`);
      else out.push('Con las cuotas: no hay mercado de ganador legible en la captura.');
      if (totInfo) out.push(`Total: el modelo ve ${pct(totInfo.pOverModel)} de Más de ${totInfo.line}; el mercado, ${pct(totInfo.pOverMarket)}.`);
      if (mk && independent) out.push(`Desacuerdo modelo–mercado en el ganador: ${pp(pModel - mk.probs[0])} (${Math.abs(pModel - mk.probs[0]) > 0.06 ? 'aprovechable' : 'mínimo'}).`);
      else if (mk) out.push('Sin cuotas pre-partido, el modelo se apoya en el mismo mercado: no es una opinión independiente.');
      return out;
    }
    function psychology() {
      const p = [];
      if (mk) p.push(`Margen de la casa en el ganador ${pct(mk.overround)} (Shin z=${mk.z.toFixed(3)}).`);
      if (implied != null && live) {
        const fav = spreadPre > 0 ? H : A, sc = Math.abs(diff);
        if (!t.known && rem < 8) p.push('Con el reloj estimado y pocos minutos restantes, no se puede separar cuánto pesa la calidad y cuánto el reloj en el precio.');
        else if (Math.abs(spreadPre) >= 15 && Math.sign(diff) !== Math.sign(spreadPre) && sc >= 4) p.push(`El mercado no se asusta con el marcador: sigue confiando en ${fav} (calidad previa de ~${Math.abs(spreadPre).toFixed(0)} pts) aunque va abajo.`);
        else if (Math.abs(spreadPre) >= 25 && t.known) p.push(`El precio implica una diferencia de calidad enorme (~${Math.abs(spreadPre).toFixed(0)} pts): verificá que no haya una lesión o noticia que explique el precio.`);
        else if (Math.abs(pScore - pMk) > 0.15) p.push(`Marcador y mercado no coinciden (${pct(pScore, 0)} vs ${pct(pMk, 0)}): el mercado pondera la calidad previa más que el resultado parcial.`);
        else p.push('Mercado alineado con el marcador: sin señales de sobrerreacción.');
        if (pre != null) {
          const moved = implied - pre;
          if (Math.abs(moved) > 0.08) p.push(`Frente a la previa, el mercado en vivo corrió la fuerza de ${moved > 0 ? H : A} ${pp(Math.abs(moved))}: ${Math.abs(moved) > 0.15 ? 'posible sobrerreacción al parcial' : 'ajuste moderado'}.`);
        }
      }
      for (const s of [mk && mk.h, mk && mk.a].filter(Boolean)) if (s.trend) p.push(`Cuota de ${s.key === 'home' ? H : A} ${s.trend === 'up' ? 'subiendo ▲ (el mercado le confía menos)' : 'bajando ▼ (entra dinero a su favor)'}.`);
      if (POPULAR.test(lower(H)) || POPULAR.test(lower(A))) p.push('Hay un equipo "de público": el dinero recreativo suele acortar su precio.');
      return p;
    }
  }

  // ----------------------------------------------------------------- fútbol
  const fact = n => { let f = 1; for (let i = 2; i <= n; i++) f *= i; return f; };
  const pois = (k, l) => Math.exp(-l) * Math.pow(l, k) / fact(k);
  /** Matriz de goles restantes con ajuste Dixon–Coles en marcadores bajos (rho ≈ −0.08). */
  function scoreMatrix(lh, la, rho, N) {
    N = N || 10; rho = rho == null ? -0.08 : rho;
    const M = [];
    let s = 0;
    for (let i = 0; i <= N; i++) { M.push([]); for (let j = 0; j <= N; j++) {
      let tau = 1;
      if (i === 0 && j === 0) tau = 1 - lh * la * rho; else if (i === 0 && j === 1) tau = 1 + lh * rho; else if (i === 1 && j === 0) tau = 1 + la * rho; else if (i === 1 && j === 1) tau = 1 - rho;
      const v = Math.max(0, pois(i, lh) * pois(j, la) * tau); M[i].push(v); s += v;
    } }
    return M.map(r => r.map(v => v / s));
  }
  function soccerProbs(lh, la, cur) {
    cur = cur || { h: 0, a: 0 };
    const M = scoreMatrix(lh, la);
    let H = 0, D = 0, A = 0, btts = 0; const goals = {}; const scores = [];
    M.forEach((r, i) => r.forEach((p, j) => {
      const fh = cur.h + i, fa = cur.a + j;
      if (fh > fa) H += p; else if (fh === fa) D += p; else A += p;
      if (fh > 0 && fa > 0) btts += p;
      goals[fh + fa] = (goals[fh + fa] || 0) + p; scores.push({ s: `${fh}-${fa}`, p });
    }));
    scores.sort((x, y) => y.p - x.p);
    const over = line => { let w = 0, push = 0; for (const [g, p] of Object.entries(goals)) { if (+g > line) w += p; else if (+g === line) push += p; } return { win: w, push }; };
    const under = line => { let w = 0, push = 0; for (const [g, p] of Object.entries(goals)) { if (+g < line) w += p; else if (+g === line) push += p; } return { win: w, push }; };
    return { H, D, A, btts, over, under, top: scores.slice(0, 5), xg: lh + la };
  }
  /** Ajusta goles esperados (λ local, λ visitante) a las probabilidades 1X2 sin margen. */
  function fitLambdas(pH, pD, pA, totalHint) {
    let best = null;
    for (let mu = 0.8; mu <= 4.6; mu += 0.02) for (let sh = 0.12; sh <= 0.88; sh += 0.005) {
      const lh = mu * sh, la = mu * (1 - sh), r = soccerProbs(lh, la);
      let err = (r.H - pH) ** 2 + (r.A - pA) ** 2 + 0.5 * (r.D - pD) ** 2;
      if (totalHint) err += 0.5 * (r.over(totalHint.line).win - totalHint.pOver) ** 2;
      if (!best || err < best.err) best = { lh, la, err };
    }
    return best;
  }

  function analyzeSoccer(m, o) {
    const H = m.home.name, A = m.away.name;
    const live = !!m.score && m.status === 'live';
    const minute = live ? (Number.isFinite(o.minute) ? o.minute : m.clock && Number.isFinite(m.clock.minute) ? m.clock.minute : m.clock && m.clock.halftime ? 45 : null) : 0;
    const x12 = m.markets.find(k => k.type === '1x2' && !k.special && ['home', 'draw', 'away'].every(key => k.selections.some(s => s.key === key)));
    const values = [], risks = [], psych = [];
    if (!x12) {
      return finish({ sport: 'soccer', m, o, values: genericValues(m), conf: confidence([[false, 100, 'sin mercado 1X2 para calibrar el modelo']]), independent: false, clockKnown: !live || minute != null,
        situation: [`${H} vs ${A}`], teams: { home: [], away: [] }, projection: ['Sin 1X2 no se pueden estimar los goles esperados.'], scen: [], risks: ['Sin 1X2 legible: solo se muestra el margen de cada mercado.'], psych: [], extra: {} });
    }
    const sel = key => x12.selections.find(s => s.key === key);
    const sh1 = shin([sel('home').odds, sel('draw').odds, sel('away').odds]);
    const [pH, pD, pA] = sh1.probs;
    const stdTot = m.markets.find(k => k.type === 'total' && !k.special && k.selections.some(s => s.key === 'over') && k.selections.some(s => s.key === 'under'));
    let totalHint = null;
    if (stdTot) { const ov = stdTot.selections.find(s => s.key === 'over'), un = stdTot.selections.find(s => s.key === 'under' && s.line === ov.line); if (un && ov.line != null) totalHint = { line: ov.line, pOver: shin([ov.odds, un.odds]).probs[0] }; }
    // los λ ajustados al 1X2 son de partido completo (previa); en vivo se escalan al tiempo que falta
    const fit = fitLambdas(pH, pD, pA, totalHint);
    const fracLeft = live && minute != null ? clamp((90 - minute) / 90, 0, 1) : 1;
    const cur = live ? { h: m.score.home, a: m.score.away } : { h: 0, a: 0 };
    const P = live ? soccerProbs(fit.lh * fracLeft, fit.la * fracLeft, cur) : soccerProbs(fit.lh, fit.la);
    if (live && minute == null) risks.push('Partido en vivo sin minuto legible: las probabilidades asumen la previa. Cargá el minuto.');

    // valor por selección (cada precio contra el consenso del resto de los mercados)
    const probOf = (mk, s) => {
      const k = s.key;
      if (mk.type === '1x2' || mk.type === 'moneyline') return { win: k === 'home' ? P.H : k === 'draw' ? P.D : k === 'away' ? P.A : null, push: 0 };
      if (mk.type === 'double_chance') return { win: k === '1X' ? P.H + P.D : k === '12' ? P.H + P.A : k === 'X2' ? P.D + P.A : null, push: 0 };
      if (mk.type === 'total' && s.line != null) { const r = k === 'over' ? P.over(s.line) : k === 'under' ? P.under(s.line) : null; return r ? { win: r.win, push: r.push } : { win: null }; }
      if (mk.type === 'btts') return { win: k === 'yes' ? P.btts : k === 'no' ? 1 - P.btts : null, push: 0 };
      return { win: null };
    };
    for (const mk of m.markets) {
      // probabilidad "del mercado" de cada precio, sin margen:
      //   1X2/ganador → Shin · doble oportunidad → 1/cuota ÷ (Σ(1/cuota)/2) · resto → 1/cuota con margen típico 5%
      const mkShin = (mk.type === '1x2' || mk.type === 'moneyline' || mk.type === 'btts') && mk.selections.length >= 2 ? shin(mk.selections.map(s => s.odds)) : null;
      mk.selections.forEach((s, i) => {
        const pr = probOf(mk, s);
        if (pr.win == null) return;
        const pMarket = mkShin ? mkShin.probs[i] : mk.type === 'double_chance' ? 1 / s.odds / dcOverround(mk) : 1 / s.odds / 1.05;
        const push = pr.push || 0;
        values.push({ market: mk.name, selection: selName(mk, s), key: s.key, odds: s.odds, trend: s.trend || null, pModel: pr.win, pPush: push,
          pMarket, fairOdds: (1 - push) / Math.max(pr.win, 1e-9), ev: evOf(pr.win, push, s.odds), edge: pr.win - pMarket, special: !!mk.special });
      });
    }
    function dcOverround(mk) { return mk.selections.reduce((a, s) => a + 1 / s.odds, 0) / 2; }
    function selName(mk, s) {
      const k = s.key;
      if (k === 'home') return `Gana ${H}`; if (k === 'away') return `Gana ${A}`; if (k === 'draw') return 'Empate';
      if (k === '1X') return `${H} o empate`; if (k === 'X2') return `${A} o empate`; if (k === '12') return 'No hay empate';
      if (k === 'over') return `Más de ${s.line} goles${mk.special ? ` (${mk.name})` : ''}`; if (k === 'under') return `Menos de ${s.line} goles${mk.special ? ` (${mk.name})` : ''}`;
      if (k === 'yes') return 'Ambos anotan: sí'; if (k === 'no') return 'Ambos anotan: no';
      return s.label;
    }

    const conf = confidence([
      [true, 20, 'mercado 1X2 completo para calibrar'],
      [!live || minute != null, 20, live ? (minute != null ? `minuto ${minute}` : 'sin minuto') : 'previa: sin incertidumbre de reloj'],
      [!!o.pre || !!o.xg, 25, o.pre || o.xg ? 'información propia aportada' : 'sin información propia: el modelo se calibra con el mismo mercado'],
      [values.filter(v => !v.special).length >= 5, 15, `${values.filter(v => !v.special).length} precios estándar para cruzar`],
      [(m.confidence || 0) >= 0.85, 20, `lectura OCR ${pct(m.confidence || 0, 0)}`]
    ]);

    const situation = [
      live ? `${H} ${cur.h}–${cur.a} ${A} · ${minute != null ? `minuto ${minute}` : 'minuto desconocido'}` : `Previa · ${m.startTime ? m.startTime.replace('T', ' ') : 'fecha no leída'} · ${m.league || ''}`.trim(),
      `Favorito: ${pH > pA ? H : A} (${pct(Math.max(pH, pA), 0)}) · empate ${pct(pD, 0)} · ${pH > pA ? A : H} ${pct(Math.min(pH, pA), 0)} [sin margen, Shin]`
    ];
    const teams = {
      home: [`Goles esperados ${fit.lh.toFixed(2)} · P(anota) ${pct(1 - Math.exp(-fit.lh * fracLeft), 0)} · P(valla invicta) ${pct(Math.exp(-fit.la * fracLeft), 0)}`, pH < pA ? 'Llega como no favorito pese a ser local: el mercado ve más plantel en el rival.' : 'Favorito con la localía a favor.'],
      away: [`Goles esperados ${fit.la.toFixed(2)} · P(anota) ${pct(1 - Math.exp(-fit.la * fracLeft), 0)} · P(valla invicta) ${pct(Math.exp(-fit.lh * fracLeft), 0)}`, pA > pH ? 'Favorito aun de visitante: fortaleza de plantel por encima de la localía rival.' : 'Visitante no favorito.']
    };
    if (POPULAR.test(lower(H))) teams.home.push('Equipo de mucho público: su precio suele venir algo corto.');
    if (POPULAR.test(lower(A))) teams.away.push('Equipo de mucho público: su precio suele venir algo corto.');
    const projection = [
      `Goles esperados totales ${P.xg.toFixed(2)} (${H} ${fit.lh.toFixed(2)} · ${A} ${fit.la.toFixed(2)})${live ? ' para lo que resta' : ''}`,
      `Resultados más probables: ${P.top.map(s => `${s.s} (${pct(s.p, 0)})`).join(' · ')}`,
      `Más de 2.5 goles ${pct(P.over(2.5).win)} · ambos anotan ${pct(P.btts)}`,
      `1X2 del modelo: ${pct(P.H)} / ${pct(P.D)} / ${pct(P.A)}`
    ];
    const scen = [];
    if (!live || (minute != null && minute < 70)) {
      const m0 = live ? minute : 0, m1 = Math.min(m0 + 20, 85), f1 = (90 - m1) / 90;
      const after = (dh, da) => soccerProbs(fit.lh * f1, fit.la * f1, { h: cur.h + dh, a: cur.a + da });
      const sH = after(1, 0), sA = after(0, 1), s0 = after(0, 0);
      scen.push(`Gol de ${H} antes del ${m1}': ${H} ${pct(sH.H, 0)} · empate ${pct(sH.D, 0)} · ${A} ${pct(sH.A, 0)}`);
      scen.push(`Gol de ${A} antes del ${m1}': ${H} ${pct(sA.H, 0)} · empate ${pct(sA.D, 0)} · ${A} ${pct(sA.A, 0)}`);
      scen.push(`Sin goles hasta el ${m1}': empate sube a ${pct(s0.D, 0)} · Más de 2.5 baja a ${pct(s0.over(2.5).win, 0)}`);
    }
    // psicología del mercado
    psych.push(`Margen 1X2 ${pct(sh1.overround)}${m.markets.filter(k => k.type === 'double_chance').map(k => ` · doble oportunidad ${pct(dcOverround(k) - 1)}`).join('')}: ${m.markets.some(k => k.type === 'double_chance' && dcOverround(k) - 1 > sh1.overround + 0.01) ? 'la doble oportunidad está más cargada de margen que el 1X2' : 'márgenes parejos'}.`);
    if (Math.max(sel('home').odds, sel('away').odds) >= 4) psych.push(`Sesgo favorito–batacazo: el precio alto (${Math.max(sel('home').odds, sel('away').odds)}) suele llevar más margen escondido; Shin z=${sh1.z.toFixed(3)}.`);
    if (P.D > pD + 0.02) psych.push('El empate está pagando más de lo que sugieren los goles esperados: el público rara vez apuesta al empate.');
    m.markets.filter(k => k.special).forEach(k => psych.push(`"${k.name}" es un producto especial de la casa: sus precios no son comparables con un total estándar (revisá sus reglas).`));
    const goalsMk = m.markets.filter(k => k.special && k.type === 'total');
    if (goalsMk.length) risks.push(`Los EV de "${goalsMk[0].name}" salen extremos: eso indica reglas distintas a un total común, no una ganga. Se excluye de la recomendación.`);
    if (!live) risks.push('Previa: alineaciones, lesiones y clima pueden mover las cuotas antes del inicio.');
    if (pD > 0.28) risks.push(`Empate muy probable (${pct(pD, 0)}): cualquier apuesta a ganador tiene un tercio de chances de perder por empate.`);
    if ((m.confidence || 1) < 0.8) risks.push('Lectura de la imagen con confianza baja: revisá las cuotas.');
    const res1 = [[P.H, `gana ${H}`], [P.D, 'empate'], [P.A, `gana ${A}`]].sort((a, b) => b[0] - a[0])[0];
    const prediction = `Pronóstico: ${res1[1]} (${pct(res1[0], 0)}) · marcador más probable ${P.top[0].s} · ${P.over(2.5).win > 0.5 ? 'más' : 'menos'} de 2.5 goles (${pct(Math.max(P.over(2.5).win, 1 - P.over(2.5).win), 0)})`;
    return finish({ sport: 'soccer', m, o, values, conf, independent: !!(o.pre || o.xg), clockKnown: !live || minute != null, situation, teams, projection, scen, risks, psych, prediction,
      extra: { lambdaHome: fit.lh, lambdaAway: fit.la, p1x2Model: [P.H, P.D, P.A], p1x2Market: [pH, pD, pA] } });
  }

  function genericValues(m) {
    const out = [];
    for (const mk of m.markets) {
      if (mk.selections.length < 2) continue;
      const sh = shin(mk.selections.map(s => s.odds));
      mk.selections.forEach((s, i) => out.push({ market: mk.name, selection: s.label, key: s.key, odds: s.odds, pModel: sh.probs[i], pPush: 0, pMarket: sh.probs[i], fairOdds: fair(sh.probs[i]), ev: evOf(sh.probs[i], 0, s.odds), edge: 0, special: !!mk.special }));
    }
    return out;
  }

  // ------------------------------------------------------ confianza y cierre
  function confidence(items) {
    let score = 0, max = 0; const reasons = [];
    for (const [ok, w, why] of items) { max += w; if (ok) score += w; reasons.push(`${ok ? '✓' : '✗'} ${why}`); }
    const s = Math.round(score / max * 100);
    return { score: s, level: s >= 75 ? 'alta' : s >= 50 ? 'media' : 'baja', reasons };
  }

  /** Arma la recomendación y el reporte final (mismo formato de secciones que model.js). */
  function finish(x) {
    const o = x.o, m = x.m;
    const H = m.home.name, A = m.away.name;
    // bloqueo de cada selección según las reglas de entrada
    for (const v of x.values) {
      const b = [];
      if (v.special) b.push('mercado especial');
      if (v.odds < o.minOdds) b.push(`cuota < ${o.minOdds}`);
      if (v.odds > o.maxOdds) b.push(`cuota > ${o.maxOdds}`);
      if (v.ev < o.minEv) b.push(`EV < ${pct(o.minEv, 0)}`);
      if (v.edge < o.minEdge) b.push(`ventaja < ${(o.minEdge * 100).toFixed(1)} pp`);
      // una ventaja enorme contra el mercado casi siempre es un dato mal leído (reloj, score), no un regalo
      if (v.edge > o.maxEdge) b.push(`ventaja > ${(o.maxEdge * 100).toFixed(0)} pp (revisá los datos)`);
      v.blocked = b.length ? b.join(' · ') : null;
      v.kellyPct = kelly(v.pModel, v.pPush, v.odds, o.kellyFraction, o.maxStakePct);
      // cuota mínima para que la apuesta tenga EV ≥ minEv con esta probabilidad
      // p·(o−1) − (1−p−push) ≥ minEv  ⇔  o ≥ (minEv + 1 − push) / p
      v.minOddsForValue = (o.minEv + 1 - v.pPush) / Math.max(v.pModel, 1e-9);
    }
    const std = x.values.filter(v => !v.special);
    const ranked = [...std].sort((a, b) => b.ev - a.ev);
    const best = ranked.find(v => !v.blocked) || null;
    const top = ranked[0] || null;
    let action, text, stakePct = 0, pick = null;
    const canEnter = x.independent || (x.sport === 'basketball' && x.clockKnown && best && best.market === 'Total');
    if (best && canEnter && x.conf.level !== 'baja' && x.sane !== false) {
      action = 'APOSTAR'; pick = best; stakePct = best.kellyPct;
      text = `${best.selection} @ ${best.odds} · EV ${pct(best.ev)} · ventaja ${pp(best.edge)} · stake ${pct(stakePct, 2)} del bankroll (¼ Kelly, tope ${pct(o.maxStakePct, 1)}).`;
    } else if (best) {
      action = 'ESPERAR'; pick = best;
      const why0 = x.sane === false ? 'el modelo y el mercado discrepan demasiado (ver riesgos)' : !canEnter ? 'el modelo no tiene información propia (solo el mercado)' : `la confianza es ${x.conf.level}`;
      text = `${best.selection} @ ${best.odds} muestra EV ${pct(best.ev)}, pero ${why0}. Stake 0: confirmá ${x.clockKnown ? 'los datos' : 'el reloj'} antes de entrar.`;
    } else if (top) {
      action = 'NO APOSTAR'; pick = top;
      text = top.ev >= o.minEv
        ? `${top.selection} @ ${top.odds} da EV ${pct(top.ev)} en el papel, pero no pasa las reglas de entrada (${top.blocked}). No se entra.`
        : `Ninguna cuota tiene valor: la mejor es ${top.selection} @ ${top.odds} (EV ${pct(top.ev)}). Entrá solo si la cuota sube a ${top.minOddsForValue.toFixed(2)} o más.`;
    } else {
      action = 'SIN DATOS'; text = 'No hay cuotas legibles: solo se muestra la proyección.';
    }
    const bank = Number(o.bankroll) || 0;
    const stakeAmount = bank > 0 ? Math.round(bank * stakePct) : null;
    const why = [];
    if (pick) why.push(`P(modelo) ${pct(pick.pModel)} vs P(mercado) ${pct(pick.pMarket)} · cuota justa ${isFinite(pick.fairOdds) ? pick.fairOdds.toFixed(2) : '—'}`);
    if (action !== 'APOSTAR') why.push('Preservar bankroll es una decisión válida: sin ventaja medible no se entra.');
    const valueBullets = x.values.length ? x.values.map(v => `${v.selection} @ ${v.odds}${v.trend ? (v.trend === 'up' ? ' ▲' : ' ▼') : ''}: P ${pct(v.pModel)} (mercado ${pct(v.pMarket)}) · justa ${isFinite(v.fairOdds) ? v.fairOdds.toFixed(2) : '—'} · EV ${pct(v.ev)}${v.blocked ? ` · no: ${v.blocked}` : ' · OK'}`) : ['Sin cuotas legibles.'];
    const kellyBullets = pick ? [
      `${pick.selection}: Kelly ¼ = ${pct(pick.kellyPct, 2)} del bankroll${stakeAmount != null && action === 'APOSTAR' ? ` (${stakeAmount.toLocaleString('es-AR')} ARS)` : ''}`,
      action === 'APOSTAR' ? `Tope por regla: ${pct(o.maxStakePct, 1)} del bankroll` : 'Stake recomendado hoy: 0 (no se cumplen las reglas de entrada).'
    ] : ['Sin selección.'];
    const sections = [];
    sections.push({ title: 'Situación actual', bullets: x.situation });
    if (x.quarter && x.quarter.length) sections.push({ title: 'Marcha por período', bullets: x.quarter });
    sections.push({ title: `Contexto y análisis · ${H}`, bullets: x.teams.home.length ? x.teams.home : ['Sin datos.'] });
    sections.push({ title: `Contexto y análisis · ${A}`, bullets: x.teams.away.length ? x.teams.away : ['Sin datos.'] });
    if (x.intangibles && x.intangibles.length) sections.push({ title: 'Intangibles y emociones', bullets: x.intangibles });
    sections.push({ title: 'Proyección de total y resultado', bullets: x.projection });
    if (x.oddsCompare && x.oddsCompare.length) sections.push({ title: 'Lectura con y sin cuotas', bullets: x.oddsCompare });
    sections.push({ title: 'Valor vs cuotas (EV)', bullets: valueBullets });
    sections.push({ title: 'Kelly y stake', bullets: kellyBullets });
    sections.push({ title: `Confianza: ${x.conf.level} (${x.conf.score}/100)`, bullets: x.conf.reasons });
    sections.push({ title: 'Riesgos principales', bullets: x.risks.length ? x.risks : ['Sin riesgos especiales detectados.'] });
    sections.push({ title: 'Escenarios posibles', bullets: x.scen.length ? x.scen : ['Sin escenarios (faltan datos).'] });
    sections.push({ title: 'Psicología del mercado', bullets: x.psych.length ? x.psych : ['Sin señales.'] });
    sections.push({ title: `Recomendación: ${action}`, bullets: [...(x.prediction ? [x.prediction] : []), text, ...why] });
    const report = sections.map((sec, i) => ({ title: `${i + 1}. ${sec.title}`, bullets: sec.bullets }));
    return {
      version: VERSION, matchId: m.id, sport: x.sport, title: `${H} vs ${A}`,
      prediction: x.prediction || null,
      recommendation: { action, text, selection: pick ? pick.selection : null, odds: pick ? pick.odds : null, ev: pick ? pick.ev : null, stakePct, stakeAmount, minOddsForValue: pick ? pick.minOddsForValue : null },
      confidence: x.conf, values: x.values, risks: x.risks, scenarios: x.scen, psychology: x.psych, teams: x.teams, projection: x.projection, situation: x.situation,
      model: x.extra, report
    };
  }

  /**
   * Analiza un partido del lector. opts: { bankroll, kellyFraction, maxStakePct, elapsed (min),
   * minute (fútbol), pre: { home, away } cuotas pre-partido, ctx: { home: { form }, away: { form } } }.
   */
  function analyzeMatch(match, opts) {
    const o = { ...DEFAULTS, ...(opts || {}) };
    const sport = match.sport === 'unknown' && match.score && match.score.home + match.score.away > 20 ? 'basketball' : match.sport;
    if (sport === 'basketball') return analyzeBasketball(match, o);
    if (sport === 'soccer') return analyzeSoccer(match, o);
    return finish({ sport: sport || 'unknown', m: match, o, values: genericValues(match), conf: confidence([[false, 100, 'deporte no soportado por el modelo: solo márgenes']]), independent: false, clockKnown: false,
      situation: [`${match.home.name} vs ${match.away.name}`], teams: { home: [], away: [] }, projection: ['Deporte sin modelo propio todavía.'], scen: [], risks: ['Sin modelo para este deporte: no hay recomendación de entrada.'], psych: [], extra: {} });
  }

  /** Analiza todos los partidos de una lectura. perMatch: { [matchId]: opts } para ajustes por partido. */
  function analyzeReading(reading, opts, perMatch) {
    return (reading && reading.matches || []).map(m => analyzeMatch(m, { ...(opts || {}), ...((perMatch || {})[m.id] || {}) }));
  }

  /**
   * Filtro estricto estilo "señales" (una tarjeta por partido que vale la pena). Un partido
   * entra solo si su mejor jugada es APOSTAR (ya pasó EV, ventaja, cuota, confianza y cordura)
   * y además supera umbrales propios de la vista. Devuelve las señales ordenadas por EV, cada
   * una con una línea que explica por qué. opts: { signalMinEv, signalMinStake, signalMinConf }.
   */
  const CONF_RANK = { baja: 0, media: 1, alta: 2 };
  function screen(analyses, opts) {
    const o = opts || {};
    const minEv = o.signalMinEv != null ? o.signalMinEv : 0.06;
    const minStake = o.signalMinStake != null ? o.signalMinStake : 0.005;
    const minConf = o.signalMinConf || 'media';
    const out = [];
    for (const a of (analyses || [])) {
      const r = a && a.recommendation;
      if (!r || r.action !== 'APOSTAR') continue;
      if (!(r.ev >= minEv)) continue;
      if (!(r.stakePct >= minStake)) continue;
      if (CONF_RANK[a.confidence.level] < CONF_RANK[minConf]) continue;
      out.push({
        matchId: a.matchId, title: a.title, sport: a.sport,
        selection: r.selection, odds: r.odds, ev: r.ev, stakePct: r.stakePct, stakeAmount: r.stakeAmount,
        confidence: a.confidence.level, confScore: a.confidence.score,
        why: `Valor ${pct(r.ev)} en ${r.selection} @ ${r.odds} · ventaja real sobre el mercado · confianza ${a.confidence.level} · stake sugerido ${pct(r.stakePct, 2)} del bankroll.`,
        analysis: a
      });
    }
    return out.sort((x, y) => y.ev - x.ev);
  }

  /**
   * Señal de salida para un partido ya "seguido". entry: foto al entrar
   * { key, selection, odds, pModel, ev }. current: re-análisis de ahora (analyzeMatch).
   * Devuelve { signal: 'mantener'|'tomar_ganancia'|'cortar'|'cerrar', reason, pNow, evNow }.
   * Siempre es recomendación, nunca una apuesta automática.
   */
  function exitSignal(entry, current) {
    if (!entry || !current) return { signal: 'mantener', reason: 'Sin datos para comparar.' };
    const v = (current.values || []).find(x => (entry.key && x.key === entry.key && x.selection === entry.selection) || x.selection === entry.selection) ||
              (current.values || []).find(x => entry.key && x.key === entry.key);
    if (!v) return { signal: 'cerrar', reason: 'Esa selección ya no aparece en el mercado: cerrá o revisá manualmente.', pNow: null, evNow: null };
    const pNow = v.pModel, evAtEntry = evOf(pNow, v.pPush, entry.odds), evNow = v.ev;
    const dP = pNow - (entry.pModel != null ? entry.pModel : pNow);
    const shortened = entry.odds && v.odds && (entry.odds - v.odds) / entry.odds > 0.12; // el mercado te alcanzó
    if (current.recommendation && current.model && current.model.elapsed != null && current.model.G && current.model.elapsed >= current.model.G - 0.5)
      return { signal: 'cerrar', reason: 'El partido terminó (o casi): cerrá la posición.', pNow, evNow };
    if (current.model && current.sane === false) return { signal: 'cortar', reason: 'Los datos del partido se volvieron dudosos (modelo y mercado muy separados): cortá y revisá.', pNow, evNow };
    if (pNow >= 0.88) return { signal: 'tomar_ganancia', reason: `Probabilidad muy alta (${pct(pNow)}): asegurá la ganancia si podés (cash out) en vez de arriesgar el cierre.`, pNow, evNow };
    if (shortened && dP >= -0.03) return { signal: 'tomar_ganancia', reason: `El mercado te alcanzó: la cuota bajó de ${entry.odds} a ${v.odds}. El valor ya se realizó.`, pNow, evNow };
    if (evAtEntry <= 0 && dP < -0.05) return { signal: 'cortar', reason: `El valor se dio vuelta: el modelo bajó a ${pct(pNow)} y a tu cuota ${entry.odds} ya no hay EV. Cortá la pérdida.`, pNow, evNow };
    if (dP <= -0.1) return { signal: 'cortar', reason: `Tu probabilidad cayó ${pp(dP)} desde que entraste: el partido se te puso en contra.`, pNow, evNow };
    return { signal: 'mantener', reason: `Sigue con valor: modelo ${pct(pNow)} a tu cuota ${entry.odds} (EV ${pct(evAtEntry)}). Mantené y seguí el próximo cambio.`, pNow, evNow };
  }

  const api = { VERSION, DEFAULTS, shin, evOf, kelly, fitLambdas, soccerProbs, impliedPre, analyzeMatch, analyzeReading, screen, exitSignal };
  root.BLA = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
