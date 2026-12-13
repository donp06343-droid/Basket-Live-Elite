// Pruebas del motor de análisis (public/analysis.js) sobre las 3 capturas de test/fixtures.
const test = require('node:test');
const assert = require('node:assert/strict');
const BLR = require('../public/reader.js');
const BLA = require('../public/analysis.js');

const read = name => {
  const d = require(`./fixtures/${name}.tokens.json`), o = { width: d.width, height: d.height };
  return BLR.mergeResults(BLR.parseTokens(d.tesseract, o), BLR.parseTokens(d.tesseractPre, o));
};
const byHome = (r, p) => r.matches.find(m => m.home.name.startsWith(p));
const ACTIONS = ['APOSTAR', 'ESPERAR', 'NO APOSTAR', 'SIN DATOS'];

test('analiza todos los partidos de las 3 capturas con reporte completo', () => {
  for (const [f, n] of [['futbol_rosario_river', 1], ['ncaa_1', 9], ['ncaa_2', 10]]) {
    const res = BLA.analyzeReading(read(f), { bankroll: 100000 });
    assert.equal(res.length, n, f);
    for (const a of res) {
      assert.ok(ACTIONS.includes(a.recommendation.action), a.title);
      assert.equal(a.report.length, 11, a.title); // 10 secciones; la 2 va una por equipo
      assert.match(a.report[10].title, /^10\. Recomendación/);
      assert.ok(a.prediction.startsWith('Pronóstico'), a.title);
      assert.ok(['alta', 'media', 'baja'].includes(a.confidence.level));
      for (const v of a.values) {
        assert.ok(v.pModel >= 0 && v.pModel <= 1, a.title);
        assert.ok(Number.isFinite(v.ev) && Number.isFinite(v.minOddsForValue));
      }
    }
  }
});

test('sin información propia no inventa ventaja: todo NO APOSTAR / ESPERAR', () => {
  for (const f of ['futbol_rosario_river', 'ncaa_1', 'ncaa_2'])
    for (const a of BLA.analyzeReading(read(f), {})) {
      assert.notEqual(a.recommendation.action, 'APOSTAR', a.title);
      assert.equal(a.recommendation.stakePct, 0, a.title);
    }
});

test('fútbol: Poisson ajustado al 1X2 reproduce el mercado sin margen', () => {
  const a = BLA.analyzeMatch(read('futbol_rosario_river').matches[0], {});
  const [h, d, w] = a.model.p1x2Model;
  assert.ok(Math.abs(h + d + w - 1) < 1e-6);
  assert.ok(Math.abs(w - a.model.p1x2Market[2]) < 0.02);
  assert.equal(a.recommendation.action, 'NO APOSTAR');
  assert.ok(a.recommendation.minOddsForValue > 1.9);
  assert.ok(a.values.filter(v => v.special).every(v => v.blocked), 'OptionBet no se recomienda');
});

test('básquet: con reloj y cuotas pre-partido puede recomendar con stake acotado', () => {
  const m = byHome(read('ncaa_1'), 'Pepperdine');
  const a = BLA.analyzeMatch(m, { bankroll: 100000, elapsed: 34, pre: { home: 1.6, away: 2.4 } });
  assert.equal(a.recommendation.action, 'APOSTAR');
  assert.ok(a.recommendation.stakePct > 0 && a.recommendation.stakePct <= 0.025);
  assert.equal(a.recommendation.stakeAmount, Math.round(100000 * a.recommendation.stakePct));
});

test('frenos: ventaja absurda contra el mercado o cuota fuera de rango no entra', () => {
  const ni = byHome(read('ncaa_1'), 'Northern Iowa');
  const a = BLA.analyzeMatch(ni, { elapsed: 30 });
  assert.notEqual(a.recommendation.action, 'APOSTAR');
  assert.match(a.recommendation.text, /revisá los datos/);
  const sm = byHome(read('ncaa_1'), 'Saint Mary');
  const b = BLA.analyzeMatch(sm, { elapsed: 6, pre: { home: 1.08, away: 8 } });
  assert.notEqual(b.recommendation.action, 'APOSTAR');
});

test('primitivas: Shin, EV y Kelly', () => {
  const { probs, overround } = BLA.shin([1.9, 1.9]);
  assert.ok(Math.abs(probs[0] - 0.5) < 1e-6 && Math.abs(probs[0] + probs[1] - 1) < 1e-9);
  assert.ok(Math.abs(overround - (2 / 1.9 - 1)) < 1e-9);
  const fav = BLA.shin([1.25, 4.5]).probs; // Shin corrige el sesgo favorito–batacazo
  assert.ok(fav[0] > (1 / 1.25) / (1 / 1.25 + 1 / 4.5));
  assert.ok(Math.abs(BLA.evOf(0.55, 0, 2) - 0.1) < 1e-9);
  assert.ok(BLA.kelly(0.55, 0, 2, 0.25, 0.025) <= 0.025);
  assert.equal(BLA.kelly(0.4, 0, 2, 0.25, 0.025), 0);
});
