# syntax=docker/dockerfile:1
# Backend workers: virus scan, type check, A4 rebuild with footer, thumbnail, text and OCR. Handles hostile files (see hardening.py).
FROM docker.io/library/python:3.12-slim-bookworm@sha256:632b142d1919e68b62ff253ce73cec78dc0ea7ae7809f096f50e36311ac3d0b2
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 PORT=3000 JOB_TMP_DIR=/work
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends tesseract-ocr tesseract-ocr-eng fonts-liberation fonts-dejavu-core fonts-noto-core \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY pyproject.toml ./
COPY content_workers ./content_workers
RUN pip install --no-cache-dir --no-deps . && pip uninstall -y pip setuptools wheel 2>/dev/null; true
# The base image comes without Python's prepared files, and this container cannot write them: every job spent most of a second preparing them again.
RUN python -m compileall -q -j0 /usr/local/lib/python3.12 /app || true
# A user id no other container uses: the sandbox's process limit counts every process of this id on the whole machine.
RUN useradd --uid 18101 --no-create-home --shell /usr/sbin/nologin worker && mkdir /work && chown worker /work
USER worker
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=15s \
  CMD python -c "import urllib.request as u; u.urlopen('http://127.0.0.1:3000/healthz', timeout=3)"
CMD ["python", "-m", "content_workers.main"]
