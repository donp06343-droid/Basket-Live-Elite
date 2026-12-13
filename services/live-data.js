/* Basket Live Elite — carga de datos en vivo multi-fuente (v2.9)
 *
 * Objetivo (pedido del usuario): que la app nunca quede sin datos y no choque con el límite de
 * una sola API. Para eso combina varias fuentes ABIERTAS de datos deportivos y cae de una a la
 * siguiente; si todas fallan, la app sigue andando con las capturas (que son la fuente siempre
 * disponible, resuelta en el cliente). Nada de casas de apuestas: solo datos deportivos públicos.
 *
 * Fuentes (en orden, todas sin credencial obligatoria):
 *   1. ESPN (JSON público de su web)      — marcadores, reloj, período y, cuando están, línea y
 *                                            total del partido. Sin API key.
 *   2. TheSportsDB (plan gratis, key '3') — respaldo de marcadores/eventos. Key configurable.
 *   3. API-Sports (si hay API_SPORTS_KEY)  — respaldo opcional ya usado por la app.
 * El cliente, además, siempre puede subir una captura: esa es la red de seguridad final.
 *
 * Diseño: sin dependencias. `fetchImpl` es inyectable (para test y para no atarse a un runtime).
 * Caché en memoria con TTL corto para partidos en vivo (polling eficiente: solo los que están en
 * juego se refrescan seguido) y TTL largo para el resto. No escribe en disco ni en la DB.
 *
 * Node: module.exports. No corre en el navegador.
 */
'use strict';

const SPORT_ALIASES = {
  nba: 'nba', basket: 'nba', baloncesto: 'nba', basketball: 'nba',
  ncaab: 'ncaab', ncaa: 'ncaab', college: 'ncaab',
  wnba: 'wnba',
  soccer: 'soccer', futbol: 'soccer', football: 'soccer'
};
const ESPN_PATH = {
  nba: 'basketball/nba',
  ncaab: 'basketball/mens-college-basketball',
  wnba: 'basketball/wnba',
  soccer: 'soccer/all' // ESPN exige liga; "all" trae varias ligas del día en muchos casos
};
const SPORT_KIND = { nba: 'basketball', ncaab: 'basketball', wnba: 'basketball', soccer: 'soccer' };

const clampNum = v => (Number.isFinite(+v) ? +v : null);

/** Normaliza el deporte que pide el usuario a una clave interna. */
function normSport(s) {
  const k = String(s || '').toLowerCase().trim();
  return SPORT_ALIASES[k] || (/[a-z]/.test(k) ? k : 'nba');
}

/* --------------------------------------------------------------- proveedores */

/** ESPN: JSON público de su propio sitio. Sin key. */
function espnProvider() {
  return {
    name: 'espn',
    supports: sport => !!ESPN_PATH[sport],
    async fetch(sport, ctx) {
      const path = ESPN_PATH[sport];
      const url = `https://site.api.espn.com/apis/site/v2/sports/${path}/scoreboard`;
      const data = await ctx.getJSON(url);
      const events = (data && data.events) || [];
      const kind = SPORT_KIND[sport] || 'basketball';
      const out = [];
      for (const ev of events) {
        const comp = (ev.competitions && ev.competitions[0]) || {};
        const cs = comp.competitors || [];
        const home = cs.find(c => c.homeAway === 'home') || cs[0] || {};
        const away = cs.find(c => c.homeAway === 'away') || cs[1] || {};
        if (!home.team || !away.team) continue;
        const st = (ev.status || comp.status || {});
        const stType = (st.type && st.type.state) || null; // pre | in | post
        const period = clampNum(st.period);
        const clockTxt = st.displayClock && /\d+:\d+/.test(st.displayClock) ? st.displayClock.match(/\d+:\d+/)[0] : null;
        // odds de ESPN (no son cuotas de ganador decimales, pero sí línea y total): se exponen como pistas
        const o0 = (comp.odds && comp.odds[0]) || null;
        const markets = [];
        if (o0 && clampNum(o0.overUnder) != null) markets.push({ type: 'total', name: 'Total (ESPN)', line: clampNum(o0.overUnder), selections: [], source: 'espn' });
        out.push({
          id: `espn_${ev.id}`,
          sport: kind,
          league: (data.leagues && data.leagues[0] && data.leagues[0].abbreviation) || ev.season && ev.season.slug || sport.toUpperCase(),
          home: { name: home.team.displayName || home.team.name },
          away: { name: away.team.displayName || away.team.name },
          score: { home: clampNum(home.score) || 0, away: clampNum(away.score) || 0 },
          clock: { period, clock: clockTxt, elapsed: null, periodLabel: st.type && st.type.shortDetail || null },
          status: stType === 'in' ? 'live' : stType === 'post' ? 'finished' : 'prematch',
          startTime: ev.date || null,
          markets,
          hint: { spread: o0 && o0.details || null, overUnder: o0 ? clampNum(o0.overUnder) : null },
          source: 'espn'
        });
      }
      return out;
    }
  };
}

/** TheSportsDB (plan gratis). Respaldo de marcadores en vivo/eventos del día. */
function sportsDbProvider(key) {
  const K = key || '3';
  const LEAGUE = { nba: 4387, wnba: 4517, ncaab: 4607 }; // ids de liga de TheSportsDB
  return {
    name: 'thesportsdb',
    supports: sport => sport in LEAGUE,
    async fetch(sport, ctx) {
      const url = `https://www.thesportsdb.com/api/v1/json/${K}/eventsday.php?d=${ctx.today}&l=${LEAGUE[sport]}`;
      const data = await ctx.getJSON(url);
      const events = (data && data.events) || [];
      return events.map(e => ({
        id: `tsdb_${e.idEvent}`,
        sport: SPORT_KIND[sport] || 'basketball',
        league: e.strLeague || sport.toUpperCase(),
        home: { name: e.strHomeTeam },
        away: { name: e.strAwayTeam },
        score: { home: clampNum(e.intHomeScore) || 0, away: clampNum(e.intAwayScore) || 0 },
        clock: { period: clampNum(e.intProgress) || null, clock: null, elapsed: null },
        status: e.strStatus === 'Match Finished' || e.strStatus === 'FT' ? 'finished' : (clampNum(e.intHomeScore) != null ? 'live' : 'prematch'),
        startTime: e.strTimestamp || (e.dateEvent && e.strTime ? `${e.dateEvent}T${e.strTime}` : null),
        markets: [],
        source: 'thesportsdb'
      })).filter(m => m.home.name && m.away.name);
    }
  };
}

/** API-Sports (solo si hay key). Respaldo opcional ya soportado por la app. */
function apiSportsProvider(key) {
  return {
    name: 'api-sports',
    supports: sport => !!key && (SPORT_KIND[sport] === 'basketball'),
    async fetch(sport, ctx) {
      const url = `https://v1.basketball.api-sports.io/games?date=${ctx.today}`;
      const data = await ctx.getJSON(url, { 'x-apisports-key': key });
      const games = (data && data.response) || [];
      return games.map(g => ({
        id: `apis_${g.id}`,
        sport: 'basketball',
        league: (g.league && g.league.name) || sport.toUpperCase(),
        home: { name: g.teams && g.teams.home && g.teams.home.name },
        away: { name: g.teams && g.teams.away && g.teams.away.name },
        score: { home: (g.scores && g.scores.home && g.scores.home.total) || 0, away: (g.scores && g.scores.away && g.scores.away.total) || 0 },
        clock: { period: null, clock: g.status && g.status.timer || null, elapsed: null },
        status: g.status && g.status.short === 'FT' ? 'finished' : (g.status && /Q|LIVE|HT/.test(g.status.short || '') ? 'live' : 'prematch'),
        startTime: g.date || null,
        markets: [],
        source: 'api-sports'
      })).filter(m => m.home.name && m.away.name);
    }
  };
}

/* --------------------------------------------------------------- orquestador */

function createLiveData(opts) {
  opts = opts || {};
  const fetchImpl = opts.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  const timeoutMs = opts.timeoutMs || 8000;
  const liveTtl = opts.liveTtlMs != null ? opts.liveTtlMs : 20000;   // partidos en vivo: 20 s
  const idleTtl = opts.idleTtlMs != null ? opts.idleTtlMs : 300000;  // resto: 5 min
  const providers = opts.providers || [
    espnProvider(),
    sportsDbProvider(opts.sportsDbKey),
    apiSportsProvider(opts.apiSportsKey || (typeof process !== 'undefined' && process.env && process.env.API_SPORTS_KEY))
  ];
  const cache = new Map(); // sport -> { at, data }

  async function getJSON(url, headers) {
    if (!fetchImpl) throw new Error('sin fetch disponible');
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const res = await fetchImpl(url, {
        headers: Object.assign({ 'Accept': 'application/json', 'User-Agent': 'basket-live-elite/2.9 (sports data)' }, headers || {}),
        signal: ctrl ? ctrl.signal : undefined
      });
      if (!res || !res.ok) throw new Error(`HTTP ${res && res.status}`);
      return await res.json();
    } finally { if (timer) clearTimeout(timer); }
  }

  function ttlFor(matches) { return matches.some(m => m.status === 'live') ? liveTtl : idleTtl; }

  /**
   * Devuelve { matches, source, providersTried, fetchedAt, stale, error }. Cae de un proveedor al
   * siguiente; si todos fallan y hay caché previa, devuelve la caché marcada como stale. Nunca
   * lanza: la app siempre puede seguir con capturas.
   */
  async function getScoreboard(sportIn, o) {
    o = o || {};
    const sport = normSport(sportIn);
    const now = Date.now();
    const hit = cache.get(sport);
    if (hit && !o.force && now - hit.at < ttlFor(hit.data.matches)) return { ...hit.data, fetchedAt: hit.at, stale: false, cached: true };
    const ctx = { getJSON, today: o.date || new Date().toISOString().slice(0, 10).replace(/-/g, '') };
    const ctxEspn = { getJSON, today: o.date || new Date().toISOString().slice(0, 10).replace(/-/g, '') };
    const tried = [];
    for (const p of providers) {
      if (!p.supports(sport)) continue;
      tried.push(p.name);
      try {
        const matches = await p.fetch(sport, p.name === 'thesportsdb' || p.name === 'api-sports' ? ctx : ctxEspn);
        if (matches && matches.length) {
          const data = { matches, source: p.name, providersTried: tried.slice(), error: null };
          cache.set(sport, { at: now, data });
          return { ...data, fetchedAt: now, stale: false, cached: false };
        }
      } catch (e) { /* probamos la siguiente fuente */ }
    }
    if (hit) return { ...hit.data, fetchedAt: hit.at, stale: true, cached: true, providersTried: tried };
    return { matches: [], source: null, providersTried: tried, fetchedAt: now, stale: true, error: 'sin fuentes de datos disponibles; usá una captura' };
  }

  function clearCache() { cache.clear(); }

  return { getScoreboard, clearCache, normSport, _providers: providers };
}

module.exports = { createLiveData, normSport, espnProvider, sportsDbProvider, apiSportsProvider };
