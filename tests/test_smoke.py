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