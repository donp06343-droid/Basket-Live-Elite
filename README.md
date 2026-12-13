# Basket Live Elite v2.9

Análisis en vivo de partidos, OCR de capturas de casas de apuestas, seguimiento autónomo, Kelly y cash-out.

## Funciones

| Módulo | Qué hace |
|--------|----------|
| **OCR** | Lee equipos, marcador, reloj, período y líneas Over/Under desde capturas |
| **Modelo** | Proyección de totales, P(Over/Under), P(gana), filtros de edge, cash-out |
| **Seguimiento vivo** | Cada 20 s consulta SportScore / API-Sports, actualiza marcador y re-analiza |
| **SportScore** | Scores en vivo gratis (sin API key) |
| **API-Sports** | Opcional con `API_SPORTS_KEY` en el entorno |
| **Asistente** | Tips según situación del partido y acción del modelo |
| **Kelly (ARS)** | Stake sugerido en pesos argentinos, tope 2.5% / ¼ Kelly |
| **Screen share** | OCR continuo de pantalla + auto-modelo |
| **Live share** | Enlace público `/live/:id` para seguir el marcador |
| **Lector Pro** (v2.9) | Lee capturas de Bet365, Betfair, Codere, etc. (un partido o listas de varios) a JSON tipado y analiza cada partido: EV, Kelly, confianza, riesgos, escenarios, psicología del mercado y recomendación |
| **Señales** (v2.9) | Vista tipo Tinder: trae los partidos en vivo, los filtra con un umbral estricto y visible (EV + confianza) y muestra de a uno los que valen la pena, con una línea de porqué. Seguimiento en vivo de lo que marcás como "entrado", con señal de salida (mantener / tomar ganancia / cortar). Siempre aviso, nunca apuesta. |
| **Datos en vivo** (v2.9) | `services/live-data.js` combina fuentes deportivas abiertas (ESPN público sin key → TheSportsDB → API-Sports) con caché y respaldo; si todas fallan, quedan las capturas. |
| **App instalable (PWA)** (v2.9) | `manifest.json` + `sw.js`: se instala en el teléfono o la compu y abre sin conexión (la interfaz queda en caché; los datos siempre van a la red). |

## Instalación

```bash
npm install
npm start
# http://localhost:3000
npm test
```

## Deploy (Render)

1. Blueprint → este repo (`render.yaml`).
2. Environment (opcional): `API_SPORTS_KEY`, `SPORTSDB_KEY`. Sin ninguna, la fuente ESPN pública igual trae marcadores en vivo.
3. Tras deploy: hard refresh del navegador.

## Deploy (Cloudflare Workers, gratis)

`worker/index.js` es la misma API que `server.js`, pensada para Workers:

- `public/` se empaqueta dentro del Worker (`scripts/embed-public.mjs`, en cada deploy) y `/api/*` lo atiende el mismo Worker.
- Los partidos compartidos (`/api/matches`, `/api/live/:id`) van a un Durable Object con SQLite. Entra en el plan gratis.
- Las variables `API_SPORTS_KEY`, `SPORTSDB_KEY`, `IMAGE_READER_URL` y `APP_TOKEN` son opcionales. Se cargan con `npx wrangler secret put NOMBRE`.

```bash
npm run cf:dev        # local en http://localhost:8787
npm run test:worker   # con cf:dev corriendo: mismas pruebas de integración contra el Worker
npm run cf:deploy     # publica en https://basket-live-elite.<subdominio>.workers.dev
```

El OCR pesado (`services/image-reader`) no corre en Workers. Sin `IMAGE_READER_URL`, la lectura de capturas se hace en el navegador con tesseract.js.

## Instalar la app (PWA)

Es una app web, no un ejecutable. Se instala desde el navegador:

- **Android / Chrome:** menú ⋮ → *Agregar a la pantalla de inicio* (o el aviso *Instalar*).
- **iPhone / Safari:** Compartir → *Agregar a la pantalla de inicio*.
- **Escritorio / Chrome o Edge:** ícono *Instalar* en la barra de direcciones.

Queda como una app con su ícono y abre sin conexión; los datos en vivo siempre van a la red.

## Datos en vivo y fuentes

`services/live-data.js` arma el marcador combinando fuentes abiertas, en cadena de respaldo:

1. **ESPN público** (`site.api.espn.com`): sin key, marcador, reloj, período y, cuando están, línea de total. Es la primaria.
2. **TheSportsDB** (`SPORTSDB_KEY`, por defecto la key pública `3`).
3. **API-Sports** (`API_SPORTS_KEY`), opcional.

Caché en memoria: 20 s para partidos en vivo, 5 min para el resto, así sólo se consulta lo que está jugando. Si una fuente falla, pasa a la siguiente; si todas fallan, devuelve la caché aunque esté vieja (marca `stale`) y nunca tira error. Las cuotas finas (ganador decimal, escalera de puntos) rara vez vienen en estas fuentes: para eso, una **captura** en Lector Pro. Las capturas son la fuente que siempre está disponible.

`GET /api/live-feed/:sport?analyze=1&bankroll=…&minEv=…&minConf=…` devuelve `{source, stale, matches, analyses, signals, note, disclaimer}`. La vista **Señales** consume este endpoint.

> La app no apuesta ni se conecta a ninguna casa de apuestas. No scrapea casas ni evade detección: sólo usa datos deportivos públicos. Todo es análisis y aviso.

## Flujo operativo

1. Subí captura → **Reconocer** → **Aplicar + modelo**.
2. El seguimiento vivo arranca solo (API + re-análisis cada 20 s).
3. Activá notificaciones del navegador para CASH-OUT y cambios de edge.
4. Revisá **Asistente** y **Kelly** antes de operar.

## Lector Pro (v2.9)

Pestaña **Lector Pro**: subís una captura → se leen todos los partidos → se muestran los
datos detectados → se analiza cada uno → recomendación **APOSTAR / ESPERAR / NO APOSTAR**
con el stake en pesos. Solo analiza y recomienda: no se conecta a ninguna casa de apuestas.

La pestaña **OCR** clásica (Tesseract + CLAHE) sigue igual. "Usar en Partido" pasa un
partido leído al formulario de siempre.

### Piezas

| Archivo | Qué hace |
|---------|----------|
| `public/reader.js` (`BLR`) | Parser de tokens OCR con cajas → JSON tipado (layout lista o detalle, equipos, marcador, período, formato, mercados, cuotas, tendencia ▲▼). Fusión de motores (`mergeTokenSets`, `mergeResults`), preprocesado de contraste (`preprocessRgba`), normalizador de JSON de VLM (`normalizeResult`). Corre igual en navegador y Node. |
| `public/analysis.js` (`BLA`) | Motor de análisis profesional sobre `model.js`: Shin de-vig, EV con push, ¼ Kelly con tope 2.5%, básquet (proyección, reloj estimado si la captura no lo trae, fuerza implícita del mercado), fútbol (Poisson/Dixon-Coles ajustado al 1X2), confianza 0–100, riesgos, escenarios y 10 secciones de reporte. Funciona con y sin cuotas. |
| `public/reader-ui.js` | Pestaña Lector Pro. |
| `public/signals-ui.js` (`BLE_Signals`) | Pestaña Señales (tipo Tinder) + seguimiento en vivo. Usa `/api/live-feed` y `BLA.screen` / `BLA.exitSignal`. Filtro estricto visible (EV mínimo + confianza mínima); guarda lo "entrado" en `localStorage` y recalcula la señal de salida cada ~30 s. |
| `services/live-data.js` | Agregador de datos en vivo multi-fuente con caché y respaldo (ver "Datos en vivo"). |
| `public/manifest.json`, `public/sw.js`, `public/icons/` | PWA: instalación y caché de la interfaz. `/api/` siempre va a la red. |
| `server.js` | `POST /api/read-image`, `POST /api/analyze` y `GET /api/live-feed/:sport` (datos en vivo + análisis + señales). Endpoints anteriores sin cambios. |
| `services/image-reader/` | Servicio OCR opcional (FastAPI): PaddleOCR / PP-StructureV3 / RapidOCR + Tesseract, y Qwen2.5-VL vía Ollama. Ver su README. |

### Lectura

1. Si `IMAGE_READER_URL` está configurado: servicio OCR (PaddleOCR o RapidOCR) + Tesseract como segunda lectura, fusionadas.
2. Si no (o si el servicio no responde): Tesseract.js en el navegador, dos pasadas (original + x2 con contraste local), fusionadas.

Con las 3 capturas de `test/fixtures` ambas rutas leen 1 + 9 + 10 partidos.

### Reglas del motor

- No inventa ventaja: sin información propia (reloj real o cuotas pre-partido) no recomienda
  entrar; dice la cuota mínima que haría falta.
- Entra solo con EV ≥ 5%, ventaja ≥ 3.5 pp, cuota 1.25–8 y confianza media o alta.
- Una ventaja de más de 15 pp contra el mercado se toma como dato mal leído, no como regalo.
- Stake: ¼ Kelly, tope 2.5% del bankroll (pestaña Kelly).
- Mercados especiales (p. ej. OptionBet) se muestran pero no se recomiendan.

Para un análisis firme cargá, en cada partido, los **minutos jugados** (las listas no muestran
el reloj) y/o las **cuotas pre-partido**.

### Probar

```bash
npm install && npm test          # 39 pruebas: modelo, lector, análisis, datos en vivo y servidor
npm start                        # http://localhost:3000 → pestaña Lector Pro
# opcional: servicio OCR
docker build -t ble-image-reader services/image-reader && docker run -p 8765:8765 ble-image-reader
IMAGE_READER_URL=http://localhost:8765 npm start
```

## Señales (v2.9)

Pestaña **Señales**: elegís deporte y bankroll, y la app trae los partidos en vivo y te
muestra de a uno sólo los que pasan el filtro estricto (su mejor jugada es APOSTAR y supera
el EV y la confianza mínimos, ambos a la vista y configurables). Cada tarjeta trae una línea
de porqué. "Seguir en vivo" guarda ese partido y, cada ~30 s, recalcula y te da la señal de
salida: **mantené / tomá ganancia / cortá**. Es siempre recomendación: la app no apuesta.

Si no hay señales (lo normal), te manda a **Lector Pro**: una captura trae las cuotas finas.

## Attribution

Scores en vivo: datos públicos de ESPN y [TheSportsDB](https://www.thesportsdb.com/);
API-Sports y SportScore opcionales con su key. La app sólo consume datos deportivos
públicos; no se conecta a casas de apuestas.
