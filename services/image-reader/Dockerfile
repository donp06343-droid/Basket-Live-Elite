# Servicio OCR opcional para Basket-Live-Elite.
#   docker build -t ble-image-reader .                       (liviano: RapidOCR + Tesseract)
#   docker build -t ble-image-reader --build-arg PADDLE=1 .  (con PaddleOCR + PP-StructureV3)
FROM python:3.11-slim
ARG PADDLE=0
RUN apt-get update && apt-get install -y --no-install-recommends \
      tesseract-ocr tesseract-ocr-spa tesseract-ocr-eng libgl1 libglib2.0-0 libgomp1 \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements*.txt ./
RUN if [ "$PADDLE" = "1" ]; then pip install --no-cache-dir -r requirements-paddle.txt; \
    else pip install --no-cache-dir -r requirements.txt; fi
COPY app.py .
ENV PORT=8765
EXPOSE 8765
CMD ["python", "app.py"]
