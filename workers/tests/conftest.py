import os
import socket
import struct
import threading
import uuid
from pathlib import Path

import psycopg
import pytest
from psycopg.rows import dict_row

from content_workers.config import Config
from content_workers.errors import Transient
from content_workers.storage import Storage

DB = os.environ.get("TEST_DATABASE_URL")
EICAR = rb"X5O!P%@AP[4\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*"


class FakeClamd:
    """Speaks the real INSTREAM protocol; flags the EICAR string."""

    def __init__(self) -> None:
        self.srv = socket.socket()
        self.srv.bind(("127.0.0.1", 0))
        self.srv.listen(5)
        self.port = self.srv.getsockname()[1]
        threading.Thread(target=self._serve, daemon=True).start()

    def _serve(self) -> None:
        while True:
            try:
                c, _ = self.srv.accept()
            except OSError:
                return
            with c:
                buf = c.recv(10)
                data = b""
                while True:
                    n = struct.unpack("!I", self._read(c, 4))[0]
                    if n == 0:
                        break
                    data += self._read(c, n)
                c.sendall(b"stream: Eicar-Test-Signature FOUND\0" if EICAR in data else b"stream: OK\0")

    @staticmethod
    def _read(c, n: int) -> bytes:
        b = b""
        while len(b) < n:
            part = c.recv(n - len(b))
            if not part:
                raise EOFError
            b += part
        return b


class FakeStorage(Storage):
    def __init__(self) -> None:
        self.objects: dict[tuple[str, str], bytes] = {}
        self.fail_download = False

    def download(self, bucket, key, dest, max_bytes):
        import hashlib
        if self.fail_download:
            raise Transient("s3 down")
        data = self.objects[(bucket, key)]
        Path(dest).write_bytes(data)
        return hashlib.sha256(data).hexdigest(), len(data)

    def upload(self, bucket, key, path, content_type):
        self.objects[(bucket, key)] = Path(path).read_bytes()

    def delete(self, bucket, key):
        self.objects.pop((bucket, key), None)


@pytest.fixture(scope="session")
def clamd():
    return FakeClamd()


@pytest.fixture
def cfg(tmp_path, clamd) -> Config:
    return Config(
        service="content-workers", port=0, log_level="info", database_url=DB or "", amqp_url="",
        s3_endpoint="", s3_region="garage", s3_access_key="", s3_secret_key="", quarantine_bucket="quarantine",
        clamav_host="127.0.0.1", clamav_port=clamd.port, tmp_dir=str(tmp_path), max_attempts=3,
        ocr_langs="eng", ocr_parallel=2, min_free_memory=0, max_disk_percent=100, max_load_percent=80, max_pages=100, text_max_chars=100000, sandbox_timeout=120, sandbox_cpu=100,
        sandbox_memory=3 * 1024**3, max_file_bytes=64 * 1024**2,
    )


@pytest.fixture
def store() -> FakeStorage:
    return FakeStorage()


@pytest.fixture
def db():
    if not DB:
        pytest.skip("TEST_DATABASE_URL not set")
    with psycopg.connect(DB, row_factory=dict_row, autocommit=True) as c:
        c.execute("TRUNCATE uploads.upload_sessions, uploads.uploads, ops.outbox, ops.processed_events CASCADE")
        yield c


@pytest.fixture
def make_upload(db, store):
    def make(data: bytes, content_type="application/pdf", **kw) -> tuple[str, dict]:
        uid = str(uuid.uuid4())
        key = f"test/content-portal/2026/{uid}"
        store.objects[("quarantine", key)] = data
        db.execute(
            """INSERT INTO uploads.uploads (id, user_id, course, semester, year, type, title, content_type, size_bytes, bucket,
                                            object_key, footer_quote, footer_author, uploader_student_id)
               VALUES (%s, %s, 'CS101', 3, 2025, 'pyq', 'Paper', %s, %s, 'quarantine', %s, %s, %s, 'ST22CSE001')""",
            [uid, str(uuid.uuid4()), content_type, kw.get("size", len(data)), key, kw.get("quote"), kw.get("author")])
        env = {"id": str(uuid.uuid4()), "type": "upload.received", "version": 1, "producer": "content-portal",
               "occurred_at": "2026-01-13T00:00:00Z", "data": {"upload_id": uid, "user_id": "x", "bucket": "quarantine", "key": key}}
        return uid, env
    return make


@pytest.fixture(autouse=True)
def _laptop_with_containers(monkeypatch):
    """Processes in rootless containers count against this user too, under other user ids. The worker's own container has a user id nobody else uses."""
    monkeypatch.setattr("content_workers.sandbox._uid_task_count", lambda: sum(len(list(p.glob("task/*"))) for p in Path("/proc").glob("[0-9]*")))
