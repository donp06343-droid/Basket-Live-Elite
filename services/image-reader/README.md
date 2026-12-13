# image-reader (servicio OCR opcional)

Microservicio en Python que mejora la lectura de capturas de apps de apuestas
(Bet365, Betfair, Codere…). Devuelve **tokens con caja**; el parseo a JSON
tipado lo hace `public/reader.js`, el mismo código que corre en el navegador.

**No es obligatorio.** Sin este servicio la app usa Tesseract.js en el navegador
(dos pasadas: original + preprocesada) y obtiene los mismos 20/20 partidos en
las capturas de `test/fixtures`.

## Motores

| engine      | Qué usa                                   | Peso      |
|-------------|-------------------------------------------|-----------|
| `auto`      | PaddleOCR si está, si no RapidOCR         | —         |
| `paddle`    | PaddleOCR 3.x (PP-OCRv5)                  | pesado    |
| `structure` | PP-StructureV3 (layout + OCR)             | pesado    |
| `rapid`     | RapidOCR: modelos PP-OCR en ONNX          | liviano   |
| `tesseract` | Tesseract 5 (spa+eng)                     | liviano   |
| `vlm`       | Qwen2.5-VL vía Ollama (`OLLAMA_URL`)      | GPU/local |

Tesseract se suma siempre como lectura secundaria: lee los marcadores en cajas
que los modelos PP-OCR a veces pierden. `server.js` fusiona ambas lecturas.

## Correrlo

```bash
# Docker (liviano)
docker build -t ble-image-reader services/image-reader
docker run -p 8765:8765 ble-image-reader

# Docker con PaddleOCR + PP-StructureV3
docker build -t ble-image-reader --build-arg PADDLE=1 services/image-reader

# Sin Docker
cd services/image-reader
python3.11 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt        # o requirements-paddle.txt
python app.py                          # escucha en :8765
```

Después, en el servidor Node:

```bash
IMAGE_READER_URL=http://localhost:8765 npm start
```

### Qwen2.5-VL (opcional, local)

```bash
ollama pull qwen2.5vl:7b
OLLAMA_URL=http://localhost:11434 python app.py
```
Con `engine: "vlm"` el servicio devuelve además `structured` (JSON ya armado
por el modelo) que `reader.js` normaliza con `BLR.normalizeResult`.

## Render

El plan gratuito de Render (512 MB) no alcanza para PaddleOCR. La versión
liviana (RapidOCR + Tesseract) entra en un plan Starter como *Private Service*
con Docker; después se configura `IMAGE_READER_URL` en el servicio web.
`render.yaml` **no** se modificó: el despliegue actual sigue igual.

## API

`POST /read` `{ "image": "<base64|dataURL>", "engine": "auto" }` →
`{ engine, width, height, tokens:[{text, conf, bbox:[x0,y0,x1,y1]}], tokensSecondary, structured?, ms }`

`GET /health` → motores disponibles.
