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
      assert.ok(a.report.length >= 11, a.title); // secciones dinámicas; la 2 va una por equipo
      assert.match(a.report[a.report.length - 1].title, /\d+\. Recomendación/);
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

test('NBA Nets vs Celtics: básquet con informe completo y recomendación honesta', () => {
  const d = require('./fixtures/nba_nets_celtics.tokens.json');
  const o = { width: d.width, height: d.height };
  const r = BLR.mergeResults(BLR.parseTokens(BLR.mergeTokenSets(d.rapidocr, d.tesseract), o), BLR.parseTokens(d.tesseractPre, o));
  const a = BLA.analyzeMatch(r.matches[0], { bankroll: 100000 });
  assert.equal(a.sport, 'basketball');
  assert.ok(a.report.some(s => /Marcha por período/.test(s.title)), 'sección de cuartos');
  assert.ok(a.report.some(s => /Lectura con y sin cuotas/.test(s.title)), 'sección con/sin cuotas');
  assert.ok(a.report.some(s => /Intangibles/.test(s.title)), 'sección intangibles');
  assert.ok(a.values.some(v => /o más/.test(v.selection)), 'analiza la escalera de puntos');
  // sin cuotas pre-partido no debería recomendar entrar (preserva bankroll)
  assert.notEqual(a.recommendation.action, 'APOSTAR');
  assert.equal(a.recommendation.stakePct, 0);
});

test('screen() es estricto: sin APOSTAR no hay señales; con una jugada de valor, sí', () => {
  const d = require('./fixtures/ncaa_1.tokens.json');
  const o = { width: d.width, height: d.height };
  const read = BLR.mergeResults(BLR.parseTokens(d.tesseract, o), BLR.parseTokens(d.tesseractPre, o));
  const plain = BLA.analyzeReading(read, { bankroll: 100000 });
  assert.equal(BLA.screen(plain).length, 0, 'sin info propia, ninguna señal');
  const pep = read.matches.find(m => m.home.name.startsWith('Pepperdine'));
  const strong = BLA.analyzeMatch(pep, { bankroll: 100000, elapsed: 34, pre: { home: 1.6, away: 2.4 } });
  const sig = BLA.screen([strong]);
  assert.equal(sig.length, 1);
  assert.equal(sig[0].selection, strong.recommendation.selection);
  assert.ok(sig[0].why.includes('Valor'));
});

test('exitSignal: cierra si la selección ya no está, mantiene si sigue con valor', () => {
  const d = require('./fixtures/nba_nets_celtics.tokens.json');
  const o = { width: d.width, height: d.height };
  const r = BLR.mergeResults(BLR.parseTokens(BLR.mergeTokenSets(d.rapidocr, d.tesseract), o), BLR.parseTokens(d.tesseractPre, o));
  const cur = BLA.analyzeMatch(r.matches[0], { bankroll: 100000 });
  const v = cur.values.find(x => /o más/.test(x.selection));
  assert.equal(BLA.exitSignal({ key: 'zzz', selection: 'no existe', odds: 2 }, cur).signal, 'cerrar');
  const keep = BLA.exitSignal({ key: v.key, selection: v.selection, odds: 2.2, pModel: 0.5 }, cur);
  assert.ok(['mantener', 'tomar_ganancia'].includes(keep.signal));
});
