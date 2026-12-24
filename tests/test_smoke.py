import os
os.environ.setdefault("SESSION_SECRET", "x" * 48)
os.environ.setdefault("ADMIN_PASSWORD", "test-password-123")
os.environ.setdefault("ENV", "development")
os.environ.setdefault("DATA_DIR", "/tmp/nsc-test")

from fastapi.testclient import TestClient
from main import app

client = TestClient(app)

def test_health():
    r = client.get("/health")
    assert r.status_code == 200
    assert r.json()["status"] == "ok"

def test_config():
    r = client.get("/api/config")
    assert r.status_code == 200
    assert "max_upload_mb" in r.json()

def test_admin_requires_auth():
    r = client.get("/api/admin/jobs")
    assert r.status_code == 401

def test_admin_login_logout():
    r = client.post("/api/admin/login", json={"password": "test-password-123"})
    assert r.status_code == 200
    r2 = client.post("/api/admin/logout")
    assert r2.status_code == 200

def test_reject_ssrf_localhost():
    r = client.post("/api/download", json={"url": "http://127.0.0.1/", "quality": "best"})
    assert r.status_code == 400

def test_reject_unknown_job():
    r = client.get("/api/jobs/00000000-0000-0000-0000-000000000000")
    assert r.status_code == 404


def test_health_reports_ytdlp():
    j = client.get("/health").json()
    assert "yt_dlp" in j and "js_runtimes" in j


def test_friendly_errors():
    from main import friendly_ytdlp_error as f
    assert "indisponible" in f(Exception("Sign in to confirm you\u2019re not a bot"))
    assert "privée" in f(Exception("ERROR: Private video"))
    assert "pas accessible" in f(Exception("ERROR: [youtube] abc: This video is not available"))


def test_preview_rejects_ssrf():
    r = client.post("/api/preview", json={"url": "http://127.0.0.1/"})
    assert r.status_code == 400


def test_download_rejects_bad_quality():
    r = client.post("/api/download", json={"url": "https://example.com/v", "quality": "8k"})
    assert r.status_code in (400, 429)


def test_player_response_is_not_reported_as_bot():
    from main import friendly_ytdlp_error as f
    msg = f(Exception("ERROR: [youtube] x: Failed to extract any player response; Confirm you are on the latest version using yt-dlp -U"))
    assert "indisponible" in msg



def test_download_unknown_job():
    r = client.get("/api/jobs/00000000-0000-0000-0000-000000000000/download")
    assert r.status_code == 404


def test_parse_time():
    from main import parse_time
    assert parse_time("") is None
    assert parse_time("1:30") == 90.0
    assert parse_time("01:02:03") == 3723.0
    import pytest
    from fastapi import HTTPException
    with pytest.raises(HTTPException):
        parse_time("abc")


def test_direct_filename():
    from main import _direct_filename
    assert _direct_filename(None, "https://x.com/R%C3%A9union%20%C3%A9quipe.mp4?x=1", "video/mp4") == "Reunion equipe.mp4"
    assert _direct_filename(None, "https://x.com/stream?id=5", "video/webm").endswith(".webm")


def test_convert_rejects_bad_trim():
    r = client.post(
        "/api/convert",
        files={"file": ("a.mp4", b"x", "video/mp4")},
        data={"quality": "2", "start": "2:00", "end": "1:00"},
    )
    assert r.status_code in (400, 429)


def test_youtube_refused_when_disabled():
    from main import YOUTUBE_ENABLED
    if not YOUTUBE_ENABLED:
        r = client.post("/api/preview", json={"url": "https://youtu.be/YOcmSsBfafg"})
        assert r.status_code == 400 and "YouTube" in r.json()["detail"]


def test_client_download_method():
    from main import client_download_method as f
    base = {"direct": True, "size": 1000, "cors": False, "attachment": False}
    assert f({**base, "cors": True}, "best") == "fetch"
    assert f({**base, "attachment": True}, "best") == "frame"
    assert f(base, "best") is None                      # ni CORS ni pièce jointe : le serveur télécharge
    assert f({**base, "cors": True}, "mp3") is None     # la conversion passe toujours par le serveur
    assert f({**base, "cors": True, "size": 300 * 1024 * 1024}, "best") is None

