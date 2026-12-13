"""
Basket-Live-Elite · servicio OCR opcional (image-reader)
=========================================================

Microservicio FastAPI que lee capturas de apps de apuestas y devuelve TOKENS con
caja (texto + bbox + confianza). El parseo a JSON tipado (equipos, score, reloj,
mercados, cuotas) lo hace siempre `public/reader.js`, tanto en el navegador como
en server.js, así que este servicio solo aporta un OCR mejor que Tesseract.

Motores (en orden de preferencia con engine="auto"):
  1. PaddleOCR 3.x (PP-OCRv5)            -> pip install paddlepaddle paddleocr
  2. PP-StructureV3 (layout + OCR)       -> mismo paquete, engine="structure"
  3. RapidOCR (modelos PP-OCR en ONNX)   -> pip install rapidocr_onnxruntime  (liviano, sin Paddle)
  4. Tesseract (pytesseract)             -> siempre se agrega como lectura secundaria si está instalado
  5. VLM (Qwen2.5-VL vía Ollama)         -> engine="vlm", requiere OLLAMA_URL; devuelve JSON estructurado

Nada de esto es obligatorio: si server.js no tiene IMAGE_READER_URL, la app usa el
OCR del navegador (Tesseract.js en dos pasadas) y el mismo parser.

Endpoints:
  GET  /health -> {"ok": true, "engines": {...}}
  POST /read   -> body {"image": "<base64 o dataURL>", "engine": "auto|paddle|structure|rapid|tesseract|vlm"}
                  resp {"engine", "width", "height", "tokens":[...], "tokensSecondary":[...], "structured"?: {...}}
"""
from __future__ import annotations

import base64
import io
import json
import os
import re
import time
from typing import Any, Optional

import numpy as np
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel
from PIL import Image

MAX_SIDE = int(os.environ.get("MAX_SIDE", "2400"))  # se reduce la imagen si es más grande
OLLAMA_URL = os.environ.get("OLLAMA_URL", "").rstrip("/")
VLM_MODEL = os.environ.get("VLM_MODEL", "qwen2.5vl:7b")
OCR_LANG = os.environ.get("OCR_LANG", "es")

app = FastAPI(title="Basket-Live-Elite image-reader", version="1.0")

# ---------------------------------------------------------------------------
# Carga perezosa de motores: cada uno es opcional y se detecta en runtime.
# ---------------------------------------------------------------------------
_engines: dict[str, Any] = {}
_errors: dict[str, str] = {}


def _paddle():
    if "paddle" not in _engines and "paddle" not in _errors:
        try:
            from paddleocr import PaddleOCR  # type: ignore

            _engines["paddle"] = PaddleOCR(
                lang=OCR_LANG,
                use_doc_orientation_classify=False,
                use_doc_unwarping=False,
                use_textline_orientation=False,
            )
        except Exception as e:  # noqa: BLE001
            _errors["paddle"] = f"{type(e).__name__}: {e}"[:300]
    return _engines.get("paddle")


def _structure():
    if "structure" not in _engines and "structure" not in _errors:
        try:
            from paddleocr import PPStructureV3  # type: ignore

            _engines["structure"] = PPStructureV3(
                lang=OCR_LANG,
                use_doc_orientation_classify=False,
                use_doc_unwarping=False,
                use_table_recognition=False,
                use_formula_recognition=False,
                use_chart_recognition=False,
                use_seal_recognition=False,
            )
        except Exception as e:  # noqa: BLE001
            _errors["structure"] = f"{type(e).__name__}: {e}"[:300]
    return _engines.get("structure")


def _rapid():
    if "rapid" not in _engines and "rapid" not in _errors:
        try:
            from rapidocr_onnxruntime import RapidOCR  # type: ignore

            _engines["rapid"] = RapidOCR()
        except Exception as e:  # noqa: BLE001
            _errors["rapid"] = f"{type(e).__name__}: {e}"[:300]
    return _engines.get("rapid")


def _tesseract_ok() -> bool:
    if "tesseract" not in _engines and "tesseract" not in _errors:
        try:
            import pytesseract  # type: ignore

            pytesseract.get_tesseract_version()
            _engines["tesseract"] = pytesseract
        except Exception as e:  # noqa: BLE001
            _errors["tesseract"] = f"{type(e).__name__}: {e}"[:300]
    return "tesseract" in _engines


# ---------------------------------------------------------------------------
# Utilidades
# ---------------------------------------------------------------------------
def _decode(b64: str) -> Image.Image:
    if "," in b64[:100] and b64.strip().startswith("data:"):
        b64 = b64.split(",", 1)[1]
    try:
        img = Image.open(io.BytesIO(base64.b64decode(b64)))
    except Exception as e:  # noqa: BLE001
        raise HTTPException(400, f"imagen inválida: {e}") from e
    img = img.convert("RGB")
    w, h = img.size
    s = max(w, h)
    if s > MAX_SIDE:
        f = MAX_SIDE / s
        img = img.resize((round(w * f), round(h * f)), Image.LANCZOS)
    return img


def _tok(text: str, score: float, box) -> Optional[dict]:
    text = str(text or "").strip()
    if not text:
        return None
    arr = np.asarray(box, dtype=float).reshape(-1)
    if arr.size == 4:
        x0, y0, x1, y1 = arr.tolist()
    else:
        pts = arr.reshape(-1, 2)
        x0, y0 = pts.min(axis=0).tolist()
        x1, y1 = pts.max(axis=0).tolist()
    return {"text": text, "conf": round(float(score), 4), "bbox": [round(x0, 1), round(y0, 1), round(x1, 1), round(y1, 1)]}


def _paddle_tokens(res_list) -> list[dict]:
    """PaddleOCR 3.x: predict() devuelve objetos tipo dict con rec_texts / rec_scores / rec_boxes."""
    out: list[dict] = []
    for res in res_list or []:
        r = res.json.get("res", res) if hasattr(res, "json") else res
        if isinstance(r, dict) and "overall_ocr_res" in r:  # PP-StructureV3
            r = r["overall_ocr_res"]
        texts = r.get("rec_texts", []) or []
        scores = r.get("rec_scores", []) or []
        boxes = r.get("rec_boxes", None)
        if boxes is None or len(boxes) == 0:
            boxes = r.get("rec_polys", []) or r.get("dt_polys", [])
        for t, s, b in zip(texts, scores, boxes):
            tk = _tok(t, s, b)
            if tk:
                out.append(tk)
    return out


def run_paddle(img: Image.Image) -> list[dict]:
    eng = _paddle()
    if eng is None:
        raise RuntimeError(_errors.get("paddle", "PaddleOCR no disponible"))
    return _paddle_tokens(eng.predict(np.array(img)[:, :, ::-1]))


def run_structure(img: Image.Image) -> list[dict]:
    eng = _structure()
    if eng is None:
        raise RuntimeError(_errors.get("structure", "PP-StructureV3 no disponible"))
    return _paddle_tokens(eng.predict(np.array(img)[:, :, ::-1]))


def run_rapid(img: Image.Image) -> list[dict]:
    eng = _rapid()
    if eng is None:
        raise RuntimeError(_errors.get("rapid", "RapidOCR no disponible"))
    res, _ = eng(np.array(img)[:, :, ::-1])
    return [t for t in (_tok(tx, sc, box) for box, tx, sc in (res or [])) if t]


def run_tesseract(img: Image.Image) -> list[dict]:
    """Tesseract como lectura secundaria: lee bien los marcadores en cajas que otros motores pierden."""
    if not _tesseract_ok():
        return []
    pt = _engines["tesseract"]
    langs = os.environ.get("TESS_LANG", "spa+eng")
    d = pt.image_to_data(img, lang=langs, config="--psm 11 -c preserve_interword_spaces=1", output_type=pt.Output.DICT)
    out = []
    for i, t in enumerate(d["text"]):
        c = float(d["conf"][i])
        if not str(t).strip() or c < 0:
            continue
        x, y, w, h = d["left"][i], d["top"][i], d["width"][i], d["height"][i]
        out.append({"text": t.strip(), "conf": round(c / 100, 3), "bbox": [x, y, x + w, y + h]})
    return out


VLM_PROMPT = """Sos un lector de capturas de apps de apuestas deportivas. Devolvé SOLO JSON con esta forma:
{"league": str|null, "layout": "list"|"detail",
 "matches": [{"sport": "basketball"|"soccer"|"tennis"|"other", "league": str|null,
   "status": "live"|"prematch"|"finished",
   "home": {"name": str}, "away": {"name": str},
   "score": {"home": int, "away": int} | null,
   "clock": {"period": int|null, "periodLabel": str|null, "clock": "MM:SS"|null, "minute": int|null},
   "format": {"periods": int, "periodLength": int} | null,
   "markets": [{"name": str, "type": "moneyline"|"spread"|"total"|"1x2"|"double_chance"|"other",
      "line": number|null,
      "selections": [{"label": str, "odds": number, "line": number|null}]}]}]}
Usá cuotas decimales tal como se ven. No inventes datos que no estén en la imagen."""


def run_vlm(img: Image.Image) -> dict:
    if not OLLAMA_URL:
        raise RuntimeError("OLLAMA_URL no configurado")
    import urllib.request

    buf = io.BytesIO()
    img.save(buf, format="PNG")
    body = json.dumps({
        "model": VLM_MODEL,
        "prompt": VLM_PROMPT,
        "images": [base64.b64encode(buf.getvalue()).decode()],
        "format": "json",
        "stream": False,
        "options": {"temperature": 0},
    }).encode()
    req = urllib.request.Request(f"{OLLAMA_URL}/api/generate", data=body, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=float(os.environ.get("VLM_TIMEOUT", "120"))) as r:
        txt = json.loads(r.read().decode()).get("response", "")
    m = re.search(r"\{.*\}", txt, re.S)
    if not m:
        raise RuntimeError("el VLM no devolvió JSON")
    return json.loads(m.group(0))


ENGINES = {"paddle": run_paddle, "structure": run_structure, "rapid": run_rapid, "tesseract": run_tesseract}


# ---------------------------------------------------------------------------
# API
# ---------------------------------------------------------------------------
class ReadReq(BaseModel):
    image: str
    engine: str = "auto"
    secondary: bool = True  # agregar Tesseract como segunda lectura


@app.get("/health")
def health():
    for f in (_paddle, _rapid, _tesseract_ok):
        f()
    return {
        "ok": True,
        "engines": {k: (k in _engines) for k in ("paddle", "rapid", "tesseract")},
        "vlm": bool(OLLAMA_URL),
        "errors": _errors,
    }


@app.post("/read")
def read(req: ReadReq):
    t0 = time.time()
    img = _decode(req.image)
    w, h = img.size
    out: dict[str, Any] = {"width": w, "height": h, "errors": {}}

    if req.engine == "vlm":
        try:
            out["structured"] = run_vlm(img)
            out["engine"] = f"vlm:{VLM_MODEL}"
        except Exception as e:  # noqa: BLE001
            out["errors"]["vlm"] = str(e)[:300]

    order = ["paddle", "rapid"] if req.engine in ("auto", "vlm") else [req.engine]
    if req.engine == "structure":
        order = ["structure", "paddle", "rapid"]
    tokens: list[dict] = []
    for name in order:
        fn = ENGINES.get(name)
        if not fn:
            raise HTTPException(400, f"motor desconocido: {name}")
        try:
            tokens = fn(img)
            if tokens:
                out.setdefault("engine", name)
                out["primary"] = name
                break
        except Exception as e:  # noqa: BLE001
            out["errors"][name] = str(e)[:300]
    out["tokens"] = tokens
    if req.secondary and out.get("primary") != "tesseract":
        try:
            out["tokensSecondary"] = run_tesseract(img)
        except Exception as e:  # noqa: BLE001
            out["errors"]["tesseract"] = str(e)[:300]
    if not tokens and "structured" not in out:
        raise HTTPException(503, {"message": "ningún motor OCR disponible", "errors": out["errors"]})
    out.setdefault("engine", out.get("primary", "none"))
    out["ms"] = round((time.time() - t0) * 1000)
    return out


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=int(os.environ.get("PORT", "8765")))
