/* Basket Live Elite — Lector estructurado de capturas (Image Reader) v1.0
 *
 * Convierte los tokens de cualquier motor OCR (PaddleOCR / PP-StructureV3, Tesseract.js,
 * o la salida JSON de un VLM tipo Qwen-VL) en un JSON limpio y tipado, listo para el
 * motor de predicción (public/analysis.js).
 *
 * Es "layout-aware": no lee el texto como una tira, usa la geometría (bbox) de cada token
 * para reconstruir tarjetas de partidos, columnas, filas de etiquetas (G1/X/G2, Más de…)
 * y las cuotas que están debajo de cada etiqueta.
 *
 * Soporta dos diseños de pantalla:
 *   - "list":   lista de partidos en vivo (varias tarjetas por captura, 1 o 2 columnas).
 *   - "detail": pantalla de un evento (equipos con VS o marcador + bloques de mercados).
 *
 * Entrada:  tokens = [{ text, conf (0-1 o 0-100), bbox: { x0, y0, x1, y1 } }]
 * Salida:   ver READER_SCHEMA más abajo.
 *
 * Navegador: window.BLR · Node: module.exports (mismo patrón que model.js).
 * Sin dependencias.
 */
(function (root) {
  'use strict';

  const VERSION = '1.1';

  /** Esquema de salida (documentación viva; también lo usa normalizeResult). */
  const READER_SCHEMA = {
    version: 'string',
    layout: "'list' | 'detail' | 'unknown'",
    engine: 'string (paddleocr | pp-structurev3 | tesseract | vlm | manual)',
    image: '{ width, height }',
    league: 'string | null',
    sport: "'basketball' | 'soccer' | 'tennis' | 'unknown'",
    matches: [{
      id: 'string', sport: 'string', league: 'string | null',
      status: "'live' | 'prematch' | 'finished' | 'unknown'",
      home: '{ name, truncated }', away: '{ name, truncated }',
      score: '{ home, away } | null',
      clock: '{ period, periodLabel, clock, minute, elapsed (min jugados, si la app lo muestra), halftime } (campos null si la captura no los muestra)',
      periodScores: '[[local, visitante], …] por período (p. ej. "(29-23, 26-24, 9-11)") | null',
      format: '{ periods, periodLength, label } | null',
      startTime: 'string ISO local | null',
      markets: [{ type: "'moneyline'|'1x2'|'double_chance'|'total'|'team_total'|'spread'|'btts'|'other'", name: 'string',
        team: "'home'|'away' (solo team_total)", regulation: 'boolean (1X2 sin prórroga)',
        line: 'number | null', special: 'boolean', selections: [{ key: 'home|away|draw|over|under|1X|12|X2|yes|no|other', label: 'string', odds: 'number', trend: "'up'|'down'|null", line: 'number?', atLeast: 'boolean? (línea "N o más")', locked: 'boolean? (cuota suspendida)' }] }],
      confidence: 'number 0-1', warnings: ['string']
    }],
    warnings: ['string']
  };

  // ---------------------------------------------------------------- utilidades
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  const median = arr => { if (!arr.length) return 0; const s = [...arr].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const cx = t => (t.bbox.x0 + t.bbox.x1) / 2;
  const cy = t => (t.bbox.y0 + t.bbox.y1) / 2;
  const th = t => Math.max(1, t.bbox.y1 - t.bbox.y0);
  const stripAccents = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '');
  const lower = s => stripAccents(s).toLowerCase();
  const letters = s => (String(s).match(/[A-Za-zÀ-ÿ]/g) || []).length;

  /** Normaliza tokens de cualquier motor a { text, conf(0-1), bbox{x0,y0,x1,y1} }. */
  function normalizeTokens(tokens) {
    const out = [];
    for (const t of tokens || []) {
      if (!t || t.text == null) continue;
      const text = String(t.text).replace(/ /g, ' ').trim();
      if (!text) continue;
      let b = t.bbox || t.box || null;
      if (Array.isArray(b)) {
        // [x0,y0,x1,y1] o polígono [[x,y],…]
        if (Array.isArray(b[0])) { const xs = b.map(p => p[0]), ys = b.map(p => p[1]); b = { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) }; }
        else b = { x0: b[0], y0: b[1], x1: b[2], y1: b[3] };
      }
      if (!b || ![b.x0, b.y0, b.x1, b.y1].every(Number.isFinite)) continue;
      let conf = Number(t.conf != null ? t.conf : t.confidence != null ? t.confidence : t.score);
      if (!Number.isFinite(conf)) conf = 0.8;
      if (conf > 1) conf /= 100;
      out.push({ text, conf: clamp(conf, 0, 1), bbox: { x0: +b.x0, y0: +b.y0, x1: +b.x1, y1: +b.y1 } });
    }
    return out;
  }

  /**
   * Algunos motores (PaddleOCR) devuelven frases enteras como un token: "49 : 54",
   * "Más de (136.5)" o "G1 1.784". Separamos lo que el parser necesita como unidades
   * (marcadores y cuotas), repartiendo el bbox en proporción a los caracteres.
   */
  function splitCompound(tokens) {
    const out = [];
    for (const t of tokens) {
      const parts = t.text.split(/\s+/);
      const hasScore = /^\d{1,3}\s*[:]\s*\d{1,3}$/.test(t.text);
      const oddsInside = parts.length > 1 && parts.some(p => parseOdds(p) != null) && !/[()]/.test(t.text);
      if (hasScore || !oddsInside) { out.push(t); continue; }
      const total = t.text.length, w = t.bbox.x1 - t.bbox.x0;
      let pos = 0;
      for (const p of parts) {
        const start = t.text.indexOf(p, pos); pos = start + p.length;
        out.push({ text: p, conf: t.conf, bbox: { x0: t.bbox.x0 + w * start / total, x1: t.bbox.x0 + w * pos / total, y0: t.bbox.y0, y1: t.bbox.y1 } });
      }
    }
    return out;
  }

  /**
   * Interpreta un token como cuota decimal. Devuelve { odds, trend } o null.
   * Acepta coma o punto decimal y flechas ▲▼ pegadas. Corrige el error típico de OCR
   * que lee la flecha ▲ como un "4" delante de la cuota (p. ej. "42.275" → 2.275 ▲).
   */
  function parseOdds(text) {
    let s = String(text).trim();
    let trend = null;
    if (/[()%]/.test(s)) return null; // "(136.5)" es una línea, no una cuota; "39%" es batería
    if (/^[▲△↑]/.test(s)) { trend = 'up'; s = s.slice(1); }
    else if (/^[▼▽↓]/.test(s)) { trend = 'down'; s = s.slice(1); }
    s = s.replace(/^[^\d]+/, '').replace(/[^\d.,]+$/, '');
    const m = s.match(/^(\d{1,3})[.,](\d{1,3})$/);
    if (!m) return null;
    let v = parseFloat(m[1] + '.' + m[2]);
    if (v >= 20 && m[2].length === 3 && m[1].length === 2) {
      // "42.275" → flecha + 2.275 (las cuotas ≥ 20 casi nunca se muestran con 3 decimales)
      const alt = parseFloat(m[1].slice(1) + '.' + m[2]);
      if (alt >= 1.01) { v = alt; trend = trend || (m[1][0] === '4' ? 'up' : null); }
    }
    if (!(v >= 1.01 && v <= 1000)) return null;
    return { odds: Math.round(v * 1000) / 1000, trend };
  }

  /** Agrupa tokens en renglones por solapamiento vertical. */
  function groupLines(tokens) {
    const sorted = [...tokens].sort((a, b) => cy(a) - cy(b));
    const lines = [];
    for (const t of sorted) {
      const h = th(t);
      let best = null;
      for (const l of lines) {
        if (Math.abs(l.cy - cy(t)) <= Math.max(h, l.h) * 0.55) { best = l; break; }
      }
      if (best) { best.tokens.push(t); best.cy = (best.cy * (best.tokens.length - 1) + cy(t)) / best.tokens.length; best.h = Math.max(best.h, h); }
      else lines.push({ tokens: [t], cy: cy(t), h });
    }
    for (const l of lines) {
      l.tokens.sort((a, b) => a.bbox.x0 - b.bbox.x0);
      l.text = l.tokens.map(t => t.text).join(' ');
      l.x0 = Math.min(...l.tokens.map(t => t.bbox.x0)); l.x1 = Math.max(...l.tokens.map(t => t.bbox.x1));
      l.y0 = Math.min(...l.tokens.map(t => t.bbox.y0)); l.y1 = Math.max(...l.tokens.map(t => t.bbox.y1));
    }
    return lines.sort((a, b) => a.cy - b.cy);
  }

  // ------------------------------------------------------------ etiquetas
  /** Etiqueta de selección → { key, line }. Tolera los errores típicos de OCR (61/62 por G1/G2). */
  function parseLabel(text) {
    const raw = String(text).trim();
    const s = lower(raw).replace(/\s+/g, ' ');
    let m;
    if (/^[g6][1il|]$/.test(s) || /^(w1|1|local|home)$/.test(s)) return { key: 'home' };
    if (/^[g6]2$/.test(s) || /^(w2|2|visitante|away)$/.test(s)) return { key: 'away' };
    if (/^(x|empate|draw)$/.test(s)) return { key: 'draw' };
    if (/^(1x|x1)$/.test(s)) return { key: '1X' };
    if (/^12$/.test(s)) return { key: '12' };
    if (/^(2x|x2)$/.test(s)) return { key: 'X2' };
    if (/^(si|yes)$/.test(s)) return { key: 'yes' };
    if (/^no$/.test(s)) return { key: 'no' };
    // escalera de puntos de un equipo: "(102) puntos o más - Sí" / "… - No"
    if ((m = s.match(/^\(?\s*(\d{1,3}(?:[.,]\d)?)\s*\)?\s*(?:puntos|pts|goles)?\s*o\s*mas\s*[-–:]?\s*(si|no)$/))) return { key: m[2] === 'si' ? 'over' : 'under', line: parseFloat(m[1].replace(',', '.')), atLeast: true };
    if ((m = s.match(/^(mas de|mas|over|o)\s*\(?\s*([\d.,]+)\s*\)?$/))) return { key: 'over', line: parseFloat(m[2].replace(',', '.')) };
    if ((m = s.match(/^(menos de|menos|under|u)\s*\(?\s*([\d.,]+)\s*\)?$/))) return { key: 'under', line: parseFloat(m[2].replace(',', '.')) };
    if ((m = s.match(/^([gw]?[12])\s*\(\s*([+-]?[\d.,]+)\s*\)$/))) return { key: /2/.test(m[1]) ? 'away' : 'home', line: parseFloat(m[2].replace(',', '.')) };
    return null;
  }

  /** Tipo de mercado a partir del título. */
  function marketTypeFromTitle(title) {
    const s = lower(title).replace(/([a-z])(del|de)(equipo|oportunidad)/g, '$1 $2 $3').replace(/(doble)(oportunidad)/, '$1 $2').replace(/(ambos)(equipos)/, '$1 $2');
    const special = /optionbet|especial|boost|super ?cuota/.test(s);
    if (/doble oportunidad|double chance/.test(s)) return { type: 'double_chance', special };
    if (/ambos equipos|both teams|btts/.test(s)) return { type: 'btts', special };
    if (/h[a]ndicap|spread|linea de puntos/.test(s)) return { type: 'spread', special };
    if (/equipo\s*[12]\s*anotara|anotara n puntos|puntos del equipo|team total|total del equipo|total de [a-z]+ (local|visitante)/.test(s)) {
      const tm = s.match(/equipo\s*([12])/);
      return { type: 'team_total', special, team: tm ? (tm[1] === '1' ? 'home' : 'away') : (/visitante/.test(s) ? 'away' : /local/.test(s) ? 'home' : null) };
    }
    if (/^1x2|resultado final|match result/.test(s.trim())) return { type: '1x2', special, regulation: /reglamentario|tiempo regular|regular time|sin prorroga/.test(s) };
    if (/total|mas\/menos|over|under|puntos totales/.test(s)) return { type: 'total', special };
    if (/victorias|ganador|moneyline|money line|to win|ganar el partido|resultado/.test(s)) return { type: 'moneyline', special };
    return { type: 'other', special };
  }

  const MARKET_TITLE_RE = /victorias del equipo|ganador|moneyline|money line|^total|h[aá]ndicap|^1x2|doble oportunidad|ambos equipos|resultado|spread|equipo\s*[12]\s*anotar|anotar[aá] n puntos|team total/i;
  /** Título de mercado, tolerando motores que pegan las palabras ("Victoriasdelequipo"). */
  const isMarketTitle = text => MARKET_TITLE_RE.test(text) || /victoriasdelequipo|dobleoportunidad|ambosequipos|^total|^handicap|equipo[12]anotara/.test(lower(text).replace(/\s+/g, ''));

  /** Detecta deporte con pistas de texto + magnitud de los marcadores. */
  function detectSport(allText, scores) {
    const s = lower(allText);
    // El básquet también usa "1X2" y "ganador", así que sus pistas propias van primero.
    if (/baloncesto|basquet|basket|\bnba\b|\bncaa\b|euroliga|euroleague|\bacb\b|liga nacional|[24]\s*x\s*(10|12|20)(?!\d)|cuarto|quarter|prorroga|anotara\s*n?\s*puntos|puntos o mas/.test(s)) return 'basketball';
    if (/futbol|f[uú]tbol|soccer|liga profesional|premier league|laliga|serie a|bundesliga|champions|libertadores|doble oportunidad|ambos equipos anotar|goles|corner|tarjeta/.test(s)) return 'soccer';
    if (/tenis|tennis|\bset\b|aces?\b/.test(s)) return 'tennis';
    if (scores.some(([a, b]) => a + b > 20)) return 'basketball'; // marcadores altos → casi siempre básquet
    if (/\b1x2\b|resultado final/.test(s)) return 'soccer'; // 1X2 sin otras pistas: por defecto fútbol
    return 'unknown';
  }

  /** Formato de juego "2x20", "4x10", "4x12" y período actual "…incluida, 2 …". */
  function parseFormatAndPeriod(text) {
    const s = lower(text).replace(/direct0/g, 'directo ').replace(/prorroga/g, ' prorroga');
    const out = { format: null, period: null, live: /en directo|en vivo|live|directo/.test(s) };
    const f = s.match(/(?<!\d)([24])\s*x\s*(10|12|20|45)(?!\d)/);
    if (f) out.format = { periods: +f[1], periodLength: +f[2], label: `${f[1]}x${f[2]}` };
    const p = s.match(/incluida[,.]?\s*([1-4])\b/) || s.match(/\b([1-4])\s*\.?\s*(?:er|do|ro|to|º|ª|°)?\s*(?:mitad|tiempo|cuarto|periodo|half|quarter|qtr)\b/) || s.match(/\bq\s*([1-4])\b/);
    if (p) out.period = +p[1];
    if (/\b(ot|prorroga en juego|tiempo extra)\b/.test(s) && !/prorroga incluida/.test(s)) out.period = out.period || 5;
    if (/descanso|half ?time|\bht\b|entretiempo/.test(s)) out.halftime = true;
    if (/finalizado|final\b|\bft\b|terminado/.test(s)) out.finished = true;
    return out;
  }

  /** Reloj visible: "05:12", "12'", "67′". Ignora la hora del sistema (fila superior). */
  function parseClock(text) {
    const m = String(text).match(/\b([0-5]?\d):([0-5]\d)\b/);
    if (m) return { clock: `${m[1].padStart(2, '0')}:${m[2]}`, minute: null };
    const mm = String(text).match(/\b(\d{1,3})\s*['′’]/);
    if (mm) return { clock: null, minute: +mm[1] };
    return null;
  }

  // --------------------------------------------------- detección de anclas
  /** Busca marcadores "49 : 54" (3 tokens, 2 tokens o 1 token "0:0"). */
  function findScoreAnchors(lines) {
    const anchors = [];
    for (const l of lines) {
      const tk = l.tokens;
      for (let i = 0; i < tk.length; i++) {
        const t = tk[i];
        const one = t.text.match(/^(\d{1,3})\s*[:]\s*(\d{1,3})$/);
        if (one) { anchors.push(mkAnchor([t], +one[1], +one[2])); continue; }
        // a ":" b  |  "a:" b  |  a ":b"
        const a = tk[i], c = tk[i + 1], b = tk[i + 2];
        if (/^\d{1,3}$/.test(a.text) && c && c.text === ':' && b && /^\d{1,3}$/.test(b.text) && gapOk(a, c) && gapOk(c, b)) {
          anchors.push(mkAnchor([a, c, b], +a.text, +b.text)); i += 2; continue;
        }
        const m1 = a.text.match(/^(\d{1,3}):$/), m2 = c && c.text.match(/^:(\d{1,3})$/);
        if (m1 && c && /^\d{1,3}$/.test(c.text) && gapOk(a, c)) { anchors.push(mkAnchor([a, c], +m1[1], +c.text)); i += 1; continue; }
        if (/^\d{1,3}$/.test(a.text) && m2 && gapOk(a, c)) { anchors.push(mkAnchor([a, c], +a.text, +m2[1])); i += 1; continue; }
        // marcador en dos cajas sin ":" visible para el OCR ("21" "20"), típico de PaddleOCR
        if (/^\d{1,3}$/.test(a.text) && c && /^\d{1,3}$/.test(c.text) && a.conf >= 0.8 && c.conf >= 0.8 &&
            c.bbox.x0 - a.bbox.x1 > 0 && c.bbox.x0 - a.bbox.x1 < th(a) * 2.5 && !tk.some(t => t !== a && t !== c && /^\d{1,3}$/.test(t.text) && t.conf >= 0.8 && Math.min(Math.abs(t.bbox.x0 - c.bbox.x1), Math.abs(a.bbox.x0 - t.bbox.x1)) < th(a) * 3)) {
          anchors.push(mkAnchor([a, c], +a.text, +c.text)); i += 1; continue;
        }
      }
    }
    // descartar la hora del sistema en la barra de estado (arriba de todo, sin equipos alrededor)
    return anchors.filter(a => !(a.home <= 23 && a.away <= 59 && a.bbox.y0 < 60 && a.tokens.length === 1));
    function gapOk(p, q) { return q.bbox.x0 - p.bbox.x1 < Math.max(th(p), th(q)) * 2.2; }
    function mkAnchor(toks, home, away) {
      const bbox = { x0: Math.min(...toks.map(t => t.bbox.x0)), y0: Math.min(...toks.map(t => t.bbox.y0)), x1: Math.max(...toks.map(t => t.bbox.x1)), y1: Math.max(...toks.map(t => t.bbox.y1)) };
      return { kind: 'score', home, away, bbox, tokens: toks, conf: Math.min(...toks.map(t => t.conf)) };
    }
  }

  function findVsAnchor(lines) {
    for (const l of lines) for (const t of l.tokens) if (/^v\.?s\.?$/i.test(t.text)) return { kind: 'vs', bbox: t.bbox, tokens: [t], conf: t.conf };
    return null;
  }

  // ---------------------------------------------------------- nombres
  const NAME_NOISE = /^(en directo|directo|en vivo|live|victorias del equipo|national|collegiate|athleti)/i;
  function teamNameFrom(tokens) {
    const isTrunc = t => /(\.\.\.|…)$/.test(t.text) && letters(t.text) >= 1;
    const good = tokens.filter(t => isTrunc(t) ||
      (letters(t.text) >= 2 && !(t.conf < 0.45 && t.text.length <= 3) && !NAME_NOISE.test(t.text) && parseOdds(t.text) == null) ||
      (/^[a-zà-ÿ]$/.test(t.text) && t.conf >= 0.8)); // "Pepperdin|e Waves": letra suelta del corte de renglón
    if (!good.length || !good.some(t => letters(t.text) >= 2)) return null;
    const lines = groupLines(good).map(l => l.text);
    let name = lines.join(' ').replace(/\s+/g, ' ').trim();
    // motores que pegan palabras ("SanDiego", "UCDavis", "eWaves") → separar por mayúsculas
    name = name.replace(/([a-zà-ÿ])([A-ZÀ-Ý])/g, '$1 $2').replace(/([A-Z]{2,})([A-Z][a-zà-ÿ])/g, '$1 $2');
    // "Pepperdin e Waves": la app corta palabras con salto de renglón
    name = name.replace(/\b([A-Za-zÀ-ÿ]{4,}) ([a-zà-ÿ]{1,3}) ([A-Z])/g, (m0, a, b, c) => `${a}${b} ${c}`);
    // confusión l/I del OCR al inicio de palabra en nombres propios ("lowa" → "Iowa")
    name = name.replace(/(^|\s)l([a-zà-ÿ]{2,})/g, (m0, sp, rest) => `${sp}I${rest}`);
    const truncated = /(\.\.\.|…|\.\.)$/.test(name) || /\.\.\.|…/.test(name);
    name = name.replace(/\s*(\.\.\.|…|\.\.)\s*$/, '').replace(/[|"“”]/g, '').trim();
    return name ? { name, truncated } : null;
  }

  // ---------------------------------------------------------- mercados
  /**
   * Arma los mercados de una región: empareja cada cuota con la etiqueta que tiene encima
   * (misma celda) y cada fila de cuotas con el título de mercado más cercano por arriba.
   */
  function extractMarkets(tokens, opts) {
    opts = opts || {};
    const unit = opts.unit || 20;
    const oddsToks = [], other = [];
    for (const t of tokens) {
      const o = parseOdds(t.text);
      const glued = o && tokens.some(u => u !== t && Math.abs(cy(u) - cy(t)) < th(t) * 0.5 && u.bbox.x0 >= t.bbox.x1 - 2 && u.bbox.x0 - t.bbox.x1 < th(t) * 1.2 && letters(u.text) >= 3);
      if (o && !glued) oddsToks.push({ ...t, ...o }); else other.push(t);
    }
    // cuotas enteras ("12", "17"): solo si justo arriba hay una etiqueta de selección legible
    for (const t of [...other]) {
      if (!/^\d{1,3}$/.test(t.text) || +t.text < 2) continue;
      const above = other.filter(u => u !== t && u.bbox.y1 <= t.bbox.y0 + unit * 0.2 && t.bbox.y0 - u.bbox.y1 < unit * 2.2 && Math.abs(cx(u) - cx(t)) < unit * 6);
      const nearestY = above.length ? Math.max(...above.map(u => u.bbox.y1)) : null;
      const lab = above.filter(u => Math.abs(u.bbox.y1 - nearestY) < unit * 0.8).sort((a, b) => a.bbox.x0 - b.bbox.x0);
      if (lab.length && parseLabel(lab.map(u => u.text).join(' '))) { other.splice(other.indexOf(t), 1); oddsToks.push({ ...t, odds: +t.text, trend: null }); }
    }
    // flecha ▼ que el OCR lee como "y"/"v" suelta a la izquierda de la cuota; candado → suspendida
    for (const o of oddsToks) {
      const left = other.find(u => Math.abs(cy(u) - cy(o)) < th(o) * 0.6 && u.bbox.x1 <= o.bbox.x0 + 2 && o.bbox.x0 - u.bbox.x1 < unit * 0.9);
      if (left && /^[yvV▼]$/.test(left.text) && !o.trend) o.trend = 'down';
      if (left && /^[a▲4]$/.test(left.text) && !o.trend) o.trend = 'up';
      if (left && /^[🔒&@8B]$/.test(left.text) && o.odds <= 1.02) o.locked = true;
      if (o.odds <= 1.011) o.locked = true; // 1.01: la casa la muestra como suspendida o sin valor real
    }
    const lines = groupLines(other);
    const used = new Set();
    // 1) etiqueta de cada cuota: tokens justo arriba con solapamiento horizontal
    const cells = oddsToks.map(o => {
      const cand = other.filter(t => t.bbox.y1 <= o.bbox.y0 + unit * 0.2 && o.bbox.y0 - t.bbox.y1 < unit * 2.2 &&
        Math.abs(cx(t) - cx(o)) < Math.max(unit * 4.5, (o.bbox.x1 - o.bbox.x0) * 2.2));
      // quedarnos con el renglón más cercano
      const nearestY = cand.length ? Math.max(...cand.map(t => t.bbox.y1)) : null;
      let lab = cand.filter(t => nearestY != null && Math.abs(t.bbox.y1 - nearestY) < unit * 0.8).sort((a, b) => a.bbox.x0 - b.bbox.x0);
      // no robar etiquetas de la celda vecina: cortar por huecos grandes respecto de la cuota
      lab = lab.filter(t => Math.abs(cx(t) - cx(o)) < unit * 6 && /[A-Za-z0-9]/.test(t.text));
      const text = lab.map(t => t.text).join(' ');
      const parsed = parseLabel(text) || (lab.length === 1 ? null : parseLabel(lab.map(t => t.text).join('')));
      if (parsed || (text && !isMarketTitle(text) && lab.length && letters(text) <= 12 && text.length <= 18)) lab.forEach(t => used.add(t));
      return { o, label: parsed ? text : (lab.length && text.length <= 18 && !isMarketTitle(text) ? text : ''), parsed, top: lab.length ? Math.min(...lab.map(t => t.bbox.y0)) : o.bbox.y0 };
    });
    // 2) títulos de mercado: renglones sin cuotas que no son etiquetas
    lines.forEach(l => { l.title = l.text.replace(/^[|Iıl!¦:]+\s+/, '').trim(); });
    const titleLines = lines.filter(l => !l.tokens.some(t => used.has(t)) && (/^1x2/i.test(l.title) || (letters(l.title) >= 2 && (isMarketTitle(l.title) || opts.anyTitle))));
    // 3) agrupar celdas por título más cercano arriba
    const groups = new Map();
    for (const c of cells.sort((a, b) => a.o.bbox.y0 - b.o.bbox.y0 || a.o.bbox.x0 - b.o.bbox.x0)) {
      let title = null;
      for (const l of titleLines) if (l.y1 <= c.top + unit * 0.3) title = l; // el último que queda por arriba
      if (!title && opts.requireTitle && titleLines.length) continue; // cuotas sueltas arriba del primer mercado (pestañas)
      const key = title ? title.cy : -1;
      if (!groups.has(key)) groups.set(key, { title, cells: [] });
      groups.get(key).cells.push(c);
    }
    const markets = [];
    for (const g of groups.values()) {
      // quitar contadores "(18)" e íconos al final que el OCR lee como letras sueltas ("O N N")
      const name = g.title ? g.title.title.replace(/(\s+([A-Z]|[^A-Za-z0-9À-ÿ()]+))+\s*$/, '').replace(/\s*\(\d+\)\s*$/, '').trim() : (opts.defaultTitle || 'Mercado');
      let { type, special, team, regulation } = marketTypeFromTitle(name);
      if (type === 'other' && opts.defaultType) type = opts.defaultType;
      const sameRow = (a, b) => Math.abs(cy(a.o) - cy(b.o)) < unit * 0.7;
      const cellsSorted = g.cells.sort((a, b) => sameRow(a, b) ? a.o.bbox.x0 - b.o.bbox.x0 : a.o.bbox.y0 - b.o.bbox.y0);
      const selections = cellsSorted.map((c, i) => {
        let key = c.parsed ? c.parsed.key : null;
        // etiquetas faltantes (texto gris que el OCR no ve): inferir por tipo y posición
        if (!key) {
          const n = cellsSorted.length;
          if (type === 'moneyline' && n === 2) key = i === 0 ? 'home' : 'away';
          else if (type === '1x2' && n === 3) key = ['home', 'draw', 'away'][i];
          else if (type === 'double_chance' && n === 3) key = ['1X', '12', 'X2'][i];
          else key = 'other';
        }
        if (type === 'double_chance' && (key === 'home' || key === 'away')) key = key === 'home' ? '1X' : 'X2';
        if (type === 'double_chance' && /^12$/.test(c.label.trim())) key = '12';
        const ocrNoise = /^[6G][1-2il|]$/.test(c.label.trim()) || !c.label;
      const sel = { key, label: ocrNoise ? defaultLabel(key) : c.label, odds: c.o.odds, trend: c.o.trend || null, conf: Math.round(c.o.conf * 100) / 100 };
        if (c.parsed && c.parsed.line != null) sel.line = c.parsed.line;
        if (c.parsed && c.parsed.atLeast) sel.atLeast = true;
        if (c.o.locked) sel.locked = true;
        return sel;
      });
      const lines = [...new Set(selections.map(s => s.line).filter(v => v != null))];
      // escalera "N o más": sin etiquetas legibles, las cuotas vienen de a pares Sí / No
      if (type === 'team_total' && selections.every(x => x.key === 'other') && selections.length % 2 === 0) selections.forEach((x, i) => { x.key = i % 2 === 0 ? 'over' : 'under'; x.label = i % 2 === 0 ? 'Sí' : 'No'; });
      const m = { type, name, line: lines.length === 1 ? lines[0] : null, special, selections };
      if (type === 'team_total') m.team = team || null;
      if (regulation) m.regulation = true;
      if (lines.length > 1) m.lines = lines.sort((a, b) => a - b);
      markets.push(m);
    }
    return markets;
  }
  function defaultLabel(key) { return { home: 'G1', away: 'G2', draw: 'X', over: 'Más', under: 'Menos', '1X': '1X', '12': '12', X2: '2X' }[key] || '?'; }

  // ------------------------------------------------------- layout "list"
  function parseList(lines, tokens, anchors, ctx) {
    const W = ctx.width, warnings = [];
    // columnas: agrupar anclas por x
    const xs = anchors.map(a => (a.bbox.x0 + a.bbox.x1) / 2).sort((a, b) => a - b);
    const cols = [];
    for (const x of xs) { const c = cols.find(c => Math.abs(c.x - x) < W * 0.2); if (c) { c.n++; c.x += (x - c.x) / c.n; } else cols.push({ x, n: 1 }); }
    cols.sort((a, b) => a.x - b.x);
    const bounds = cols.map((c, i) => ({ x: c.x, lo: i === 0 ? 0 : (cols[i - 1].x + c.x) / 2, hi: i === cols.length - 1 ? W : (c.x + cols[i + 1].x) / 2 }));
    const colOf = x => bounds.findIndex(b => x >= b.lo && x < b.hi);
    // paso vertical típico entre tarjetas
    const pitches = [];
    bounds.forEach((_, ci) => {
      const ys = anchors.filter(a => colOf((a.bbox.x0 + a.bbox.x1) / 2) === ci).map(a => a.bbox.y0).sort((a, b) => a - b);
      for (let i = 1; i < ys.length; i++) pitches.push(ys[i] - ys[i - 1]);
    });
    const pitch = median(pitches) || ctx.height * 0.2;
    const unit = median(anchors.map(a => a.bbox.y1 - a.bbox.y0)) * 0.75 || 20;

    const matches = [];
    for (const a of anchors) {
      const ci = colOf((a.bbox.x0 + a.bbox.x1) / 2), b = bounds[ci];
      const top = a.bbox.y0 - pitch * 0.45, bottom = a.bbox.y0 + pitch * 0.56;
      const inCard = tokens.filter(t => cx(t) >= b.lo && cx(t) < b.hi && cy(t) >= top && cy(t) < bottom && !a.tokens.includes(t));
      // límite inferior de los nombres: título del mercado
      const cardLines = groupLines(inCard);
      const mt = cardLines.find(l => l.y0 > a.bbox.y0 && isMarketTitle(l.text));
      const nameBottom = mt ? mt.y0 - 1 : a.bbox.y1 + pitch * 0.2;
      const nameTop = a.bbox.y0 - (a.bbox.y1 - a.bbox.y0) * 0.45;
      const nameZone = inCard.filter(t => t.bbox.y0 >= nameTop && (t.bbox.y1 <= nameBottom + 2 || (t.bbox.y0 + t.bbox.y1) / 2 < nameBottom - 4));
      const home = teamNameFrom(nameZone.filter(t => cx(t) < a.bbox.x0));
      const away = teamNameFrom(nameZone.filter(t => cx(t) > a.bbox.x1));
      const header = inCard.filter(t => t.bbox.y1 < nameTop + 2).map(t => t.text).join(' ');
      const fp = parseFormatAndPeriod(header);
      const clk = parseClock(inCard.filter(t => t.bbox.y1 < nameBottom && !a.tokens.includes(t)).map(t => t.text).join(' '));
      const marketToks = inCard.filter(t => t.bbox.y0 >= (mt ? mt.y0 - 2 : nameBottom));
      const markets = extractMarkets(marketToks, { unit, defaultType: ctx.sport === 'soccer' ? '1x2' : 'moneyline' });
      const w = [];
      if (!home || !away) w.push('No se leyó el nombre de algún equipo.');
      if (home && home.truncated) w.push(`Nombre local cortado por la app: "${home.name}…".`);
      if (away && away.truncated) w.push(`Nombre visitante cortado por la app: "${away.name}…".`);
      if (!clk) w.push('La tarjeta no muestra el reloj: el tiempo transcurrido se estima.');
      const fieldConf = [a.conf, ...markets.flatMap(m => m.selections.map(s => s.conf))];
      matches.push({
        sport: ctx.sport, league: ctx.league,
        status: fp.finished ? 'finished' : 'live',
        home: home || { name: 'Local', truncated: false }, away: away || { name: 'Visitante', truncated: false },
        score: { home: a.home, away: a.away },
        clock: { period: fp.halftime ? (fp.format ? fp.format.periods / 2 : 1) : fp.period, periodLabel: periodLabel(fp, ctx.sport), clock: clk && clk.clock, minute: clk && clk.minute, halftime: !!fp.halftime },
        format: fp.format, startTime: null, markets,
        confidence: Math.round(clamp(fieldConf.reduce((s, x) => s + x, 0) / fieldConf.length - (home && away ? 0 : 0.25), 0, 1) * 100) / 100,
        warnings: w, _pos: { col: ci, y: a.bbox.y0 }
      });
    }
    const cardTitles = groupLines(tokens).filter(l => isMarketTitle(l.text) && l.y0 > Math.min(...anchors.map(a => a.bbox.y0)) - pitch * 0.3).length;
    if (cardTitles > matches.length) warnings.push(`Se ven ${cardTitles} tarjetas y se leyó el marcador de ${matches.length}: revisá si falta algún partido.`);
    matches.sort((p, q) => Math.abs(p._pos.y - q._pos.y) < pitch * 0.3 ? p._pos.col - q._pos.col : p._pos.y - q._pos.y);
    matches.forEach(m => delete m._pos);
    return { matches, warnings };
  }

  function periodLabel(fp, sport) {
    if (fp.finished) return 'Final';
    if (fp.halftime) return 'Descanso';
    if (!fp.period) return null;
    if (fp.format && fp.format.periods === 2) return `${fp.period}ª mitad`;
    if (sport === 'basketball') return `Q${fp.period}`;
    return `${fp.period}º período`;
  }

  /** "(29-23, 26-24, 9-11)" → [[29,23],[26,24],[9,11]] */
  function parsePeriodScores(text) {
    const inner = String(text).match(/\(([^)]*)\)/);
    if (!inner) return null;
    const out = [];
    for (const m of inner[1].matchAll(/(\d{1,3})\s*[-–:]\s*(\d{1,3})/g)) out.push([+m[1], +m[2]]);
    return out.length ? out : null;
  }

  /**
   * Algunas apps muestran "time elapsed: 28:54" (tiempo jugado) debajo del marcador. Ese
   * "28:54" no es otro partido: es el reloj. Lo separamos de las anclas de marcador.
   */
  function splitElapsedClocks(anchors, lines) {
    let elapsedClock = null;
    // tokens de etiqueta de "tiempo transcurrido / jugado"
    const labelToks = [];
    for (const l of lines) for (const t of l.tokens) if (/elapsed|transcurrido|tiempo jugado|jugado|played/i.test(lower(t.text))) labelToks.push(t);
    if (!labelToks.length) return { anchors, elapsedClock };
    // Cada etiqueta se ata a UN solo marcador: el más cercano con away < 60. Así, cuando el
    // agrupado por renglón junta el marcador (arriba) y el reloj (abajo) en una misma línea,
    // no se descartan ambos: solo el que la etiqueta tiene al lado.
    const stripped = new Set();
    for (const lab of labelToks) {
      const lx = cx(lab), ly = cy(lab);
      let best = null, bd = Infinity;
      for (const a of anchors) { if (a.away >= 60) continue; const d = Math.hypot(cx(a) - lx, cy(a) - ly); if (d < bd) { bd = d; best = a; } }
      const h = best ? th(best) : 20;
      if (best && bd < h * 4.5) { stripped.add(best); if (!elapsedClock) elapsedClock = { mm: best.home, ss: best.away, minutes: Math.round((best.home + best.away / 60) * 100) / 100 }; }
    }
    const keep = anchors.filter(a => !stripped.has(a));
    // nunca vaciar la lista: si se quitaron todas, el marcador real suele ser el de mayor total
    if (!keep.length && anchors.length) {
      const sc = [...anchors].sort((x, y) => (y.home + y.away) - (x.home + x.away))[0];
      if (elapsedClock && elapsedClock.mm === sc.home && elapsedClock.ss === sc.away) elapsedClock = null;
      return { anchors: [sc], elapsedClock };
    }
    return { anchors: keep, elapsedClock };
  }

  // ----------------------------------------------------- layout "detail"
  function parseDetail(lines, tokens, anchor, ctx) {
    const warnings = [];
    const h = anchor.bbox.y1 - anchor.bbox.y0;
    const bandTop = anchor.bbox.y0 - h * 2.2, bandBottom = anchor.bbox.y1 + h * 2.6;
    const band = tokens.filter(t => cy(t) >= bandTop && cy(t) <= bandBottom && !anchor.tokens.includes(t));
    const home = teamNameFrom(band.filter(t => cx(t) < anchor.bbox.x0 - h * 0.3 && t.bbox.y0 >= anchor.bbox.y0 - h * 0.2));
    const away = teamNameFrom(band.filter(t => cx(t) > anchor.bbox.x1 + h * 0.3 && t.bbox.y0 >= anchor.bbox.y0 - h * 0.2));
    const allText = lines.map(l => l.text).join(' \n ');
    // fecha y hora de inicio
    let startTime = null;
    const dm = allText.match(/\b(\d{1,2})[./](\d{1,2})[./](\d{4})\s*\(?\s*(\d{1,2}):(\d{2})\s*\)?/);
    if (dm) startTime = `${dm[3]}-${dm[2].padStart(2, '0')}-${dm[1].padStart(2, '0')}T${dm[4].padStart(2, '0')}:${dm[5]}`;
    const below = tokens.filter(t => t.bbox.y0 > anchor.bbox.y1 + h * 1.5);
    const markets = extractMarkets(below, { unit: Math.max(14, median(tokens.map(th)) || 20), requireTitle: true });
    // reloj y período (solo en la franja del evento, no en la barra de estado)
    const eventText = tokens.filter(t => t.bbox.y0 > anchor.bbox.y0 - h * 8 && t.bbox.y1 < anchor.bbox.y1 + h * 6).map(t => t.text).join(' ');
    // renglón de estado con marcadores por período: "4x12 Prórroga incluida, 3.er cuarto, (29-23, 26-24, 9-11)"
    const firstTitleY = Math.min(...lines.filter(l => l.cy > anchor.bbox.y1 && isMarketTitle(l.text)).map(l => l.y0), Infinity);
    const statusLine = lines.find(l => l.cy > anchor.bbox.y1 && l.cy < firstTitleY && /\(\s*\d{1,3}\s*[-–:]\s*\d{1,3}/.test(l.text));
    const fp = parseFormatAndPeriod(statusLine ? statusLine.text : eventText);
    if (!fp.format) fp.format = parseFormatAndPeriod(eventText).format;
    if (!fp.period) fp.period = parseFormatAndPeriod(eventText).period;
    const periodScores = statusLine ? parsePeriodScores(statusLine.text) : null;
    const clk = ctx.elapsedClock ? null : anchor.kind === 'score' ? parseClock(tokens.filter(t => Math.abs(cy(t) - cy(anchor)) < h * 3 && !anchor.tokens.includes(t)).map(t => t.text).join(' ')) : null;
    if (periodScores && anchor.kind === 'score') {
      const sh = periodScores.reduce((a, p) => a + p[0], 0), sa = periodScores.reduce((a, p) => a + p[1], 0);
      if (sh !== anchor.home || sa !== anchor.away) warnings.push(`Los parciales (${sh}-${sa}) no suman el marcador ${anchor.home}-${anchor.away}: revisá la lectura.`);
      if (!fp.period) fp.period = periodScores.length;
    }
    const status = anchor.kind === 'vs' ? 'prematch' : fp.finished ? 'finished' : 'live';
    if (!home || !away) warnings.push('No se leyó el nombre de algún equipo.');
    if (!markets.length) warnings.push('No se encontraron cuotas en la captura.');
    markets.filter(m => m.special).forEach(m => warnings.push(`"${m.name}" es un mercado especial de la casa: sus precios no siguen las reglas estándar.`));
    markets.filter(m => m.selections.some(s => s.key === 'other')).forEach(m => warnings.push(`En "${m.name}" no se leyeron todas las etiquetas (texto gris tenue).`));
    const fieldConf = [anchor.conf, ...markets.flatMap(m => m.selections.map(s => s.conf))];
    const match = {
      sport: ctx.sport, league: ctx.league, status,
      home: home || { name: 'Local', truncated: false }, away: away || { name: 'Visitante', truncated: false },
      score: anchor.kind === 'score' ? { home: anchor.home, away: anchor.away } : null,
      clock: { period: fp.period, periodLabel: periodLabel(fp, ctx.sport), clock: clk && clk.clock, minute: clk && clk.minute, elapsed: ctx.elapsedClock ? ctx.elapsedClock.minutes : null, halftime: !!fp.halftime },
      periodScores, format: fp.format, startTime, markets,
      confidence: Math.round(clamp(fieldConf.reduce((s, x) => s + x, 0) / fieldConf.length, 0, 1) * 100) / 100,
      warnings
    };
    return { matches: [match], warnings: [] };
  }

  /** Liga / competición: título de la pantalla ("Fútbol. Argentina. Liga Profesional", "National … (NCAA)"). */
  function detectLeague(lines, H) {
    const top = lines.filter(l => l.y1 < H * 0.2 && letters(l.text) >= 6);
    const dotted = top.find(l => /\.\s*\S/.test(l.text) && /futbol|baloncesto|basquet|tenis|f[uú]tbol/i.test(stripAccents(l.text)));
    if (dotted) {
      const parts = dotted.text.split('.').map(s => s.trim()).filter(Boolean);
      return cleanLeague(parts.slice(1).join(' · ') || dotted.text);
    }
    // título en dos renglones: "National Collegiate Athletic Association" + "(NCAA)"
    const idx = top.findIndex(l => /association|liga|league|cup|copa|division|conference/i.test(l.text));
    if (idx >= 0) {
      let t = top[idx].text;
      const next = top[idx + 1];
      if (next && /^\([A-Z0-9]+\)$/.test(next.text.trim())) t += ' ' + next.text.trim();
      return cleanLeague(t);
    }
    return null;
  }
  /** Quita íconos que el OCR lee al final del título (lupa → "qe", estado → "1 4 :"). */
  function cleanLeague(t) {
    const parts = String(t).split(/\s+/);
    while (parts.length > 1 && (/^[^A-Za-zÀ-ÿ]*$/.test(parts[parts.length - 1]) || /^[a-z]{1,2}$/.test(parts[parts.length - 1]))) parts.pop();
    return parts.join(' ').trim();
  }

  /**
   * Fusiona dos juegos de tokens de motores distintos (ensamble OCR).
   * primary (PaddleOCR / RapidOCR: buen layout y etiquetas grises) manda; de secondary
   * (Tesseract: buen con números sueltos, tildes y espacios) se agregan los tokens que
   * caen en huecos (p. ej. marcadores que el primario no vio) y se prefiere su escritura
   * cuando dice lo mismo pero con espacios/tildes ("SanDiego" → "San Diego").
   */
  function mergeTokenSets(primary, secondary) {
    const P = normalizeTokens(primary), S = normalizeTokens(secondary);
    const key = s => stripAccents(s).toLowerCase().replace(/[^a-z0-9]/g, '');
    const overlap = (a, b) => {
      const ix = Math.max(0, Math.min(a.bbox.x1, b.bbox.x1) - Math.max(a.bbox.x0, b.bbox.x0));
      const iy = Math.max(0, Math.min(a.bbox.y1, b.bbox.y1) - Math.max(a.bbox.y0, b.bbox.y0));
      const area = t => Math.max(1, (t.bbox.x1 - t.bbox.x0) * (t.bbox.y1 - t.bbox.y0));
      return (ix * iy) / Math.min(area(a), area(b));
    };
    const out = [];
    const usedS = new Set();
    for (const p of P) {
      const hits = S.filter(s => overlap(p, s) > 0.5 && s.conf >= 0.5);
      const joined = hits.sort((a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0).map(h => h.text).join('');
      if (hits.length && key(joined) === key(p.text) && key(p.text).length >= 2 && hits.map(h => h.text).join(' ') !== p.text) {
        hits.forEach(h => { out.push(h); usedS.add(h); });
      } else {
        out.push(p);
        S.forEach(s => { if (overlap(p, s) > 0.3) usedS.add(s); });
      }
    }
    for (const s of S) if (!usedS.has(s) && s.conf >= 0.6 && !P.some(p => overlap(p, s) > 0.3)) out.push(s);
    return out;
  }

  /**
   * Fusiona dos lecturas ya estructuradas de la misma captura (p. ej. Tesseract sobre la
   * imagen original + Tesseract sobre la imagen preprocesada). La base (a) manda en
   * marcadores y nombres; de (b) se toman las etiquetas que a no pudo leer en un mercado
   * con las mismas cuotas, y los partidos que a no encontró.
   */
  function mergeResults(a, b) {
    if (!a || !a.matches || !a.matches.length) return b;
    if (!b || !b.matches) return a;
    const sameName = (x, y) => { const k = s => lower(s).replace(/[^a-z]/g, '').slice(0, 6); return k(x) && k(x) === k(y); };
    const used = new Set();
    for (const m of a.matches) {
      const twin = b.matches.find(n => !used.has(n) && (sameName(m.home.name, n.home.name) || sameName(m.away.name, n.away.name)));
      if (!twin) continue;
      used.add(twin);
      for (const mk of m.markets) {
        if (!mk.selections.some(s => s.key === 'other')) continue;
        const odds = mk.selections.map(s => s.odds).join('|');
        const tm = twin.markets.find(t => t.selections.map(s => s.odds).join('|') === odds && !t.selections.some(s => s.key === 'other'));
        if (!tm) continue;
        mk.selections = tm.selections.map(s => ({ ...s }));
        if (tm.line != null) mk.line = tm.line;
        if (tm.lines) mk.lines = tm.lines;
        mk.type = mk.type === 'other' ? tm.type : mk.type;
        m.warnings = m.warnings.filter(w => !/no se leyeron todas las etiquetas/.test(w) || !w.includes(mk.name));
      }
      if (!m.format && twin.format) m.format = twin.format;
      if (!m.periodScores && twin.periodScores) m.periodScores = twin.periodScores;
      if (m.clock && twin.clock) {
        if (!m.clock.period && twin.clock.period) m.clock = { ...twin.clock, ...m.clock, period: twin.clock.period, periodLabel: m.clock.periodLabel || twin.clock.periodLabel };
        if (m.clock.elapsed == null && twin.clock.elapsed != null) m.clock.elapsed = twin.clock.elapsed;
        if (m.clock.clock == null && twin.clock.clock) m.clock.clock = twin.clock.clock;
      }
    }
    // partidos que solo encontró b (evitando duplicados por marcador + nombre)
    for (const n of b.matches) if (!used.has(n) && !a.matches.some(m => sameName(m.home.name, n.home.name) && sameName(m.away.name, n.away.name))) a.matches.push({ ...n, warnings: [...(n.warnings || []), 'Encontrado solo en la segunda pasada de OCR: revisá el marcador.'] });
    a.matches.forEach((m, i) => { m.id = `m${i + 1}`; });
    return a;
  }

  /**
   * Punto de entrada. tokens: salida OCR con bbox. opts: { width, height, engine }.
   * Devuelve el JSON estructurado (ver READER_SCHEMA).
   */
  function parseTokens(tokens, opts) {
    opts = opts || {};
    let tk = splitCompound(normalizeTokens(tokens));
    const width = opts.width || Math.max(1, ...tk.map(t => t.bbox.x1));
    const height = opts.height || Math.max(1, ...tk.map(t => t.bbox.y1));
    const lines = groupLines(tk);
    const allText = lines.map(l => l.text).join('\n');
    const split = splitElapsedClocks(findScoreAnchors(lines), lines);
    const anchors = split.anchors;
    const vs = findVsAnchor(lines);
    const league = detectLeague(lines, height);
    const sport = detectSport(allText, anchors.map(a => [a.home, a.away]));
    const ctx = { width, height, league, sport, elapsedClock: split.elapsedClock };
    let res, layout;
    if (anchors.length >= 2) { layout = 'list'; res = parseList(lines, tk, anchors, ctx); }
    else if (anchors.length === 1 || vs) { layout = 'detail'; res = parseDetail(lines, tk, anchors[0] || vs, ctx); }
    else { layout = 'unknown'; res = { matches: [], warnings: ['No se encontró marcador ni "VS": ¿es una captura de un partido o lista de partidos?'] }; }
    res.matches.forEach((m, i) => { m.id = `m${i + 1}`; });
    return {
      version: VERSION, layout, engine: opts.engine || 'unknown', image: { width, height },
      league, sport, matches: res.matches, warnings: res.warnings
    };
  }

  /**
   * Valida y normaliza un JSON que ya viene estructurado (p. ej. de un VLM tipo Qwen-VL),
   * para que tenga exactamente los mismos tipos que la salida de parseTokens.
   */
  function normalizeResult(obj, opts) {
    opts = opts || {};
    const num = v => { const n = typeof v === 'string' ? parseFloat(v.replace(',', '.')) : Number(v); return Number.isFinite(n) ? n : null; };
    const str = v => (v == null || v === '' ? null : String(v));
    const team = t => typeof t === 'string' ? { name: t, truncated: /\.\.\.|…/.test(t) } : { name: str(t && t.name) || '?', truncated: !!(t && t.truncated) };
    const matches = (obj && Array.isArray(obj.matches) ? obj.matches : []).map((m, i) => {
      const sh = m.score ? num(m.score.home) : null, sa = m.score ? num(m.score.away) : null;
      return {
        id: `m${i + 1}`, sport: str(m.sport) || str(obj.sport) || 'unknown', league: str(m.league) || str(obj.league),
        status: ['live', 'prematch', 'finished'].includes(m.status) ? m.status : (sh != null ? 'live' : 'prematch'),
        home: team(m.home), away: team(m.away),
        score: sh != null && sa != null ? { home: sh, away: sa } : null,
        clock: { period: num(m.clock && m.clock.period), periodLabel: str(m.clock && m.clock.periodLabel), clock: str(m.clock && m.clock.clock), minute: num(m.clock && m.clock.minute), halftime: !!(m.clock && m.clock.halftime) },
        format: m.format && num(m.format.periods) ? { periods: num(m.format.periods), periodLength: num(m.format.periodLength), label: str(m.format.label) } : null,
        startTime: str(m.startTime),
        markets: (Array.isArray(m.markets) ? m.markets : []).map(mk => {
          const tt = marketTypeFromTitle(mk.name || mk.type || '');
          return {
            type: ['moneyline', '1x2', 'double_chance', 'total', 'spread', 'btts', 'other'].includes(mk.type) ? mk.type : tt.type,
            name: str(mk.name) || str(mk.type) || 'Mercado', line: num(mk.line), special: !!(mk.special || tt.special),
            selections: (Array.isArray(mk.selections) ? mk.selections : []).map(s => {
              const p = parseLabel(s.label || '') || {};
              const odds = num(s.odds);
              return { key: s.key || p.key || 'other', label: str(s.label) || defaultLabel(s.key), odds, trend: s.trend === 'up' || s.trend === 'down' ? s.trend : null, conf: num(s.conf) != null ? num(s.conf) : 0.8, ...(num(s.line) != null || p.line != null ? { line: num(s.line) != null ? num(s.line) : p.line } : {}) };
            }).filter(s => s.odds != null && s.odds >= 1.01)
          };
        }).filter(mk => mk.selections.length),
        confidence: num(m.confidence) != null ? num(m.confidence) : 0.7,
        warnings: Array.isArray(m.warnings) ? m.warnings.map(String) : []
      };
    });
    return { version: VERSION, layout: str(obj && obj.layout) || (matches.length > 1 ? 'list' : 'detail'), engine: opts.engine || str(obj && obj.engine) || 'vlm', image: obj && obj.image || null, league: str(obj && obj.league), sport: str(obj && obj.sport) || (matches[0] && matches[0].sport) || 'unknown', matches, warnings: Array.isArray(obj && obj.warnings) ? obj.warnings.map(String) : [] };
  }

  // ------------------------------------------------ preproceso para OCR
  /**
   * Preproceso para Tesseract (fallback del navegador): escala de grises, inversión por
   * bloques oscuros (texto blanco sobre fondo oscuro → negro sobre blanco) y estiramiento
   * de contraste para que el texto gris claro (etiquetas "Más de (2.5)", "G1") no se pierda.
   * Trabaja sobre un arreglo RGBA (ImageData.data) y lo modifica en el lugar.
   */
  function preprocessRgba(data, width, height, opts) {
    opts = opts || {};
    const tile = opts.tile || 48;
    const n = width * height;
    const g = new Uint8ClampedArray(n);
    for (let i = 0, j = 0; j < n; i += 4, j++) g[j] = (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) | 0;
    const tx = Math.ceil(width / tile), ty = Math.ceil(height / tile);
    const mean = new Float32Array(tx * ty);
    for (let by = 0; by < ty; by++) for (let bx = 0; bx < tx; bx++) {
      let s = 0, c = 0;
      for (let y = by * tile; y < Math.min(height, (by + 1) * tile); y++) for (let x = bx * tile; x < Math.min(width, (bx + 1) * tile); x++) { s += g[y * width + x]; c++; }
      mean[by * tx + bx] = s / Math.max(c, 1);
    }
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const j = y * width + x;
      const m = mean[((y / tile) | 0) * tx + ((x / tile) | 0)];
      let v = g[j];
      if (m < 110) v = 255 - v; // fondo oscuro: invertir
      // contraste: el fondo claro va a blanco y el texto (incluido el gris) se oscurece
      v = v >= 225 ? 255 : clamp(Math.round((v - 40) * 1.45), 0, 255);
      const i = j * 4; data[i] = data[i + 1] = data[i + 2] = v; data[i + 3] = 255;
    }
    return data;
  }

  /** Convierte un partido leído a los campos del formulario clásico (pestaña Partido/Análisis). */
  function toLegacyInputs(match) {
    const out = { teamA: match.home.name, teamB: match.away.name };
    if (match.score) { out.ptsA = match.score.home; out.ptsB = match.score.away; }
    if (match.format) out.periodLength = match.format.periods === 2 ? match.format.periodLength / 2 : match.format.periodLength;
    if (match.clock && match.clock.period) {
      // el formulario clásico es 4 períodos: una mitad = 2 cuartos
      const p = match.format && match.format.periods === 2 ? (match.clock.period === 1 ? 1 : 3) : match.clock.period;
      out.period = p > 4 ? 'OT' : String(p);
    }
    if (match.clock && match.clock.clock) out.clock = match.clock.clock;
    for (const m of match.markets || []) {
      if (m.special) continue;
      if ((m.type === 'moneyline' || m.type === '1x2') && out.oddsA == null) {
        const h = m.selections.find(s => s.key === 'home'), a = m.selections.find(s => s.key === 'away');
        if (h && a) { out.oddsA = h.odds; out.oddsB = a.odds; }
      }
      if (m.type === 'total' && out.lineTotal == null) {
        const o = m.selections.find(s => s.key === 'over'), u = m.selections.find(s => s.key === 'under' && (!o || s.line === o.line));
        if (o && o.line != null) { out.lineTotal = o.line; out.oddsOver = o.odds; if (u) out.oddsUnder = u.odds; }
      }
    }
    return out;
  }

  const api = { VERSION, READER_SCHEMA, normalizeTokens, mergeTokenSets, mergeResults, splitCompound, parseOdds, parseLabel, groupLines, marketTypeFromTitle, detectSport, parseFormatAndPeriod, parseClock, findScoreAnchors, extractMarkets, parseTokens, normalizeResult, preprocessRgba, toLegacyInputs };
  root.BLR = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
