/* Basket Live Elite v2.10 — predicciones con calibración por fase + incertidumbre
   Navegador: window.BLM · Node: module.exports */
(function (root) {
  const Phi = x => {
    const t = 1 / (1 + .2316419 * Math.abs(x)), d = .3989423 * Math.exp(-x * x / 2);
    const p = d * t * (.3193815 + t * (-.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
    return x > 0 ? 1 - p : p;
  };
  const PhiInv = p => {
    p = Math.min(Math.max(p, 1e-6), 1 - 1e-6);
    const q = p < .5 ? p : 1 - p, t = Math.sqrt(-2 * Math.log(q));
    const x = t - (2.515517 + .802853 * t + .010328 * t * t) / (1 + 1.432788 * t + .189269 * t * t + .001308 * t * t * t);
    return p < .5 ? -x : x;
  };
  const SG = 2.25, SGM = 1.65;
  const evOf = (p, pp, o) => p * (o - 1) - (1 - p - pp);
  const noVig = (a, b) => { const i = 1 / a, j = 1 / b; return i / (i + j); };
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

  function project(s) {
    const G = s.G, rem = Math.max(G - s.elapsed, 0), obs = s.pts / Math.max(s.elapsed, .5);
    const prior = s.pre ? s.pre / G : s.line ? Math.max(s.line - s.pts, 0) / Math.max(rem, .5) : obs;
    const phase = s.elapsed / Math.max(G, 1);
    const w = Math.min(0.92, s.elapsed / (s.elapsed + G * (0.22 + 0.15 * (1 - phase))));
    const rate = w * obs + (1 - w) * prior;
    const remPts = rem * rate;
    const sdBase = Math.sqrt(SG * SG * rem + Math.pow(0.045 * remPts, 2));
    const lateBoost = phase > 0.75 ? 1.15 : phase > 0.55 ? 1.05 : 1;
    return { G, rem, obs, prior, w, rate, proj: s.pts + remPts, sd: Math.max(sdBase * lateBoost, 1.2) };
  }
  function totals(m, line) {
    const int = Number.isInteger(line), a = int ? line + .5 : line, b = int ? line - .5 : line;
    const over = 1 - Phi((a - m.proj) / m.sd), under = Phi((b - m.proj) / m.sd);
    return { over, under, push: Math.max(0, 1 - over - under) };
  }
  function winA(d, pre) {
    if (d.rem <= 0) return d.diff > 0 ? 1 : d.diff < 0 ? 0 : .5;
    const sd = Math.max(SGM * Math.sqrt(d.rem) * (d.rem < 6 ? 1.25 : 1), 1);
    const mu0 = pre == null ? 0 : SGM * Math.sqrt(d.G) * PhiInv(pre);
    return Phi((d.diff + d.rem / d.G * mu0) / sd);
  }
  const hist = [];
  function record(el, pts) {
    if (hist.length && el < hist[hist.length - 1].el - .5) hist.length = 0;
    if (!hist.length || el > hist[hist.length - 1].el + .05) hist.push({ el, pts });
    if (hist.length > 500) hist.shift();
    return trend();
  }
  function trend() {
    const n = hist.length; if (n < 2) return { ok: false };
    const cur = hist[n - 1]; let ref = null;
    for (let i = n - 2; i >= 0; i--) if (cur.el - hist[i].el >= 3) { ref = hist[i]; break; }
    if (!ref || cur.el < 6) return { ok: false };
    const dm = cur.el - ref.el, recent = (cur.pts - ref.pts) / dm, before = ref.pts / Math.max(ref.el, 1);
    const z = (recent - before) / (SG / Math.sqrt(dm)), chg = (recent / Math.max(before, .01) - 1) * 100;
    const alert = Math.abs(z) >= 1.4 && Math.abs(chg) >= 10, dir = z > 0 ? 'acelera' : 'frena';
    return { ok: true, recent, before, z, chg, alert, dir, key: alert ? dir + Math.floor(cur.el / 4) : null,
      msg: `el ritmo ${dir}: ${recent.toFixed(2)} pts/min en los últimos ${dm.toFixed(0)}' vs ${before.toFixed(2)} antes (${chg > 0 ? '+' : ''}${chg.toFixed(0)}%, z=${z.toFixed(1)})` };
  }
  function momentum(d, m) {
    const el = d.elapsed, rem = d.rem, diff = d.diff, G = d.G, phase = el / Math.max(G, 1);
    const leadSolid = Math.abs(diff) >= 10 && phase >= 0.5;
    const leadFragile = Math.abs(diff) >= 5 && Math.abs(diff) < 10 && phase < 0.55;
    const blowout = Math.abs(diff) >= 16;
    const closeLate = Math.abs(diff) <= 6 && phase >= 0.7;
    const comebackPath = Math.abs(diff) >= 7 && phase >= 0.55 && m.rate > 3.0;
    const clockPressure = rem <= 5 ? clamp(1.3 - rem / 8, 0.5, 1.3) : 0.45;
    const fatigueRisk = m.obs >= 3.7 && phase >= 0.5 ? 0.65 : m.obs >= 3.3 && phase >= 0.65 ? 0.4 : 0.12;
    let mood = 'neutral';
    if (blowout) mood = diff > 0 ? 'dominio_A' : 'dominio_B';
    else if (closeLate) mood = 'cierre_cerrado';
    else if (leadSolid) mood = diff > 0 ? 'control_A' : 'control_B';
    else if (leadFragile) mood = 'ventaja_frágil';
    else if (comebackPath) mood = 'posible_remontada';
    const notes = [];
    if (mood === 'dominio_A' || mood === 'dominio_B') notes.push('Partido definido: totales pueden seguir con valor.');
    if (mood === 'cierre_cerrado') notes.push('Cierre apretado → alta varianza. Preferir totales o stake chico en ML.');
    if (mood === 'ventaja_frágil') notes.push('Ventaja no consolidada.');
    if (mood === 'posible_remontada') notes.push('Ritmo + desventaja = camino de remontada.');
    if (fatigueRisk >= 0.4) notes.push('Ritmo alto: riesgo de caída de eficiencia en cierre.');
    if (clockPressure >= 0.8) notes.push('Alta presión de reloj.');
    return { mood, clockPressure, fatigueRisk, leadSolid, leadFragile, blowout, closeLate, notes };
  }
  function scenarios(m, pts, line) {
    return [{ name: 'Freno (−12%)', rate: m.rate * 0.88 }, { name: 'Base', rate: m.rate }, { name: 'Acelera (+12%)', rate: m.rate * 1.12 }].map(r => {
      const proj = pts + m.rem * r.rate;
      const sd = Math.max(Math.sqrt(SG * SG * m.rem + Math.pow(0.04 * m.rem * r.rate, 2)), 1.2);
      let pOver = null, pUnder = null;
      if (line) { const t = totals({ proj, sd }, line); pOver = t.over; pUnder = t.under; }
      return { name: r.name, rate: r.rate, proj, sd, pOver, pUnder };
    });
  }
  function teamProfiles(d, ctx) {
    const ptsA = Number(d.ptsA) || 0, ptsB = Number(d.ptsB) || 0, el = Math.max(d.elapsed, 0.5);
    const profiles = {
      A: { live: { pts: ptsA, ppm: ptsA / el, share: ptsA / Math.max(ptsA + ptsB, 1) }, form: null, note: null },
      B: { live: { pts: ptsB, ppm: ptsB / el, share: ptsB / Math.max(ptsA + ptsB, 1) }, form: null, note: null }
    };
    if (ctx && ctx.teamA) { profiles.A.form = ctx.teamA.form || null; profiles.A.ppg = ctx.teamA.ppg; profiles.A.papg = ctx.teamA.papg; profiles.A.note = ctx.teamA.note; }
    if (ctx && ctx.teamB) { profiles.B.form = ctx.teamB.form || null; profiles.B.ppg = ctx.teamB.ppg; profiles.B.papg = ctx.teamB.papg; profiles.B.note = ctx.teamB.note; }
    const notes = [];
    if (profiles.A.ppg && el >= 6) { const expA = profiles.A.ppg * (el / 40); notes.push(`A lleva ${ptsA} vs ~${expA.toFixed(0)} esperados`); }
    if (profiles.B.ppg && el >= 6) { const expB = profiles.B.ppg * (el / 40); notes.push(`B lleva ${ptsB} vs ~${expB.toFixed(0)} esperados`); }
    return { profiles, notes };
  }
  function buildMoneyline(x) {
    const bullets = [];
    const { ptsA, ptsB, diff, el, rem, G, pWinAPure, mom, m, oA, oB, teamA, teamB, ctx } = x;
    const nameA = teamA || 'A', nameB = teamB || 'B';
    bullets.push(`Live: ${nameA} ${ptsA}–${ptsB} ${nameB} · P(modelo A) ${(pWinAPure * 100).toFixed(1)}%`);
    let pLive = pWinAPure;
    if (mom.mood === 'dominio_A') pLive = clamp(pLive + 0.035, 0.02, 0.98);
    if (mom.mood === 'dominio_B') pLive = clamp(pLive - 0.035, 0.02, 0.98);
    if (mom.mood === 'cierre_cerrado') pLive = clamp(0.55 * pLive + 0.225, 0.05, 0.95);
    if (mom.mood === 'posible_remontada' && diff < 0) pLive = clamp(pLive + 0.025, 0.02, 0.98);
    if (mom.mood === 'posible_remontada' && diff > 0) pLive = clamp(pLive - 0.025, 0.02, 0.98);
    bullets.push(`P(live A) ${(pLive * 100).toFixed(1)}% · P(live B) ${((1 - pLive) * 100).toFixed(1)}% · clima ${mom.mood}`);
    if (oA > 1.01 && oB > 1.01) {
      const mkA = noVig(oA, oB);
      const edgeA = pLive - mkA, edgeB = (1 - pLive) - (1 - mkA);
      const evA = evOf(pLive, 0, oA), evB = evOf(1 - pLive, 0, oB);
      bullets.push(`Mercado: A ${(mkA * 100).toFixed(1)}% @ ${Number(oA).toFixed(2)} · B ${((1 - mkA) * 100).toFixed(1)}% @ ${Number(oB).toFixed(2)}`);
      bullets.push(`Edge A ${edgeA >= 0 ? '+' : ''}${(edgeA * 100).toFixed(1)} pp · EV ${(evA * 100).toFixed(1)}% · Edge B ${edgeB >= 0 ? '+' : ''}${(edgeB * 100).toFixed(1)} pp · EV ${(evB * 100).toFixed(1)}%`);
      let pick = 'HOLD moneyline';
      if (evA >= 0.032 && edgeA >= 0.018 && oA >= 1.14) pick = `Inclinación: Gana A (${nameA})`;
      else if (evB >= 0.032 && edgeB >= 0.018 && oB >= 1.14) pick = `Inclinación: Gana B (${nameB})`;
      else if (Math.max(evA, evB) < 0.012) pick = 'Sin valor claro en ML';
      bullets.push(pick);
      if (rem <= 5 && Math.abs(diff) <= 6) bullets.push('Cierre igualado → stake chico o evitar ML.');
    } else bullets.push('Sin cuotas ML.');
    if (ctx && ctx.teamA && ctx.teamA.form) bullets.push(`Forma A: ${ctx.teamA.form}`);
    if (ctx && ctx.teamB && ctx.teamB.form) bullets.push(`Forma B: ${ctx.teamB.form}`);
    bullets.push(`~${Math.max(1, Math.round(rem * 2.05))} posesiones restantes estimadas`);
    return { pLiveA: pLive, pLiveB: 1 - pLive, bullets };
  }
  function analyze(d, inp, prev) {
    inp = inp || {};
    const G = (d.periodLength || 10) * 4;
    const el = Math.max(0, Number(d.elapsed) || 0);
    const ptsA = Number(d.ptsA) || 0, ptsB = Number(d.ptsB) || 0, pts = ptsA + ptsB;
    const rem = Math.max(G - el, 0), diff = ptsA - ptsB;
    const phase = el / Math.max(G, 1);
    const out = { G, rem, el, pts, diff, ptsA, ptsB, cands: [], lines: [], blockers: [], report: [], action: 'HOLD', actionReason: '', riskLevel: 'medio', version: '2.10' };
    const m = out.m = project({ pts, elapsed: el, G, line: inp.line, pre: inp.pre });
    const mom = out.momentum = momentum({ elapsed: el, rem, diff, G }, m);
    const sc = out.scenarios = scenarios(m, pts, inp.line);
    const teams = out.teams = teamProfiles({ ptsA, ptsB, elapsed: el }, inp.ctx);
    out.report.push({ title: '1. Estado del partido', bullets: [
      `Marcador ${ptsA}–${ptsB} (diff ${diff > 0 ? '+' : ''}${diff}) · ${el.toFixed(1)}' · restan ${rem.toFixed(1)}'`,
      `Ritmo ${m.obs.toFixed(2)} obs / ${m.rate.toFixed(2)} proy · peso real ${(m.w * 100).toFixed(0)}%`,
      `Total proy ${m.proj.toFixed(1)} ± ${m.sd.toFixed(1)} · fase ${phase < 0.3 ? 'inicio' : phase < 0.65 ? 'desarrollo' : 'cierre'} · ${mom.mood}`
    ]});
    const teamBullets = [
      `A (${d.teamA || 'Local'}): ${ptsA} · ${teams.profiles.A.live.ppm.toFixed(2)} pts/min`,
      `B (${d.teamB || 'Visitante'}): ${ptsB} · ${teams.profiles.B.live.ppm.toFixed(2)} pts/min`
    ];
    if (teams.profiles.A.form) teamBullets.push(`Forma A: ${teams.profiles.A.form}`);
    if (teams.profiles.B.form) teamBullets.push(`Forma B: ${teams.profiles.B.form}`);
    teamBullets.push(...teams.notes);
    out.report.push({ title: '2. Análisis por equipo', bullets: teamBullets });
    out.report.push({ title: '3. Momentum y clima', bullets: [`Clima ${mom.mood}`, `Reloj ${(mom.clockPressure * 100).toFixed(0)}% · fatiga ${(mom.fatigueRisk * 100).toFixed(0)}%`, ...mom.notes] });
    out.report.push({ title: '4. Escenarios de ritmo', bullets: sc.map(s => {
      let t = `${s.name}: ~${s.proj.toFixed(0)} @ ${s.rate.toFixed(2)}`;
      if (s.pOver != null) t += ` · Over ${(s.pOver * 100).toFixed(0)}% Under ${(s.pUnder * 100).toFixed(0)}%`;
      return t;
    })});
    const pWinAPure = winA({ rem, diff, G }, null);
    out.pWinA = pWinAPure; out.pWinB = 1 - pWinAPure;
    const pureBullets = [`P(A) sin mkt ${(pWinAPure * 100).toFixed(1)}% · P(B) ${((1 - pWinAPure) * 100).toFixed(1)}%`];
    if (inp.line) { const t = totals(m, inp.line); pureBullets.push(`Línea ${inp.line}: Over ${(t.over * 100).toFixed(1)}% Under ${(t.under * 100).toFixed(1)}%`); out.pOverPure = t.over; out.pUnderPure = t.under; }
    out.report.push({ title: '5. Probabilidades puras', bullets: pureBullets });
    out.lines.push(`Proyección ${m.proj.toFixed(1)} ± ${m.sd.toFixed(1)} · ritmo ${m.obs.toFixed(2)}`);
    out.lines.push(`P(A) ${(pWinAPure * 100).toFixed(0)}% · P(B) ${((1 - pWinAPure) * 100).toFixed(0)}%`);
    if (inp.line) {
      const t = totals(m, inp.line);
      [['Over', inp.over, t.over, inp.under], ['Under', inp.under, t.under, inp.over]].forEach(([n, o, p, oth]) => {
        if (!(o > 1.01)) return;
        const mk = oth > 1.01 ? noVig(o, oth) : .96 / o;
        let pa = .58 * p + .42 * mk;
        if (n === 'Under' && mom.fatigueRisk >= 0.4) pa = clamp(pa + 0.025, 0.01, 0.99);
        if (n === 'Over' && mom.fatigueRisk >= 0.4) pa = clamp(pa - 0.025, 0.01, 0.99);
        out.cands.push({ name: `${n} ${inp.line}`, odds: o, p: pa, pp: t.push, pm: mk, ev: evOf(pa, t.push, o), side: n });
      });
    }
    if (inp.oA > 1.01 && inp.oB > 1.01) {
      const mkA = noVig(inp.oA, inp.oB);
      let pA = .52 * pWinAPure + .48 * mkA;
      if (mom.closeLate) pA = .45 * pWinAPure + .55 * mkA;
      out.cands.push({ name: 'Gana A', odds: inp.oA, p: pA, pp: 0, pm: mkA, ev: evOf(pA, 0, inp.oA), side: 'A' });
      out.cands.push({ name: 'Gana B', odds: inp.oB, p: 1 - pA, pp: 0, pm: 1 - mkA, ev: evOf(1 - pA, 0, inp.oB), side: 'B' });
    }
    if (el < 4) out.blockers.push("muy pocos minutos (<4')");
    const minEv = phase < 0.25 ? 0.04 : 0.028;
    const minEdge = phase < 0.25 ? 0.022 : 0.014;
    const minOdds = 1.12;
    out.cands.forEach(c => {
      c.edge = c.p - c.pm;
      if (c.odds < minOdds) c.blocked = 'cuota muy corta';
      if (c.ev < minEv) c.blocked = (c.blocked ? c.blocked + ' · ' : '') + 'EV insuficiente';
      if (c.edge < minEdge) c.blocked = (c.blocked ? c.blocked + ' · ' : '') + 'edge bajo';
    });
    const best = out.best = out.cands.filter(c => !c.blocked).sort((a, b) => b.ev - a.ev)[0] || null;
    const uncertainty = Math.min(1, m.sd / Math.max(m.proj * 0.08, 4));
    const kf = (inp.kf != null ? inp.kf : 0.28) * (1 - 0.35 * uncertainty);
    const maxStake = inp.maxStakePct != null ? inp.maxStakePct : 0.035;
    if (best) { const b = best.odds - 1; out.stakePct = clamp((best.p - (1 - best.p) / b) * kf, 0, maxStake); } else out.stakePct = 0;
    if (!out.cands.length) { out.action = 'HOLD'; out.actionReason = 'sin cuotas · pronóstico puro'; }
    else if (!best) { out.action = 'NO_ENTER'; out.actionReason = out.blockers.length ? out.blockers.join(', ') : 'sin edge suficiente para el riesgo'; out.riskLevel = 'bajo'; }
    else if (best.ev >= 0.045 && best.edge >= 0.02) { out.action = 'ENTER'; out.actionReason = `EV ${(best.ev * 100).toFixed(1)}% · ${best.name}`; }
    else if (best.ev >= minEv) { out.action = 'HOLD'; out.actionReason = `Valor marginal (${(best.ev * 100).toFixed(1)}%). Stake chico o esperar.`; }
    else { out.action = 'HOLD'; out.actionReason = 'sin valor claro'; }
    if (prev && prev.best && prev.action === 'ENTER') {
      const edgeGone = !best || best.ev < 0.018;
      const leadAgainst = (prev.best.side === 'A' && diff < -7) || (prev.best.side === 'B' && diff > 7) ||
        (prev.best.side === 'Over' && m.proj < (inp.line || 0) - 5.5) || (prev.best.side === 'Under' && m.proj > (inp.line || 0) + 5.5);
      if (edgeGone || leadAgainst) { out.action = 'CASH_OUT'; out.actionReason = edgeGone ? 'edge deteriorado' : 'marcador en contra'; out.riskLevel = 'alto'; }
    }
    const tr = trend();
    if (tr.ok && tr.alert) {
      out.pace = tr; out.lines.push('⚡ ' + tr.msg);
      if (tr.dir === 'acelera' && best && best.side === 'Under' && out.action === 'ENTER') { out.action = 'HOLD'; out.actionReason = 'ritmo actual vs Under'; }
      if (tr.dir === 'frena' && best && best.side === 'Over' && out.action === 'ENTER') { out.action = 'HOLD'; out.actionReason = 'ritmo actual vs Over'; }
    }
    const mktBullets = out.cands.length ? out.cands.map(c => `${c.name} @ ${c.odds.toFixed(2)} · P ${(c.p * 100).toFixed(1)}% · EV ${(c.ev * 100).toFixed(1)}%${c.blocked ? ' · BLOCK' : ''}`) : ['Sin cuotas'];
    if (best) mktBullets.push(`Mejor ${best.name} · stake ${(out.stakePct * 100).toFixed(2)}% (ajustado por incertidumbre)`);
    out.report.push({ title: '6. Valor con cuotas', bullets: mktBullets });
    out.report.push({ title: '7. Decisión', bullets: [`${out.action}: ${out.actionReason}`, `Riesgo ${out.riskLevel}`, `Máx ~${(maxStake*100).toFixed(1)}% · Kelly ajustado por incertidumbre`] });
    out.moneyline = buildMoneyline({ ptsA, ptsB, diff, el, rem, G, pWinAPure, mom, m, oA: inp.oA, oB: inp.oB, teamA: d.teamA, teamB: d.teamB, ctx: inp.ctx });
    if (out.moneyline.bullets.length) out.report.push({ title: '8. Moneyline en vivo', bullets: out.moneyline.bullets });
    out.hasOdds = out.cands.length > 0; out.projFinal = m.proj; out.rate = m.rate;
    return out;
  }
  const api = { Phi, PhiInv, project, totals, winA, noVig, evOf, momentum, scenarios, teamProfiles, buildMoneyline, record, trend, analyze, _reset: () => { hist.length = 0; } };
  root.BLM = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
