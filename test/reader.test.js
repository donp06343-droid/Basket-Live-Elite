// Pruebas del lector de capturas (public/reader.js) con las 3 capturas de test/fixtures.
// Los tokens OCR están guardados en *.tokens.json (Tesseract original, Tesseract preprocesado
// y RapidOCR = modelos PP-OCR en ONNX), así las pruebas no dependen de instalar ningún OCR.
const test = require('node:test');
const assert = require('node:assert/strict');
const BLR = require('../public/reader.js');

const fx = name => require(`./fixtures/${name}.tokens.json`);
const opts = d => ({ width: d.width, height: d.height });
/** Igual que el navegador: dos pasadas de Tesseract fusionadas. */
const browserReading = d => BLR.mergeResults(BLR.parseTokens(d.tesseract, opts(d)), BLR.parseTokens(d.tesseractPre, opts(d)));
/** Igual que el servicio: PP-OCR (RapidOCR/Paddle) + Tesseract a nivel token. */
const serviceReading = d => BLR.parseTokens(BLR.mergeTokenSets(d.rapidocr, d.tesseract), opts(d));
const byHome = (r, prefix) => r.matches.find(m => m.home.name.startsWith(prefix));
const odds = mk => mk.selections.map(s => s.odds);

test('fútbol (detalle): Rosario Central vs River, 1X2, doble oportunidad y especiales', () => {
  for (const r of [browserReading(fx('futbol_rosario_river')), serviceReading(fx('futbol_rosario_river'))]) {
    assert.equal(r.layout, 'detail');
    assert.equal(r.matches.length, 1);
    const m = r.matches[0];
    assert.equal(m.sport, 'soccer');
    assert.equal(m.home.name, 'Rosario Central');
    assert.match(m.away.name, /^River Plate/);
    assert.equal(m.status, 'prematch');
    assert.match(m.league || r.league || '', /Liga Profesional/);
    const x12 = m.markets.find(k => k.type === '1x2');
    assert.deepEqual(odds(x12), [4.81, 3.25, 1.9]);
    assert.deepEqual(x12.selections.map(s => s.key), ['home', 'draw', 'away']);
    const dc = m.markets.find(k => k.type === 'double_chance');
    assert.deepEqual(odds(dc), [1.888, 1.33, 1.175]);
    const sp = m.markets.find(k => k.special);
    assert.ok(sp, 'mercado especial (OptionBet) marcado como especial');
  }
});

test('NCAA lista 1: lee los 9 partidos con marcador y cuotas', () => {
  for (const r of [browserReading(fx('ncaa_1')), serviceReading(fx('ncaa_1'))]) {
    assert.equal(r.layout, 'list');
    assert.equal(r.matches.length, 9);
    const exp = [
      ['Pepperdine', 49, 54, [2.696, 1.43]], ['Rutgers', 49, 60, [10.3, 1.03]], ['San Diego', 6, 5, [1.42, 2.74]],
      ['Saint Mary', 4, 11, [1.025, 10.5]], ['Tennessee Tech', 75, 73, [1.295, 3.375]], ['UC Davis', 23, 23, [1.7, 2.075]],
      ['Florida', 0, 0, [1.595, 2.256]], ['Air Force', 24, 31, [2.275, 1.585]]
    ];
    for (const [h, sh, sa, o] of exp) {
      const m = byHome(r, h);
      assert.ok(m, `falta ${h}`);
      assert.deepEqual(m.score, { home: sh, away: sa }, h);
      assert.equal(m.sport, 'basketball');
      const ml = m.markets.find(k => k.type === 'moneyline');
      assert.deepEqual(odds(ml), o, h);
      assert.deepEqual(m.format && [m.format.periods, m.format.periodLength], [2, 20], h);
    }
    const ni = byHome(r, 'Northern Iowa');
    assert.deepEqual(ni.score, { home: 36, away: 53 });
    const tot = ni.markets.find(k => k.type === 'total');
    assert.equal(tot.line, 136.5);
    assert.deepEqual(tot.selections.map(s => [s.key, s.odds]), [['over', 1.95], ['under', 1.795]]);
  }
  // la flecha ▲ de cuota en alza solo la "ve" Tesseract (la lee como un 4 pegado)
  assert.equal(byHome(browserReading(fx('ncaa_1')), 'Air Force').markets[0].selections[0].trend, 'up');
});

test('NCAA lista 2: lee los 10 partidos (incluye Louisville y Oklahoma)', () => {
  for (const r of [browserReading(fx('ncaa_2')), serviceReading(fx('ncaa_2'))]) {
    assert.equal(r.matches.length, 10);
    assert.deepEqual(byHome(r, 'Louisville').score, { home: 23, away: 27 });
    assert.deepEqual(odds(byHome(r, 'Louisville').markets[0]), [1.784, 1.968]);
    assert.deepEqual(byHome(r, 'Oklahoma').score, { home: 21, away: 20 });
    assert.deepEqual(odds(byHome(r, 'Oklahoma').markets[0]), [1.465, 2.58]);
    assert.equal(byHome(r, 'Oklahoma').away.name, 'Syracuse Orange');
  }
});

test('salida tipada y estable (schema)', () => {
  const r = browserReading(fx('ncaa_1'));
  assert.equal(typeof r.version, 'string');
  for (const m of r.matches) {
    assert.match(m.id, /^m\d+$/);
    assert.equal(typeof m.home.name, 'string');
    assert.equal(typeof m.home.truncated, 'boolean');
    assert.ok(m.clock && 'period' in m.clock && 'clock' in m.clock);
    assert.ok(Array.isArray(m.markets) && Array.isArray(m.warnings));
    for (const k of m.markets) for (const s of k.selections) assert.ok(Number.isFinite(s.odds) && s.odds > 1);
  }
  assert.equal(byHome(r, 'Rutgers').home.truncated, true);
});

test('parseOdds y etiquetas: no confunde líneas ni pestañas con cuotas', () => {
  assert.equal(BLR.parseOdds('(136.5)'), null);
  assert.equal(BLR.parseOdds('1.ª'), null);
  assert.equal(BLR.parseOdds('1.795').odds, 1.795);
  const up = BLR.parseOdds('42.275');
  assert.equal(up.odds, 2.275); assert.equal(up.trend, 'up');
});

test('normalizeResult: JSON de un VLM queda con los mismos tipos', () => {
  const r = BLR.normalizeResult({ matches: [{ sport: 'basketball', home: 'Kansas', away: { name: 'Iowa' }, score: { home: '50', away: 41 },
    markets: [{ name: 'Ganador', type: 'moneyline', selections: [{ label: '1', odds: '1.50' }, { label: '2', odds: 2.6 }] }] }] });
  const m = r.matches[0];
  assert.deepEqual(m.score, { home: 50, away: 41 });
  assert.equal(m.home.name, 'Kansas');
  assert.deepEqual(m.markets[0].selections.map(s => s.odds), [1.5, 2.6]);
});

test('toLegacyInputs: mitades NCAA pasan al formulario clásico de 4 períodos', () => {
  const m = byHome(browserReading(fx('ncaa_1')), 'Northern Iowa');
  const L = BLR.toLegacyInputs(m);
  assert.equal(L.ptsA, 36); assert.equal(L.ptsB, 53);
  assert.equal(L.periodLength, 10);
  assert.equal(L.period, '3');
  assert.equal(L.lineTotal, 136.5); assert.equal(L.oddsOver, 1.95); assert.equal(L.oddsUnder, 1.795);
});

test('NBA (detalle, estilo 1xBet): Nets vs Celtics con reloj, cuartos y escalera de puntos', () => {
  const d = fx('nba_nets_celtics');
  // Lectura de producción: servicio PP-OCR + pasada preprocesada del navegador (como la app).
  const r = BLR.mergeResults(serviceReading(d), BLR.parseTokens(d.tesseractPre, opts(d)));
  assert.equal(r.layout, 'detail');
  assert.equal(r.matches.length, 1);
  const m = r.matches[0];
  assert.equal(m.sport, 'basketball'); // no confundir el "1X2" con fútbol
  assert.equal(m.home.name, 'Brooklyn Nets');
  assert.equal(m.away.name, 'Boston Celtics');
  assert.deepEqual(m.score, { home: 64, away: 58 });
  assert.equal(m.clock.period, 3);
  assert.equal(m.clock.elapsed, 28.9); // "time elapsed 28:54" es el reloj, no un segundo partido
  assert.deepEqual(m.periodScores, [[29, 23], [26, 24], [9, 11]]);
  assert.deepEqual(m.format, { periods: 4, periodLength: 12, label: '4x12' });
  const ml = m.markets.find(k => k.type === 'moneyline');
  assert.ok(ml && ml.selections.find(s => s.key === 'home') && ml.selections.find(s => s.key === 'away'));
  const tt = m.markets.find(k => k.type === 'team_total');
  assert.ok(tt, 'escalera "Equipo 2 anotará N puntos"');
  assert.equal(tt.team, 'away');
  assert.ok(tt.selections.some(s => s.line != null), 'la escalera trae líneas de puntos');
  // la pasada de navegador sola (siempre disponible) igual reconoce el partido y el marcador
  const br = browserReading(d);
  assert.equal(br.matches[0].sport, 'basketball');
  assert.deepEqual(br.matches[0].score, { home: 64, away: 58 });
});

test('NBA: la pasada de servicio (PP-OCR + Tesseract) también encuentra el partido', () => {
  const d = fx('nba_nets_celtics');
  const r = serviceReading(d);
  assert.equal(r.matches.length, 1);
  assert.equal(r.matches[0].sport, 'basketball');
  assert.deepEqual(r.matches[0].score, { home: 64, away: 58 });
});
