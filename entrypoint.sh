#!/bin/sh
# Met yt-dlp à jour à chaque démarrage (échec non bloquant), puis lance l'application.
if [ "${YTDLP_AUTO_UPDATE:-1}" = "1" ]; then
  echo "[nsc] Mise à jour de yt-dlp…"
  timeout 90 pip install -q -U "yt-dlp[default]" || echo "[nsc] Mise à jour ignorée (réseau indisponible)."
fi
exec uvicorn main:app --host 0.0.0.0 --port "${PORT:-8000}" --workers 1
