FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    ENV=production \
    DATA_DIR=/data \
    VIRTUAL_ENV=/opt/venv \
    PATH=/opt/venv/bin:/usr/local/bin:$PATH

RUN apt-get update && apt-get install -y --no-install-recommends \
        ffmpeg ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

# Deno : moteur JavaScript requis par yt-dlp pour YouTube
COPY --from=denoland/deno:bin /deno /usr/local/bin/deno

RUN useradd -r -u 10001 -m app && mkdir -p /data /app /opt/venv \
    && python -m venv /opt/venv && chown -R app:app /opt/venv /data /app
USER app
WORKDIR /app

COPY --chown=app:app requirements.txt .
RUN pip install --upgrade pip && pip install -r requirements.txt

COPY --chown=app:app . .
RUN chmod +x /app/entrypoint.sh

EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
    CMD curl -fsS http://127.0.0.1:${PORT:-8000}/health || exit 1

CMD ["/app/entrypoint.sh"]
