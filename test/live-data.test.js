// Pruebas de la carga multi-fuente (services/live-data.js). Sin red real: fetch es un stub.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createLiveData } = require('../services/live-data.js');

const resp = obj => ({ ok: true, status: 200, json: async () => obj });
const fail = () => { throw new Error('red caída'); };

const ESPN_NBA = {
  leagues: [{ abbreviation: 'NBA' }],
  events: [{
    id: '401',
    date: '2026-12-13T23:00Z',
    status: { type: { state: 'in', shortDetail: 'Q3 7:12' }, period: 3, displayClock: '7:12' },
    competitions: [{
      competitors: [
        { homeAway: 'home', score: '64', team: { displayName: 'Brooklyn Nets' } },
        { homeAway: 'away', score: '58', team: { displayName: 'Boston Celtics' } }
      ],
      odds: [{ overUnder: 225.5, details: 'BOS -3.5' }]
    }]
  }]
};
const TSDB = { events: [{ idEvent: '9', strLeague: 'NBA', strHomeTeam: 'Lakers', strAwayTeam: 'Suns', intHomeScore: '80', intAwayScore: '77', strStatus: 'Q4', dateEvent: '2026-12-13', strTime: '23:00:00' }] };

test('ESPN es la fuente primaria y normaliza marcador, reloj y total', async () => {
  let calls = 0;
  const ld = createLiveData({ fetchImpl: async url => { calls++; assert.match(url, /espn\.com/); return resp(ESPN_NBA); } });
  const r = await ld.getScoreboard('nba');
  assert.equal(r.source, 'espn');
  assert.equal(r.matches.length, 1);
  const m = r.matches[0];
  assert.equal(m.home.name, 'Brooklyn Nets');
  assert.equal(m.away.name, 'Boston Celtics');
  assert.deepEqual(m.score, { home: 64, away: 58 });
  assert.equal(m.clock.period, 3);
  assert.equal(m.clock.clock, '7:12');
  assert.equal(m.status, 'live');
  const tot = m.markets.find(k => k.type === 'total');
  assert.equal(tot.line, 225.5);
  assert.equal(calls, 1);
});

test('cae a TheSportsDB cuando ESPN falla', async () => {
  const ld = createLiveData({ fetchImpl: async url => (/espn\.com/.test(url) ? fail() : resp(TSDB)) });
  const r = await ld.getScoreboard('nba');
  assert.equal(r.source, 'thesportsdb');
  assert.equal(r.matches[0].home.name, 'Lakers');
});

test('cae a TheSportsDB cuando ESPN no trae partidos', async () => {
  const ld = createLiveData({ fetchImpl: async url => (/espn\.com/.test(url) ? resp({ events: [] }) : resp(TSDB)) });
  const r = await ld.getScoreboard('nba');
  assert.equal(r.source, 'thesportsdb');
});

test('cachea en vivo y no vuelve a pegar dentro del TTL', async () => {
  let calls = 0;
  const ld = createLiveData({ fetchImpl: async () => { calls++; return resp(ESPN_NBA); } });
  await ld.getScoreboard('nba');
  await ld.getScoreboard('nba');
  assert.equal(calls, 1, 'la segunda lectura sale de caché');
  const r3 = await ld.getScoreboard('nba', { force: true });
  assert.equal(calls, 2, 'force fuerza una recarga');
  assert.equal(r3.cached, false);
});

test('si todas las fuentes fallan, no lanza: matches vacío y error (quedan las capturas)', async () => {
  const ld = createLiveData({ fetchImpl: async () => fail(), sportsDbKey: '3', apiSportsKey: 'x' });
  const r = await ld.getScoreboard('nba');
  assert.equal(r.matches.length, 0);
  assert.ok(r.error);
  assert.ok(r.providersTried.includes('espn'));
});

test('devuelve caché vieja marcada stale cuando una recarga falla', async () => {
  let n = 0;
  const ld = createLiveData({ fetchImpl: async url => { n++; if (n === 1) return resp(ESPN_NBA); throw new Error('caída'); } });
  await ld.getScoreboard('nba');
  const r = await ld.getScoreboard('nba', { force: true });
  assert.equal(r.stale, true);
  assert.equal(r.matches.length, 1, 'mantiene el último bueno');
});

test('alias de deporte: baloncesto/futbol se normalizan', () => {
  const ld = createLiveData({ fetchImpl: async () => resp({ events: [] }) });
  assert.equal(ld.normSport('baloncesto'), 'nba');
  assert.equal(ld.normSport('futbol'), 'soccer');
  assert.equal(ld.normSport('NCAA'), 'ncaab');
});
