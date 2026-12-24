import os
import uuid
import time
import shutil
import secrets
import socket
import ipaddress
import threading
import asyncio
import re
import base64
import unicodedata
from pathlib import Path
from urllib.parse import urlparse
from datetime import datetime, timezone, timedelta
from contextlib import asynccontextmanager

import httpx
from fastapi import FastAPI, UploadFile, File, Form, HTTPException, Request, BackgroundTasks
from fastapi.responses import FileResponse, RedirectResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from fastapi.middleware.cors import CORSMiddleware
from itsdangerous import URLSafeTimedSerializer, BadSignature, SignatureExpired
from supabase import create_client
import yt_dlp
import subprocess

# ---------- Configuration ----------
BASE = Path(__file__).resolve().parent
DATA = Path(os.getenv("DATA_DIR", "/tmp/nsc-converter"))
DATA.mkdir(parents=True, exist_ok=True)

MAX_UPLOAD_MB = int(os.getenv("MAX_UPLOAD_MB", "500"))
MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024
MAX_VIDEO_BYTES = int(os.getenv("MAX_VIDEO_BYTES", str(1024 * 1024 * 1024)))  # 1 Go
ALLOWED_EXTENSIONS = {".mp4", ".mkv", ".avi", ".mov", ".webm"}
# Liens directs : fichiers vidéo ou audio téléchargés tels quels (ou convertis en MP3)
DIRECT_EXTENSIONS = ALLOWED_EXTENSIONS | {".mp3", ".m4a", ".aac", ".wav", ".ogg", ".oga", ".flac", ".opus"}
CONTENT_TYPE_EXT = {
    "video/mp4": ".mp4", "video/webm": ".webm", "video/quicktime": ".mov",
    "video/x-matroska": ".mkv", "video/x-msvideo": ".avi",
    "audio/mpeg": ".mp3", "audio/mp4": ".m4a", "audio/x-m4a": ".m4a", "audio/aac": ".aac",
    "audio/wav": ".wav", "audio/x-wav": ".wav", "audio/ogg": ".ogg", "audio/flac": ".flac",
    "audio/webm": ".webm", "audio/opus": ".opus",
}
USER_AGENT = "Mozilla/5.0 (compatible; NSC-Converter/1.7; +https://nsc-converter.onrender.com)"
CLIENT_FETCH_MAX = 200 * 1024 * 1024  # au-delà, le navigateur ne charge pas le fichier en mémoire
MAX_BATCH_RATE = 30  # demandes par minute et par adresse (plusieurs fichiers à la fois)
OUTPUT_BUCKET = os.getenv("SUPABASE_STORAGE_BUCKET", "nsc-converter")
JOB_TTL_HOURS = int(os.getenv("JOB_TTL_HOURS", "6"))
MAX_CONCURRENT_JOBS = int(os.getenv("MAX_CONCURRENT_JOBS", "2"))
ENV = os.getenv("ENV", "production").lower()
COOKIE_SECURE = os.getenv("COOKIE_SECURE", "1" if ENV == "production" else "0") == "1"

# --- YouTube / yt-dlp : options de contournement des blocages « serveur » ---
# Cookies (format Netscape) : YT_COOKIES_B64 (base64) ou YT_COOKIES (texte brut).
# Proxy sortant (ex. proxy résidentiel) : YTDLP_PROXY=http://user:pass@hote:port
YTDLP_PROXY = os.getenv("YTDLP_PROXY", "").strip() or None
COOKIES_SRC = DATA / "cookies-source.txt"
_raw_cookies = ""
if os.getenv("YT_COOKIES_B64"):
    try:
        _raw_cookies = base64.b64decode(os.environ["YT_COOKIES_B64"]).decode("utf-8", "ignore")
    except Exception:
        print("YT_COOKIES_B64 invalide : ignoré")
elif os.getenv("YT_COOKIES"):
    _raw_cookies = os.environ["YT_COOKIES"].replace("\\n", "\n")
if _raw_cookies.strip():
    COOKIES_SRC.write_text(_raw_cookies, encoding="utf-8")
    COOKIES_SRC.chmod(0o600)
HAS_COOKIES = COOKIES_SRC.exists()
# YouTube est désactivé par défaut : les serveurs hébergés y sont bloqués.
# Mettre YOUTUBE_ENABLED=1 (idéalement avec YTDLP_PROXY) pour le réactiver.
YOUTUBE_ENABLED = os.getenv("YOUTUBE_ENABLED", "0").strip().lower() in {"1", "true", "yes", "oui"}
YOUTUBE_HOSTS = ("youtube.com", "youtu.be", "youtube-nocookie.com")
YOUTUBE_BLOCKED_MESSAGE = "Les liens YouTube ne sont pas pris en charge sur ce site"

SESSION_SECRET = os.getenv("SESSION_SECRET", "")
if not SESSION_SECRET or SESSION_SECRET == "change-this-secret-before-deploy" or len(SESSION_SECRET) < 32:
    raise RuntimeError(
        "SESSION_SECRET manquant ou trop faible (min 32 caractères). "
        "Définissez une valeur aléatoire, ex: python -c \"import secrets;print(secrets.token_urlsafe(48))\""
    )

ADMIN_PASSWORD = os.getenv("ADMIN_PASSWORD", "")
if not ADMIN_PASSWORD or len(ADMIN_PASSWORD) < 10:
    raise RuntimeError("ADMIN_PASSWORD manquant ou trop faible (min 10 caractères)")

serializer = URLSafeTimedSerializer(SESSION_SECRET)
supabase = None
if os.getenv("SUPABASE_URL") and os.getenv("SUPABASE_SERVICE_ROLE_KEY"):
    supabase = create_client(os.environ["SUPABASE_URL"], os.environ["SUPABASE_SERVICE_ROLE_KEY"])

# ---------- État global (thread-safe) ----------
jobs: dict[str, dict] = {}
jobs_lock = threading.Lock()
rate_hits: dict[str, list[float]] = {}
rate_lock = threading.Lock()
semaphore = threading.BoundedSemaphore(MAX_CONCURRENT_JOBS)


# ---------- Utilitaires ----------
def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def rate_limit(request: Request, limit: int = 8, window: int = 60, bucket: str = "") -> None:
    ip = (request.client.host if request.client else "unknown") + bucket
    current = time.time()
    with rate_lock:
        hits = [t for t in rate_hits.get(ip, []) if current - t < window]
        if len(hits) >= limit:
            raise HTTPException(429, "Trop de demandes, réessayez dans une minute")
        hits.append(current)
        rate_hits[ip] = hits


def admin_ok(request: Request) -> bool:
    token = request.cookies.get("nsc_admin")
    if not token:
        return False
    try:
        data = serializer.loads(token, max_age=60 * 60 * 12)
        return data.get("role") == "admin"
    except (BadSignature, SignatureExpired):
        return False


def require_admin(request: Request) -> None:
    if not admin_ok(request):
        raise HTTPException(401, "Connexion administrateur requise")


def log_job(job: dict) -> None:
    if not supabase:
        return
    try:
        row = {
            "id": job["id"],
            "kind": job["kind"],
            "source_name": job.get("source_name"),
            "status": job["status"],
            "progress": int(job.get("progress", 0)),
            "created_at": job["created_at"],
            "finished_at": job.get("finished_at"),
            "error": job.get("error"),
        }
        for extra in ("filename", "file_size", "storage_path"):
            if job.get(extra) is not None:
                row[extra] = job[extra]
        supabase.table("conversions").upsert(row).execute()
    except Exception as exc:
        print("Supabase log error:", str(exc)[:300])


def log_error(job: dict, exc: Exception) -> None:
    if not supabase:
        return
    try:
        supabase.table("error_logs").insert({
            "job_id": job["id"],
            "kind": job["kind"],
            "message": str(exc)[:1000],
            "created_at": now_iso(),
        }).execute()
    except Exception as e:
        print("Supabase error_log insert failed:", str(e)[:200])


def _safe_name(name: str) -> str:
    """Nom de fichier sûr : accents retirés (é -> e), caractères spéciaux remplacés"""
    plain = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode("ascii")
    return re.sub(r"[^A-Za-z0-9._ -]", "_", plain).strip(" .")[:180] or "fichier"


def save_output(path: Path, job: dict) -> None:
    job["filename"] = path.name
    job["file_size"] = path.stat().st_size
    # Le bouton « Télécharger » pointe toujours vers cette route du site :
    # le navigateur reçoit le fichier en pièce jointe, sans ouvrir d'autre page.
    job["download_url"] = f"/api/jobs/{job['id']}/download"
    if supabase:
        try:
            key = f"{job['id']}/{_safe_name(path.name)}"
            content_type = "audio/mpeg" if path.suffix.lower() == ".mp3" else "video/mp4"
            with path.open("rb") as f:
                supabase.storage.from_(OUTPUT_BUCKET).upload(
                    key, f, {"content-type": content_type, "upsert": "true"}
                )
            job["storage_path"] = key
        except Exception as exc:
            print("Supabase storage error:", str(exc)[:300])


def finish(job: dict, output: Path) -> None:
    job["status"] = "completed"
    job["progress"] = 100
    job["finished_at"] = now_iso()
    save_output(output, job)
    log_job(job)


def fail(job: dict, exc: Exception, message: str | None = None) -> None:
    job["status"] = "failed"
    job["error"] = (message or str(exc))[:500]
    job["finished_at"] = now_iso()
    log_job(job)
    log_error(job, exc)


# ---------- Anti-SSRF ----------
def _ip_is_public(ip_str: str) -> bool:
    try:
        ip = ipaddress.ip_address(ip_str)
    except ValueError:
        return False
    return ip.is_global and not ip.is_private and not ip.is_loopback and not ip.is_link_local


def check_public_url(url: str) -> str:
    parsed = urlparse(url)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise HTTPException(400, "Utilisez une adresse HTTP(S) valide")
    host = parsed.hostname.lower()
    blocked = {"localhost", "127.0.0.1", "0.0.0.0", "::1", "metadata.google.internal"}
    if host in blocked:
        raise HTTPException(400, "Adresse non autorisée")
    try:
        infos = socket.getaddrinfo(host, None)
    except socket.gaierror:
        raise HTTPException(400, "Nom de domaine inaccessible")
    for item in infos:
        if not _ip_is_public(item[4][0]):
            raise HTTPException(400, "Cette adresse n'est pas autorisée")
    return url


async def check_public_url_final(url: str) -> str:
    """Suit jusqu'à 3 redirections et vérifie que chaque cible est publique (anti-SSRF)"""
    check_public_url(url)
    current = url
    try:
        async with httpx.AsyncClient(follow_redirects=False, timeout=8.0) as client:
            for _ in range(3):
                r = await client.head(current)
                if r.status_code in (301, 302, 303, 307, 308):
                    loc = r.headers.get("location")
                    if not loc:
                        break
                    current = str(httpx.URL(current).join(loc))
                    check_public_url(current)
                else:
                    break
    except httpx.HTTPError as exc:
        raise HTTPException(400, f"Impossible de vérifier l'URL : {exc.__class__.__name__}")
    return current


# ---------- Liens directs et durées ----------
def parse_time(value: str | None) -> float | None:
    """Accepte « 90 », « 1:30 », « 01:02:03 » ou « 1:30.5 » ; retourne des secondes"""
    v = (value or "").strip().replace(",", ".")
    if not v:
        return None
    parts = v.split(":")
    if len(parts) > 3:
        raise HTTPException(400, "Durée invalide, utilisez le format minutes:secondes, par exemple 1:30")
    try:
        nums = [float(p) for p in parts]
    except ValueError:
        raise HTTPException(400, "Durée invalide, utilisez le format minutes:secondes, par exemple 1:30")
    if any(n < 0 for n in nums):
        raise HTTPException(400, "Durée invalide")
    total = 0.0
    for n in nums:
        total = total * 60 + n
    return total


def _direct_filename(content_disposition: str | None, url: str, ctype: str) -> str:
    from urllib.parse import unquote
    name = ""
    if content_disposition:
        m = re.search(r"filename\*=(?:UTF-8'')?([^;]+)", content_disposition, re.I) or \
            re.search(r'filename="?([^";]+)"?', content_disposition, re.I)
        if m:
            name = unquote(m.group(1).strip().strip('"'))
    if not name:
        name = unquote(Path(urlparse(url).path).name)
    name = _safe_name(name) if name else "fichier"
    if Path(name).suffix.lower() not in DIRECT_EXTENSIONS:
        ext = CONTENT_TYPE_EXT.get(ctype)
        if ext:
            name = f"{Path(name).stem or 'fichier'}{ext}"
    return name


def is_youtube_url(url: str) -> bool:
    host = (urlparse(url).hostname or "").lower()
    return any(host == h or host.endswith("." + h) for h in YOUTUBE_HOSTS)


def refuse_youtube_if_disabled(url: str) -> None:
    if not YOUTUBE_ENABLED and is_youtube_url(url):
        raise HTTPException(400, YOUTUBE_BLOCKED_MESSAGE)


async def probe_url(url: str, origin: str | None = None) -> dict:
    """Examine un lien sans le télécharger : lien direct vers un média ou page web ?
    Chaque redirection est revérifiée (anti-SSRF)"""
    check_public_url(url)
    current = url
    status, headers = 0, {}
    try:
        probe_headers = {"User-Agent": USER_AGENT}
        if origin:
            probe_headers["Origin"] = origin  # permet de lire la réponse CORS du site d'origine
        async with httpx.AsyncClient(
            follow_redirects=False, timeout=8.0, headers=probe_headers
        ) as client:
            for _ in range(5):
                r = await client.head(current)
                status, headers = r.status_code, r.headers
                if status in (400, 403, 405, 501):  # HEAD refusé : on lit seulement les en-têtes en GET
                    async with client.stream("GET", current) as g:
                        status, headers = g.status_code, g.headers
                if status in (301, 302, 303, 307, 308):
                    loc = headers.get("location")
                    if not loc:
                        break
                    current = str(httpx.URL(current).join(loc))
                    check_public_url(current)
                    continue
                break
    except httpx.HTTPError as exc:
        raise HTTPException(400, f"Impossible de joindre ce lien ({exc.__class__.__name__})")
    ctype = (headers.get("content-type") or "").split(";")[0].strip().lower()
    try:
        size = int(headers.get("content-length") or 0)
    except ValueError:
        size = 0
    path_ext = Path(urlparse(current).path).suffix.lower()
    is_media_type = ctype.startswith(("video/", "audio/")) and ctype != "video/mp2t" or ctype in {"application/octet-stream", "binary/octet-stream"} and path_ext in DIRECT_EXTENSIONS
    direct = status < 400 and (is_media_type or (path_ext in DIRECT_EXTENSIONS and not ctype.startswith("text/")))
    name = _direct_filename(headers.get("content-disposition"), current, ctype) if direct else ""
    if direct and Path(name).suffix.lower() not in DIRECT_EXTENSIONS:
        direct = False
    acao = (headers.get("access-control-allow-origin") or "").strip()
    cors = bool(acao) and (acao == "*" or (origin is not None and acao.rstrip("/") == origin.rstrip("/")))
    attachment = (headers.get("content-disposition") or "").strip().lower().startswith("attachment")
    return {"final": current, "direct": direct, "ctype": ctype, "size": size, "name": name,
            "cors": cors, "attachment": attachment}


def client_download_method(info: dict, quality: str) -> str | None:
    """Décide si le navigateur peut télécharger lui-même le fichier (sinon : le serveur s'en charge).
    « fetch » : lecture directe autorisée par le site d'origine (CORS), avec progression.
    « frame » : le site d'origine impose un téléchargement en pièce jointe.
    None      : passage par le serveur (MP3, page vidéo, site qui n'autorise pas le navigateur)."""
    if quality == "mp3" or not info.get("direct"):
        return None
    size = info.get("size") or 0
    if info.get("cors") and size <= CLIENT_FETCH_MAX:
        return "fetch"
    if info.get("attachment"):
        return "frame"
    return None


# ---------- yt-dlp ----------
_ANSI_RE = re.compile(r"\x1b\[[0-9;]*m")


def friendly_ytdlp_error(exc: Exception) -> str:
    """Traduit les erreurs techniques de yt-dlp en messages clairs en français"""
    raw = _ANSI_RE.sub("", str(exc))
    low = raw.lower()
    print(f"[yt-dlp {yt_dlp.version.__version__}] erreur brute : {raw[:600]}")
    if ("failed to extract any player response" in low or "player response" in low
            or "not a bot" in low or "sign in to confirm" in low):
        # Message public (visiteurs) ; le détail pour l'administrateur est dans les logs.
        print("[nsc] YouTube refuse ce serveur (adresse de datacenter probable). "
              "Solution fiable : proxy résidentiel via YTDLP_PROXY")
        return ("Le téléchargement depuis YouTube est momentanément indisponible sur ce serveur, "
                "mais vous pouvez toujours convertir un fichier vidéo en MP3 avec l'onglet « Convertir en MP3 »")
    if "private video" in low:
        return "Cette vidéo est privée : elle ne peut pas être téléchargée"
    if "members-only" in low or "join this channel" in low:
        return "Cette vidéo est réservée aux membres de la chaîne"
    if "age" in low and ("restricted" in low or "confirm your age" in low):
        return "Cette vidéo est soumise à une restriction d'âge et nécessite une connexion"
    if "live event" in low or "is live" in low or "premieres in" in low:
        return "Les directs et les premières à venir ne sont pas pris en charge"
    if "copyright" in low or "blocked it" in low or "country" in low:
        return "Cette vidéo est bloquée (droits d'auteur ou restriction géographique)"
    if "this video is not available" in low or "video unavailable" in low:
        return ("Cette vidéo n'est pas accessible depuis le serveur : elle est supprimée, "
                "restreinte, ou YouTube bloque ce serveur, essayez une autre vidéo")
    if "http error 403" in low or "http error 429" in low:
        return "YouTube a temporairement refusé la requête, réessayez dans quelques minutes"
    if "requested format is not available" in low:
        return "Cette qualité n'est pas disponible pour cette vidéo, choisissez « Meilleure qualité »"
    if "unsupported url" in low:
        return "Ce lien n'est pas pris en charge, collez l'adresse d'une vidéo"
    if "larger than max-filesize" in low or "max-filesize" in low:
        return "La vidéo dépasse la taille maximale autorisée"
    return "Le téléchargement a échoué : " + raw.replace("ERROR: ", "")[:300]


def _js_runtimes() -> dict:
    runtimes: dict = {}
    for name in ("deno", "node", "bun"):
        path = shutil.which(name)
        if path:
            runtimes[name] = {"path": path}
    return runtimes


def base_ydl_opts(folder: Path | None = None) -> dict:
    """Options communes yt-dlp (aperçu et téléchargement)"""
    opts: dict = {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "socket_timeout": 30,
        "retries": 3,
        "extractor_retries": 2,
        # Défis JavaScript de YouTube : moteur Deno + composants EJS
        "js_runtimes": _js_runtimes() or {"deno": {}},
        "remote_components": ["ejs:github"],
    }
    if YTDLP_PROXY:
        opts["proxy"] = YTDLP_PROXY
    if HAS_COOKIES:
        # Copie par tâche : yt-dlp peut réécrire le fichier de cookies.
        target = (folder or DATA) / f"cookies-{uuid.uuid4().hex[:8]}.txt"
        shutil.copyfile(COOKIES_SRC, target)
        target.chmod(0o600)
        opts["cookiefile"] = str(target)
    return opts


def _progress_hook(job: dict):
    last = {"t": 0.0}

    def hook(d):
        if d.get("status") != "downloading":
            return
        total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
        done = d.get("downloaded_bytes", 0)
        if total:
            pct = min(95, int(done / total * 90) + 5)
            job["progress"] = pct
        t = time.time()
        if t - last["t"] > 2:  # throttle DB logs
            last["t"] = t
            log_job(job)

    return hook


QUALITIES = {
    "best": "bv*+ba/b",
    "1080": "bv*[height<=1080]+ba/b[height<=1080]",
    "720": "bv*[height<=720]+ba/b[height<=720]",
    "480": "bv*[height<=480]+ba/b[height<=480]",
    "audio": "bestaudio/best",
    "mp3": "bestaudio/best",
}


def run_youtube(job: dict, url: str, quality: str) -> None:
    with semaphore:
        folder = DATA / job["id"]
        folder.mkdir(parents=True, exist_ok=True)
        try:
            job["status"] = "processing"
            job["progress"] = 2
            log_job(job)
            opts = base_ydl_opts(folder)
            opts.update({
                "format": QUALITIES.get(quality, QUALITIES["best"]),
                "outtmpl": str(folder / "%(title).120B [%(id)s].%(ext)s"),
                "restrictfilenames": True,
                "max_filesize": MAX_VIDEO_BYTES,
                "merge_output_format": "mp4",
                "progress_hooks": [_progress_hook(job)],
            })
            if quality == "mp3":
                opts["postprocessors"] = [{
                    "key": "FFmpegExtractAudio",
                    "preferredcodec": "mp3",
                    "preferredquality": "192",
                }]
            with yt_dlp.YoutubeDL(opts) as ydl:
                info = ydl.extract_info(url, download=True)
                job["source_name"] = (info.get("title") or "Vidéo")[:200]
            candidates = [
                p for p in folder.iterdir()
                if p.is_file() and not p.name.startswith("cookies-")
            ]
            if not candidates:
                raise RuntimeError(
                    "Aucun fichier produit, la vidéo dépasse peut-être la taille maximale autorisée"
                )
            finish(job, max(candidates, key=lambda p: p.stat().st_size))
        except Exception as exc:
            fail(job, exc, friendly_ytdlp_error(exc))
        finally:
            for c in folder.glob("cookies-*.txt"):
                c.unlink(missing_ok=True)


def fetch_preview(url: str) -> dict:
    opts = base_ydl_opts()
    opts["skip_download"] = True
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)
    finally:
        if opts.get("cookiefile"):
            Path(opts["cookiefile"]).unlink(missing_ok=True)
    if not info:
        raise RuntimeError("Aucune information trouvée")
    return {
        "title": (info.get("title") or "Vidéo")[:200],
        "uploader": (info.get("uploader") or info.get("channel") or "")[:120],
        "duration": info.get("duration"),
        "thumbnail": info.get("thumbnail"),
    }


# ---------- FFmpeg MP3 avec progression réelle ----------
_DUR_RE = re.compile(r"Duration:\s*(\d+):(\d+):(\d+)\.(\d+)")
_OUT_RE = re.compile(r"out_time_ms=(\d+)")


def _probe_duration(path: Path) -> float:
    try:
        r = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration",
             "-of", "default=noprint_wrappers=1:nokey=1", str(path)],
            capture_output=True, text=True, timeout=30,
        )
        return float((r.stdout or "0").strip() or 0)
    except Exception:
        return 0.0


def _ffmpeg_mp3(job: dict, input_path: Path, output: Path, q: int,
                start: float | None = None, end: float | None = None,
                base: int = 5, span: int = 93) -> None:
    """Convertit en MP3 (avec découpe facultative) en mettant à jour la progression"""
    q = max(0, min(9, int(q)))
    total = _probe_duration(input_path)
    length = (end - (start or 0)) if end is not None else None
    if length is not None and length <= 0:
        raise RuntimeError("La fin doit être située après le début")
    play = max(0.0, total - (start or 0)) if total else 0.0
    if length is not None:
        play = min(play, length) if play else length
    cmd = ["ffmpeg", "-nostdin", "-y"]
    if start:
        cmd += ["-ss", f"{start:.3f}"]
    cmd += ["-i", str(input_path)]
    if length is not None:
        cmd += ["-t", f"{length:.3f}"]
    cmd += ["-vn", "-codec:a", "libmp3lame", "-q:a", str(q),
            "-progress", "pipe:1", "-loglevel", "error", str(output)]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    last_log = 0.0
    assert proc.stdout is not None
    for line in proc.stdout:
        m = _OUT_RE.search(line)
        if m and play > 0:
            secs = int(m.group(1)) / 1_000_000
            job["progress"] = min(base + span, base + int(secs / play * span))
            t = time.time()
            if t - last_log > 2:
                last_log = t
                log_job(job)
    proc.wait(timeout=60 * 60)
    if proc.returncode != 0:
        stderr = proc.stderr.read() if proc.stderr else ""
        raise RuntimeError((stderr or "Erreur FFmpeg")[-700:])
    if not output.exists() or output.stat().st_size == 0:
        raise RuntimeError("FFmpeg n'a produit aucun fichier, le fichier est peut-être sans piste audio")


def run_mp3(job: dict, input_path: Path, quality: int,
            start: float | None = None, end: float | None = None) -> None:
    with semaphore:
        stem = _safe_name(Path(job.get("source_name") or "audio").stem) or "audio"
        output = input_path.with_name(f"{stem}.mp3")
        if output == input_path:
            output = input_path.with_name(f"{stem}-mp3.mp3")
        try:
            job["status"] = "processing"
            job["progress"] = 5
            log_job(job)
            _ffmpeg_mp3(job, input_path, output, quality, start, end)
            finish(job, output)
        except subprocess.TimeoutExpired:
            fail(job, RuntimeError("La conversion a dépassé la durée maximale autorisée"))
        except Exception as exc:
            fail(job, exc)
        finally:
            try:
                input_path.unlink(missing_ok=True)
            except Exception:
                pass


def run_direct(job: dict, url: str, quality: str) -> None:
    """Télécharge un fichier média depuis un lien direct (sans yt-dlp), puis le convertit en MP3 si demandé"""
    to_mp3 = quality == "mp3"
    dl_span = 55 if to_mp3 else 95
    with semaphore:
        folder = DATA / job["id"]
        folder.mkdir(parents=True, exist_ok=True)
        try:
            job["status"] = "processing"
            job["progress"] = 2
            log_job(job)
            path: Path | None = None
            current = url
            with httpx.Client(
                follow_redirects=False,
                timeout=httpx.Timeout(30.0, read=60.0),
                headers={"User-Agent": USER_AGENT},
            ) as client:
                for _ in range(5):
                    check_public_url(current)
                    with client.stream("GET", current) as r:
                        if r.status_code in (301, 302, 303, 307, 308):
                            loc = r.headers.get("location")
                            if not loc:
                                raise RuntimeError("Redirection invalide")
                            current = str(httpx.URL(current).join(loc))
                            continue
                        if r.status_code >= 400:
                            raise RuntimeError(f"Le serveur distant a refusé la requête (code {r.status_code})")
                        ctype = (r.headers.get("content-type") or "").split(";")[0].strip().lower()
                        name = _direct_filename(r.headers.get("content-disposition"), current, ctype)
                        if Path(name).suffix.lower() not in DIRECT_EXTENSIONS:
                            raise RuntimeError("Ce lien ne mène pas à un fichier vidéo ou audio pris en charge")
                        try:
                            total = int(r.headers.get("content-length") or 0)
                        except ValueError:
                            total = 0
                        if total and total > MAX_VIDEO_BYTES:
                            raise RuntimeError("Le fichier dépasse la taille maximale autorisée")
                        path = folder / name
                        done, last_log = 0, 0.0
                        with path.open("wb") as out:
                            for chunk in r.iter_bytes(256 * 1024):
                                done += len(chunk)
                                if done > MAX_VIDEO_BYTES:
                                    raise RuntimeError("Le fichier dépasse la taille maximale autorisée")
                                out.write(chunk)
                                if total:
                                    job["progress"] = max(job["progress"], 2 + int(done / total * (dl_span - 2)))
                                t = time.time()
                                if t - last_log > 2:
                                    last_log = t
                                    log_job(job)
                        break
                else:
                    raise RuntimeError("Trop de redirections")
            if path is None or not path.exists() or path.stat().st_size == 0:
                raise RuntimeError("Aucun fichier reçu")
            job["source_name"] = path.name[:200]
            if to_mp3 and path.suffix.lower() != ".mp3":
                output = path.with_name(f"{path.stem}.mp3")
                job["progress"] = max(job["progress"], dl_span)
                log_job(job)
                _ffmpeg_mp3(job, path, output, 2, base=dl_span, span=98 - dl_span)
                path.unlink(missing_ok=True)
                path = output
            finish(job, path)
        except subprocess.TimeoutExpired:
            fail(job, RuntimeError("La conversion a dépassé la durée maximale autorisée"))
        except HTTPException as exc:
            fail(job, RuntimeError(str(exc.detail)), str(exc.detail))
        except RuntimeError as exc:
            fail(job, exc)
        except httpx.HTTPError as exc:
            fail(job, exc, f"Impossible de télécharger ce fichier ({exc.__class__.__name__})")
        except Exception as exc:
            fail(job, exc, "Le téléchargement a échoué, vérifiez le lien et réessayez")


# ---------- Nettoyage périodique ----------
async def _cleanup_loop() -> None:
    while True:
        try:
            cutoff = time.time() - JOB_TTL_HOURS * 3600
            for folder in DATA.iterdir():
                if not folder.is_dir():
                    continue
                try:
                    mtime = folder.stat().st_mtime
                except FileNotFoundError:
                    continue
                if mtime < cutoff:
                    shutil.rmtree(folder, ignore_errors=True)
                    with jobs_lock:
                        jobs.pop(folder.name, None)
            # Purge des entrées de rate limit vieilles de plus de 10 min
            cutoff_rl = time.time() - 600
            with rate_lock:
                for ip in list(rate_hits.keys()):
                    rate_hits[ip] = [t for t in rate_hits[ip] if t > cutoff_rl]
                    if not rate_hits[ip]:
                        rate_hits.pop(ip, None)
        except Exception as exc:
            print("Cleanup loop error:", str(exc)[:200])
        await asyncio.sleep(1800)  # 30 min


@asynccontextmanager
async def lifespan(app: FastAPI):
    task = asyncio.create_task(_cleanup_loop())
    try:
        yield
    finally:
        task.cancel()


app = FastAPI(title="NSC Converter", version="1.2.0", lifespan=lifespan)

_cors = os.getenv("ALLOWED_ORIGINS", "").strip()
if _cors:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=[o.strip() for o in _cors.split(",") if o.strip()],
        allow_credentials=False,
        allow_methods=["GET", "POST"],
        allow_headers=["Content-Type"],
    )

app.mount("/static", StaticFiles(directory=str(BASE / "static")), name="static")


# ---------- Routes ----------
@app.get("/")
def home():
    return FileResponse(BASE / "static" / "index.html")


@app.get("/admin")
def admin_page():
    return FileResponse(BASE / "static" / "admin.html")


@app.get("/favicon.ico", include_in_schema=False)
def favicon():
    return FileResponse(BASE / "static" / "brand" / "favicon.svg", media_type="image/svg+xml")


@app.get("/health")
def health():
    return {
        "status": "ok",
        "yt_dlp": yt_dlp.version.__version__,
        "js_runtimes": sorted(_js_runtimes().keys()),
        "youtube_cookies": HAS_COOKIES,
        "supabase": bool(supabase),
        "env": ENV,
        "max_upload_mb": MAX_UPLOAD_MB,
        "max_concurrent_jobs": MAX_CONCURRENT_JOBS,
    }


@app.get("/api/config")
def public_config():
    return {
        "max_upload_mb": MAX_UPLOAD_MB,
        "allowed_extensions": sorted(ALLOWED_EXTENSIONS),
        "max_video_mb": MAX_VIDEO_BYTES // (1024 * 1024),
        "youtube_enabled": YOUTUBE_ENABLED,
    }


@app.post("/api/admin/login")
async def admin_login(request: Request):
    rate_limit(request, limit=5)
    body = await request.json()
    password = str(body.get("password", ""))
    if not secrets.compare_digest(password, ADMIN_PASSWORD):
        raise HTTPException(401, "Mot de passe incorrect")
    token = serializer.dumps({"role": "admin"})
    response = JSONResponse({"ok": True})
    response.set_cookie(
        "nsc_admin", token, httponly=True, secure=COOKIE_SECURE,
        samesite="lax", max_age=43200, path="/",
    )
    return response


@app.post("/api/admin/logout")
def admin_logout():
    response = JSONResponse({"ok": True})
    response.delete_cookie("nsc_admin", path="/")
    return response


@app.get("/api/admin/me")
def admin_me(request: Request):
    return {"authenticated": admin_ok(request)}


@app.get("/api/admin/jobs")
def admin_jobs(request: Request, q: str = "", status: str = "", kind: str = ""):
    require_admin(request)
    if supabase:
        try:
            query = supabase.table("conversions").select("*").order("created_at", desc=True).limit(500)
            if status in {"queued", "processing", "completed", "failed"}:
                query = query.eq("status", status)
            if kind in {"video", "mp3"}:
                query = query.eq("kind", kind)
            rows = query.execute().data
            if q:
                needle = q.lower()
                rows = [r for r in rows if needle in (r.get("source_name") or "").lower()]
            return {"jobs": rows[:200]}
        except Exception as exc:
            print("admin_jobs supabase error:", str(exc)[:200])
    with jobs_lock:
        rows = sorted(jobs.values(), key=lambda x: x["created_at"], reverse=True)
    if status:
        rows = [r for r in rows if r["status"] == status]
    if kind:
        rows = [r for r in rows if r["kind"] == kind]
    if q:
        n = q.lower()
        rows = [r for r in rows if n in (r.get("source_name") or "").lower()]
    return {"jobs": rows[:200]}


@app.post("/api/preview")
async def preview_video(request: Request):
    rate_limit(request, limit=30, bucket=":preview")
    body = await request.json()
    raw = str(body.get("url", "")).strip()
    refuse_youtube_if_disabled(raw)
    info = await probe_url(raw, request.headers.get("origin"))
    if info["direct"]:
        return {
            "kind": "direct", "title": info["name"],
            "uploader": urlparse(info["final"]).hostname or "",
            "duration": None, "thumbnail": None, "size": info["size"],
            "browser_download": client_download_method(info, "best") is not None,
        }
    try:
        data = await asyncio.to_thread(fetch_preview, info["final"])
    except Exception as exc:
        raise HTTPException(400, friendly_ytdlp_error(exc))
    data["kind"] = "page"
    return data


@app.post("/api/download")
async def download_video(request: Request, background: BackgroundTasks):
    rate_limit(request, limit=MAX_BATCH_RATE)
    body = await request.json()
    quality = str(body.get("quality", "best"))
    if quality not in QUALITIES:
        raise HTTPException(400, "Qualité invalide")
    raw = str(body.get("url", "")).strip()
    refuse_youtube_if_disabled(raw)
    info = await probe_url(raw, request.headers.get("origin"))
    refuse_youtube_if_disabled(info["final"])
    # Lien direct : le navigateur télécharge lui-même quand c'est possible (économise le serveur).
    # Si cela échoue, le site renvoie "server": true et le serveur prend le relais.
    method = None if body.get("server") else client_download_method(info, quality)
    if method:
        record = {
            "id": str(uuid.uuid4()), "kind": "video", "source_name": info["name"],
            "status": "completed", "progress": 100, "created_at": now_iso(),
        }
        log_job(record)
        return {"mode": "client", "method": method, "url": info["final"],
                "filename": info["name"], "size": info["size"]}
    jid = str(uuid.uuid4())
    job = {
        "id": jid, "kind": "mp3" if quality == "mp3" else "video",
        "source_name": info["name"] if info["direct"] else urlparse(info["final"]).hostname,
        "status": "queued", "progress": 0, "created_at": now_iso(),
    }
    with jobs_lock:
        jobs[jid] = job
    log_job(job)
    if info["direct"]:
        background.add_task(run_direct, job, info["final"], quality)
    else:
        background.add_task(run_youtube, job, info["final"], quality)
    return {"id": jid, "status": "queued"}


@app.post("/api/convert")
async def convert_video(
    request: Request,
    background: BackgroundTasks,
    file: UploadFile = File(...),
    quality: int = Form(2),
    start: str = Form(""),
    end: str = Form(""),
):
    rate_limit(request, limit=MAX_BATCH_RATE)
    suffix = Path(file.filename or "").suffix.lower()
    if suffix not in ALLOWED_EXTENSIONS:
        raise HTTPException(
            400, "Format non pris en charge, formats acceptés : MP4, MKV, AVI, MOV, WEBM"
        )
    t_start, t_end = parse_time(start), parse_time(end)
    if t_end is not None and t_end <= (t_start or 0):
        raise HTTPException(400, "La fin doit être située après le début")
    jid = str(uuid.uuid4())
    folder = DATA / jid
    folder.mkdir(parents=True, exist_ok=True)
    source = folder / f"source{suffix}"
    size = 0
    try:
        with source.open("wb") as out:
            while chunk := await file.read(1024 * 1024):
                size += len(chunk)
                if size > MAX_UPLOAD_BYTES:
                    raise HTTPException(413, f"Fichier trop volumineux (maximum {MAX_UPLOAD_MB} Mo)")
                out.write(chunk)
        if size == 0:
            raise HTTPException(400, "Fichier vide")
    except Exception:
        shutil.rmtree(folder, ignore_errors=True)
        raise
    finally:
        await file.close()

    job = {
        "id": jid, "kind": "mp3", "source_name": file.filename,
        "status": "queued", "progress": 0, "created_at": now_iso(),
    }
    with jobs_lock:
        jobs[jid] = job
    log_job(job)
    background.add_task(run_mp3, job, source, quality, t_start, t_end)
    return {"id": jid, "status": "queued"}


@app.get("/api/jobs/{job_id}")
def job_status(job_id: str):
    with jobs_lock:
        job = jobs.get(job_id)
    if not job:
        if supabase:
            try:
                rows = supabase.table("conversions").select("*").eq("id", job_id).limit(1).execute().data
                if rows:
                    return rows[0]
            except Exception:
                pass
        raise HTTPException(404, "Traitement introuvable ou serveur redémarré")
    return {k: v for k, v in job.items() if k not in {"storage_path"}}


@app.get("/api/jobs/{job_id}/download")
def job_download(job_id: str):
    with jobs_lock:
        job = jobs.get(job_id)
    row = job
    if not row and supabase:
        try:
            rows = supabase.table("conversions").select("*").eq("id", job_id).limit(1).execute().data
            row = rows[0] if rows else None
        except Exception:
            row = None
    if not row or row.get("status") != "completed":
        raise HTTPException(404, "Fichier non disponible")
    name = row.get("filename")
    # 1) Fichier présent sur le disque : envoyé directement en pièce jointe.
    if name:
        local = DATA / job_id / Path(name).name
        if local.is_file():
            return FileResponse(local, filename=name)
    # 2) Sinon, Supabase Storage avec l'option « download » (pièce jointe).
    key = row.get("storage_path")
    if supabase and key:
        try:
            signed = supabase.storage.from_(OUTPUT_BUCKET).create_signed_url(key, 600, {"download": True})
            url = signed.get("signedURL") or signed.get("signedUrl")
            if url:
                return RedirectResponse(url)
        except Exception as exc:
            print("Supabase signed url error:", str(exc)[:300])
    raise HTTPException(404, "Fichier expiré, relancez le traitement")
