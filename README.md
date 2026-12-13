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

## Instalación

```bash
npm install
npm start
# http://localhost:3000
npm test
```

## Deploy (Render)

1. Blueprint → este repo (`render.yaml`).
2. Environment (opcional): `API_SPORTS_KEY`.
3. Tras deploy: hard refresh del navegador.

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
| `server.js` | `POST /api/read-image` (usa el servicio OCR si hay `IMAGE_READER_URL`; si no, responde `fallback: "browser"`) y `POST /api/analyze` (`{reading}` o `{tokens,width,height}`, + `bankroll`, `perMatch`). Endpoints anteriores sin cambios. |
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
npm install && npm test          # 26 pruebas: modelo, lector, análisis y servidor
npm start                        # http://localhost:3000 → pestaña Lector Pro
# opcional: servicio OCR
docker build -t ble-image-reader services/image-reader && docker run -p 8765:8765 ble-image-reader
IMAGE_READER_URL=http://localhost:8765 npm start
```

## Attribution

Scores: [Powered by SportScore](https://sportscore.com/).
