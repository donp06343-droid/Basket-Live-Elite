// Pruebas de integración de server.js: endpoints nuevos (aditivos) y que los de siempre sigan vivos.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const PORT = 3900 + Math.floor(Math.random() * 500);
// BLE_BASE=http://localhost:8787 corre las mismas pruebas contra otra instancia (p. ej. wrangler dev del Worker).
const BASE = process.env.BLE_BASE || `http://127.0.0.1:${PORT}`;
let proc;

test.before(async () => {
  if (process.env.BLE_BASE) return;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ble-test-'));
  const env = { ...process.env, PORT: String(PORT), DATA_DIR: dataDir };
  delete env.IMAGE_READER_URL; delete env.APP_TOKEN;
  proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: 'ignore' });
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(BASE + '/api/health'); if (r.ok) return; } catch (_) { /* arrancando */ }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('el servidor no arrancó');
});
test.after(() => { if (proc) proc.kill(); });

const post = (p, body) => fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('health sigue igual y agrega imageReader', async () => {
  const h = await (await fetch(BASE + '/api/health')).json();
  assert.equal(h.status, 'online');
  assert.equal(h.liveSharing, true);
  assert.equal(h.imageReader.configured, false);
});

test('endpoints existentes responden', async () => {
  assert.equal((await fetch(BASE + '/api/matches')).status, 200);
  assert.equal((await post('/api/assistant', { ptsA: 40, ptsB: 38, elapsed: 20, G: 40 })).status, 200);
  assert.equal((await fetch(BASE + '/')).status, 200);
  for (const f of ['/model.js', '/reader.js', '/analysis.js', '/reader-ui.js']) assert.equal((await fetch(BASE + f)).status, 200, f);
});

test('/api/read-image sin servicio OCR pide fallback al navegador', async () => {
  const r = await (await post('/api/read-image', { image: 'x'.repeat(200) })).json();
  assert.equal(r.ok, false);
  assert.equal(r.fallback, 'browser');
});

test('/api/read-image acepta capturas grandes (más de 2mb en base64)', async () => {
  const r = await post('/api/read-image', { image: 'A'.repeat(3_000_000) });
  assert.equal(r.status, 200);
});

test('/api/analyze desde tokens: lee y analiza los 9 partidos de NCAA 1', async () => {
  const d = require('./fixtures/ncaa_1.tokens.json');
  const r = await (await post('/api/analyze', { tokens: d.tesseract, width: d.width, height: d.height, bankroll: 50000 })).json();
  assert.equal(r.ok, true);
  assert.equal(r.reading.matches.length, 9);
  assert.equal(r.analyses.length, 9);
});

test('/api/analyze con datos por partido (reloj y cuotas pre-partido)', async () => {
  const d = require('./fixtures/ncaa_1.tokens.json');
  const first = await (await post('/api/analyze', { tokens: d.tesseract, width: d.width, height: d.height })).json();
  const id = first.reading.matches.find(m => m.home.name.startsWith('Pepperdine')).id;
  const r = await (await post('/api/analyze', { reading: first.reading, bankroll: 100000, perMatch: { [id]: { elapsed: 34, pre: { home: 1.6, away: 2.4 } } } })).json();
  const a = r.analyses.find(x => x.matchId === id);
  assert.equal(a.recommendation.action, 'APOSTAR');
  assert.ok(a.recommendation.stakeAmount > 0 && a.recommendation.stakeAmount <= 2500);
});

test('/api/live-feed responde sin red (deporte sin fuente): estructura válida y señales array', async () => {
  const r = await (await fetch(BASE + '/api/live-feed/zzz?bankroll=100000')).json();
  assert.equal(r.ok, true);
  assert.ok(Array.isArray(r.matches) && Array.isArray(r.signals) && Array.isArray(r.analyses));
  assert.equal(r.matches.length, 0);
  assert.ok(typeof r.disclaimer === 'string' && /no apuesta/i.test(r.disclaimer));
});

test('/api/analyze valida la entrada', async () => {
  assert.equal((await post('/api/analyze', {})).status, 400);
});
