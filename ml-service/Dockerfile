FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1

RUN apt-get update && apt-get install -y --no-install-recommends \
    libgl1 \
    libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# PyTorch 2.5.1+cu121 retains Pascal (sm_61) kernels for the GTX 1080 while working on CPU too.
RUN pip install --index-url https://download.pytorch.org/whl/cu121 torch==2.5.1+cu121

COPY requirements.txt .
RUN pip install -r requirements.txt

ENV PYTHONPATH=/app
COPY app ./app
COPY tests ./tests

EXPOSE 8787

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8787"]
