// Basket Live Elite en Cloudflare Workers (plan gratis): misma API que server.js.
// - Estáticos (public/) embebidos en el Worker (scripts/embed-public.mjs); /api/* lo atiende este Worker.
// - Partidos compartidos (/api/matches, /api/live/:id) en un Durable Object con SQLite.
// - Solo fuentes deportivas abiertas (ESPN público, TheSportsDB, SportScore, API-Sports opcional).
//   No se conecta a casas de apuestas, no apuesta: analiza y avisa.
import { DurableObject } from 'cloudflare:workers';
import BLR from '../public/reader.js';
import BLA from '../public/analysis.js';
import { createLiveData } from '../services/live-data.js';
import PUBLIC_FILES from './public.gen.js';

const VERSION = '2.9';
const UA = { Accept: 'application/json', 'User-Agent': 'BasketLiveElite/2.9' };

const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Strict-Transport-Security': 'max-age=15552000; includeSubDomains',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SEC_HEADERS } });
}

function randomId(bytes) {
  const a = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...a)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function validMatch(p) {
  return p && typeof p.teamA === 'string' && typeof p.teamB === 'string' && Number.isFinite(+p.ptsA) && Number.isFinite(+p.ptsB);
}
function publicMatch(row) {
  const p = JSON.parse(row.payload || '{}');
  return {
    teamA: p.teamA, teamB: p.teamB, ptsA: p.ptsA, ptsB: p.ptsB,
    period: p.period, clock: p.clock, league: p.league, periodLength: p.periodLength,
    shareId: row.share_id, isLive: !!row.is_live,
    updatedAt: row.updated_at || row.created_at, createdAt: row.created_at,
  };
}
function slugifyTeam(name) {
  return String(name || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').replace(/-f$|-women$|-femenino$/g, '');
}

/** Almacén de partidos compartidos: una sola instancia con SQLite (equivale a la tabla de server.js). */
export class MatchStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS matches (
      id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL, updated_at TEXT, payload TEXT NOT NULL,
      share_id TEXT UNIQUE, is_live INTEGER NOT NULL DEFAULT 0, edit_key TEXT)`);
  }
  list() { return this.sql.exec('SELECT * FROM matches ORDER BY id DESC LIMIT 100').toArray(); }
  get(shareId) { return this.sql.exec('SELECT * FROM matches WHERE share_id = ?', shareId).toArray()[0] || null; }
  create(payload) {
    const shareId = randomId(9), editKey = randomId(12), now = new Date().toISOString();
    this.sql.exec('INSERT INTO matches (created_at, updated_at, payload, share_id, is_live, edit_key) VALUES (?,?,?,?,1,?)', now, now, JSON.stringify(payload), shareId, editKey);
    // Acotado: el plan gratis tiene 5 GB, pero no hace falta guardar más que los últimos 2000.
    this.sql.exec('DELETE FROM matches WHERE id <= (SELECT MAX(id) - 2000 FROM matches)');
    return { shareId, editKey };
  }
  update(shareId, payload) {
    const now = new Date().toISOString();
    this.sql.exec('UPDATE matches SET payload = ?, updated_at = ?, is_live = 1 WHERE share_id = ?', JSON.stringify(payload), now, shareId);
    return now;
  }
  finish(shareId) { this.sql.exec('UPDATE matches SET is_live = 0, updated_at = ? WHERE share_id = ?', new Date().toISOString(), shareId); }
}

// Límite simple por IP y por instancia (equivalente aproximado a express-rate-limit de server.js).
const hits = new Map();
function rateLimited(ip, limit = 180) {
  const now = Date.now(), w = Math.floor(now / 60000);
  const h = hits.get(ip);
  if (!h || h.w !== w) { hits.set(ip, { w, n: 1 }); if (hits.size > 5000) hits.clear(); return false; }
  return ++h.n > limit;
}

let liveData = null;
function getLive(env) {
  if (!liveData) liveData = createLiveData({ apiSportsKey: env.API_SPORTS_KEY, sportsDbKey: env.SPORTSDB_KEY, fetchImpl: (u, o) => fetch(u, o) });
  return liveData;
}

function analyzeOpts(body) {
  const o = {};
  const bank = Number(body && body.bankroll);
  if (Number.isFinite(bank) && bank > 0) o.bankroll = bank;
  const kf = Number(body && body.kellyFraction);
  if (Number.isFinite(kf) && kf > 0 && kf <= 1) o.kellyFraction = kf;
  return o;
}
function perMatchOpts(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [id, v] of Object.entries(raw).slice(0, 50)) {
    if (!v || typeof v !== 'object') continue;
    const o = {};
    for (const k of ['elapsed', 'minute', 'paceTotal']) if (Number.isFinite(Number(v[k])) && v[k] !== '' && v[k] != null) o[k] = Number(v[k]);
    if (v.pre && Number(v.pre.home) > 1 && Number(v.pre.away) > 1) o.pre = { home: Number(v.pre.home), away: Number(v.pre.away) };
    out[id] = o;
  }
  return out;
}

async function readBody(request, max) {
  const len = Number(request.headers.get('content-length') || 0);
  if (len > max) throw Object.assign(new Error('payload demasiado grande'), { status: 413 });
  const text = await request.text();
  if (text.length > max) throw Object.assign(new Error('payload demasiado grande'), { status: 413 });
  try { return text ? JSON.parse(text) : {}; } catch { throw Object.assign(new Error('JSON inválido'), { status: 400 }); }
}

function authOk(request, env) {
  return !env.APP_TOKEN || request.headers.get('x-app-token') === env.APP_TOKEN;
}

const PUBLIC_CONTEXT = {
  berazategui: { name: 'Deportivo Berazategui (F)', form: 'W W L W W', ppg: 77, papg: 62.8, note: 'Grupo B · fuerte en casa' },
  obras: { name: 'Obras Sanitarias (F)', form: 'W W W W L', ppg: 73.6, papg: 68.7, note: 'Líder/co-líder Grupo B' },
  'el talar': { name: 'El Talar', form: 'W L W W W', note: 'Líder Grupo B' },
  ferro: { name: 'Ferro Carril Oeste', form: '—', note: 'Grupo B' },
  boca: { name: 'Boca Juniors', form: '—', note: 'Liga Nacional / Femenina' },
  river: { name: 'River Plate', form: '—', note: 'Liga Nacional / Femenina' },
};

async function api(request, env, url, path) {
  const q = url.searchParams;
  const method = request.method;
  const store = () => env.MATCHES.get(env.MATCHES.idFromName('global'));
  let m;

  if (path === '/api/health') {
    return json({ status: 'online', version: VERSION, liveSharing: true, runtime: 'cloudflare-workers', timestamp: new Date().toISOString(),
      imageReader: { configured: !!env.IMAGE_READER_URL, readerVersion: BLR.VERSION, analysisVersion: BLA.VERSION } });
  }

  if (path === '/api/matches' && method === 'GET') {
    if (!authOk(request, env)) return json({ error: 'Token inválido o ausente.' }, 401);
    const rows = await store().list();
    return json(rows.map((r) => ({ id: r.id, ...publicMatch(r), createdAt: r.created_at })));
  }
  if (path === '/api/matches' && method === 'POST') {
    if (!authOk(request, env)) return json({ error: 'Token inválido o ausente.' }, 401);
    const body = await readBody(request, 2e6);
    if (!validMatch(body)) return json({ error: 'Datos de partido inválidos' }, 400);
    const { shareId, editKey } = await store().create(body);
    return json({ shareId, editKey, ...body, isLive: true });
  }
  if ((m = path.match(/^\/api\/live\/([A-Za-z0-9_-]{6,40})(\/finish)?$/))) {
    const [, shareId, finish] = m;
    const s = store();
    const row = await s.get(shareId);
    if (method === 'GET' && !finish) return row ? json(publicMatch(row)) : json({ error: 'No encontrado' }, 404);
    if (!authOk(request, env)) return json({ error: 'Token inválido o ausente.' }, 401);
    if (!row) return json({ error: 'No encontrado' }, 404);
    if (row.edit_key && request.headers.get('x-edit-key') !== row.edit_key) return json({ error: 'Clave inválida' }, 403);
    if (method === 'PUT' && !finish) {
      const body = await readBody(request, 2e6);
      if (!validMatch(body)) return json({ error: 'Datos inválidos' }, 400);
      const now = await s.update(shareId, body);
      return json({ ok: true, ...body, shareId, isLive: true, updatedAt: now });
    }
    if (method === 'POST' && finish) { await s.finish(shareId); return json({ ok: true, isLive: false }); }
    return json({ error: 'Método no permitido' }, 405);
  }

  if (path === '/api/public-context') {
    const teamA = String(q.get('teamA') || '').toLowerCase();
    const teamB = String(q.get('teamB') || '').toLowerCase();
    const qs = encodeURIComponent(`${q.get('teamA') || ''} ${q.get('teamB') || ''} basket`);
    const find = (t) => { for (const [k, v] of Object.entries(PUBLIC_CONTEXT)) if (t.includes(k)) return v; return null; };
    return json({
      teamA: find(teamA), teamB: find(teamB),
      links: {
        sofascore: `https://www.sofascore.com/search?q=${qs}`,
        flashscore: `https://www.flashscore.com.ar/busqueda/?q=${qs}`,
        google: `https://www.google.com/search?q=${qs}+resultado+vivo+OR+live+score`,
        sportscore: `https://sportscore.com/search?q=${qs}`,
      },
      note: 'Datos de temporada + links públicos.',
    });
  }

  if (path === '/api/team-form') {
    const name = String(q.get('team') || q.get('q') || '').trim();
    if (name.length < 2) return json({ ok: false, error: 'team requerido' });
    const slug = String(q.get('slug') || slugifyTeam(name));
    const out = { ok: false, team: name, slug, form: null, recent: [], source: null };
    try {
      const r = await fetch(`https://sportscore.com/api/widget/team/?sport=basketball&slug=${encodeURIComponent(slug)}&limit=12`, { headers: UA });
      if (r.ok) {
        const data = await r.json();
        const finished = (data.matches || []).filter((x) => /finish|ft|ended/i.test(String(x.status || x.status_text || '')));
        const recent = finished.slice(0, 8).map((x) => {
          const isHome = (x.home || '').toLowerCase().includes(name.toLowerCase().split(/\s+/)[0]) || (x.home || '').toLowerCase().includes(slug.split('-')[0]);
          const hs = x.home_score != null ? Number(x.home_score) : null;
          const as = x.away_score != null ? Number(x.away_score) : null;
          let result = '?';
          if (hs != null && as != null) result = isHome ? (hs > as ? 'W' : hs < as ? 'L' : 'D') : (as > hs ? 'W' : as < hs ? 'L' : 'D');
          return { home: x.home, away: x.away, homeScore: hs, awayScore: as, result, status: x.status_text || x.status, competition: x.competition };
        });
        const letters = recent.map((x) => x.result).filter((x) => x === 'W' || x === 'L' || x === 'D');
        Object.assign(out, { ok: true, source: 'sportscore', teamMeta: data.team || null, recent, form: letters.length ? letters.join(' ') : null,
          wins: letters.filter((x) => x === 'W').length, losses: letters.filter((x) => x === 'L').length, attribution: 'Powered by SportScore' });
      }
    } catch (e) { out.error = String(e.message || e); }
    if (!out.ok && !out.error) out.error = 'No se encontró forma (probá nombre en inglés / slug).';
    return json(out);
  }

  if (path === '/api/live-scores') {
    const teamA = String(q.get('teamA') || '').trim();
    const teamB = String(q.get('teamB') || '').trim();
    const date = String(q.get('date') || new Date().toISOString().slice(0, 10));
    const key = env.API_SPORTS_KEY || '';
    const results = { ok: false, source: null, matches: [], note: null };
    const tokens = (teamA + ' ' + teamB).toLowerCase().split(/\s+/).filter((t) => t.length > 3);
    if (key) {
      try {
        const r = await fetch(`https://v1.basketball.api-sports.io/games?date=${encodeURIComponent(date)}`, { headers: { 'x-apisports-key': key } });
        let games = (await r.json()).response || [];
        if (tokens.length) games = games.filter((g) => { const h = (g.teams?.home?.name || '').toLowerCase(); const a = (g.teams?.away?.name || '').toLowerCase(); return tokens.some((t) => h.includes(t) || a.includes(t)); });
        results.matches = games.slice(0, 15).map((g) => ({ id: g.id, home: g.teams?.home?.name, away: g.teams?.away?.name, homeScore: g.scores?.home?.total, awayScore: g.scores?.away?.total,
          status: g.status?.long, period: g.status?.short, clock: g.status?.timer || null, league: g.league?.name, date: g.date, source: 'api-sports' }));
        if (results.matches.length) { results.ok = true; results.source = 'api-sports'; }
      } catch (e) { results.apiSportsError = String(e.message || e); }
    }
    if (!results.ok) {
      try {
        const r = await fetch('https://sportscore.com/api/widget/matches/?sport=basketball&limit=40', { headers: UA });
        let list = (await r.json()).matches || [];
        if (tokens.length) list = list.filter((x) => { const h = (x.home || '').toLowerCase(); const a = (x.away || '').toLowerCase(); return tokens.some((t) => h.includes(t) || a.includes(t)); });
        results.matches = list.slice(0, 15).map((x) => ({ home: x.home, away: x.away, homeScore: x.home_score != null ? Number(x.home_score) : null, awayScore: x.away_score != null ? Number(x.away_score) : null,
          status: x.status_text || x.status, league: x.competition, date: x.time, source: 'sportscore' }));
        if (results.matches.length) { results.ok = true; results.source = 'sportscore'; results.note = 'Powered by SportScore'; }
      } catch (e) { results.sportscoreError = String(e.message || e); }
    }
    if (!results.ok) results.note = 'Sin partidos para esos equipos/fecha en fuentes gratis.';
    return json(results);
  }

  if (path === '/api/search-teams') {
    const s = String(q.get('q') || '').trim();
    const key = env.API_SPORTS_KEY || '';
    if (!key || s.length < 2) return json({ ok: false, teams: [], reason: !key ? 'Sin API_SPORTS_KEY' : 'q corto' });
    try {
      const r = await fetch(`https://v1.basketball.api-sports.io/teams?search=${encodeURIComponent(s)}`, { headers: { 'x-apisports-key': key } });
      const data = await r.json();
      return json({ ok: true, teams: (data.response || []).slice(0, 12).map((t) => ({ id: t.id, name: t.name, country: t.country?.name, logo: t.logo })) });
    } catch (e) { return json({ ok: false, teams: [], error: String(e.message || e) }); }
  }

  if ((m = path.match(/^\/api\/live-feed\/([a-z]{2,20})$/i))) {
    const live = getLive(env);
    try {
      const bankroll = Math.max(0, Number(q.get('bankroll')) || 0);
      const r = await live.getScoreboard(m[1], { force: q.get('force') === '1' });
      const wantAnalyze = q.get('analyze') !== '0';
      const analyses = wantAnalyze ? r.matches.map((x) => { try { return BLA.analyzeMatch(x, { bankroll }); } catch { return null; } }).filter(Boolean) : [];
      const signals = wantAnalyze ? BLA.screen(analyses, { signalMinEv: q.get('minEv') != null ? Number(q.get('minEv')) : undefined, signalMinConf: q.get('minConf') || undefined }) : [];
      return json({
        ok: true, sport: live.normSport(m[1]), source: r.source, stale: !!r.stale, cached: !!r.cached,
        providersTried: r.providersTried || [], fetchedAt: r.fetchedAt, count: r.matches.length, matches: r.matches, analyses, signals,
        note: r.error ? 'Sin datos en vivo ahora: subí una captura para analizar.' : 'Datos deportivos públicos. Las cuotas finas (ganador, escalera de puntos) vienen de tu captura.',
        disclaimer: 'Esto analiza y recomienda. No apuesta ni opera en ninguna casa de apuestas.',
      });
    } catch (e) {
      return json({ ok: false, matches: [], analyses: [], signals: [], error: String((e && e.message) || e).slice(0, 160), note: 'Usá una captura mientras tanto.' });
    }
  }

  if (path === '/api/assistant' && method === 'POST') {
    const b = await readBody(request, 2e6);
    const ptsA = Number(b.ptsA) || 0, ptsB = Number(b.ptsB) || 0;
    const elapsed = Number(b.elapsed) || 0, line = Number(b.line) || 0;
    const action = String(b.action || 'HOLD'), proj = Number(b.proj) || 0;
    const tips = [];
    if (elapsed < 8) tips.push('Pocos minutos: el modelo es más confiable después de ~8–10 min. Preferí HOLD.');
    if (line > 0 && proj > 0) {
      const gap = Math.abs(proj - line);
      if (gap < 2) tips.push(`Proyección muy cerca de la línea (${proj.toFixed(1)} vs ${line}): edge bajo.`);
      if (gap >= 6) tips.push(`Brecha grande proyección–línea (~${gap.toFixed(1)} pts): hay señal; confirmá ritmo.`);
    }
    if (action === 'CASH_OUT') tips.push('Cash-out: el edge se deterioró. Asegurar reduce regalar ganancia.');
    if (action === 'NO_ENTER') tips.push('NO ENTRAR es válido. Preservar bankroll > forzar apuesta.');
    if (action === 'ENTER') tips.push('Entrada solo con EV≥5%, edge≥3.5pp, cuota≥1.25 y máx ¼ Kelly / 2.5% bankroll.');
    if (Math.abs(ptsA - ptsB) >= 15 && elapsed >= 25) tips.push('Marcador muy definido: revisá si la línea de total sigue con valor.');
    if (!tips.length) tips.push('Seguí actualizando marcador. El modelo se afina con más minutos.');
    return json({ ok: true, tips, disclaimer: '' });
  }

  if (path === '/api/read-image' && method === 'POST') {
    const base = String(env.IMAGE_READER_URL || '').replace(/\/$/, '');
    if (!base) return json({ ok: false, fallback: 'browser', reason: 'Sin IMAGE_READER_URL: lectura en el navegador.' });
    const body = await readBody(request, 12e6);
    const image = body.image;
    if (typeof image !== 'string' || image.length < 100) return json({ ok: false, error: 'Falta la imagen (base64).' }, 400);
    const engine = ['auto', 'paddle', 'structure', 'rapid', 'tesseract', 'vlm'].includes(body.engine) ? body.engine : 'auto';
    try {
      const r = await fetch(base + '/read', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ image, engine }), signal: AbortSignal.timeout(90_000) });
      if (!r.ok) return json({ ok: false, fallback: 'browser', reason: `Servicio OCR respondió ${r.status}.` });
      const ocr = await r.json();
      const tokens = BLR.mergeTokenSets(ocr.tokens || [], ocr.tokensSecondary || []);
      let reading = BLR.parseTokens(tokens, { width: ocr.width, height: ocr.height, engine: ocr.engine + (ocr.tokensSecondary && ocr.tokensSecondary.length ? '+tesseract' : '') });
      if (ocr.structured) reading = BLR.mergeResults(reading, BLR.normalizeResult(ocr.structured, { engine: ocr.engine }));
      const out = { ok: true, reading, ocr: { engine: ocr.engine, ms: ocr.ms, tokens: tokens.length, errors: ocr.errors || {} } };
      if (body.analyze) out.analyses = BLA.analyzeReading(reading, analyzeOpts(body), perMatchOpts(body.perMatch));
      return json(out);
    } catch (e) {
      return json({ ok: false, fallback: 'browser', reason: 'Servicio OCR no disponible: ' + String((e && e.message) || e).slice(0, 120) });
    }
  }

  if (path === '/api/analyze' && method === 'POST') {
    const b = await readBody(request, 2e6);
    let reading = b.reading;
    if (!reading && Array.isArray(b.tokens)) reading = BLR.parseTokens(b.tokens, { width: b.width, height: b.height, engine: b.engine || 'client' });
    else if (reading && !reading.version) reading = BLR.normalizeResult(reading, { engine: 'json' });
    if (!reading || !Array.isArray(reading.matches)) return json({ ok: false, error: 'Mandá reading (JSON del lector) o tokens con bbox.' }, 400);
    try {
      return json({ ok: true, reading, analyses: BLA.analyzeReading(reading, analyzeOpts(b), perMatchOpts(b.perMatch)) });
    } catch (e) {
      return json({ ok: false, error: 'Error de análisis: ' + String((e && e.message) || e).slice(0, 160) }, 500);
    }
  }

  return json({ error: 'Ruta inexistente' }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    if (path.startsWith('/api/')) {
      const ip = request.headers.get('CF-Connecting-IP') || 'local';
      if (rateLimited(ip)) return json({ error: 'Demasiadas solicitudes: esperá un minuto.' }, 429);
      try { return await api(request, env, url, path); } catch (e) {
        if (e && e.status) return json({ error: e.message }, e.status);
        console.error('api', path, (e && e.stack) || e);
        return json({ error: 'Error interno' }, 500);
      }
    }
    // Estáticos: JS/HTML sin caché (igual que server.js) y cabeceras de seguridad.
    const file = PUBLIC_FILES[url.pathname] || PUBLIC_FILES[url.pathname + '/index.html'] || (!/\.[a-z0-9]+$/i.test(url.pathname) ? PUBLIC_FILES['/index.html'] : null);
    if (!file) return new Response('No encontrado', { status: 404, headers: SEC_HEADERS });
    const bytes = Uint8Array.from(atob(file.b64), (c) => c.charCodeAt(0));
    const out = new Response(request.method === 'HEAD' ? null : bytes, { headers: { 'Content-Type': file.type, 'Cache-Control': 'public, max-age=3600' } });
    for (const [k, v] of Object.entries(SEC_HEADERS)) out.headers.set(k, v);
    if (/\.(js|html)$/.test(url.pathname) || !/\.[a-z0-9]+$/i.test(url.pathname)) out.headers.set('Cache-Control', 'no-store, max-age=0');
    return out;
  },
};
