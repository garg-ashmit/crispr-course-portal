"""upload.received -> download, hash, virus scan, sandboxed checks -> upload.prepared | upload.failed.

Idempotent: the verdict, the processed_events row and the outbox event are written in ONE transaction, guarded by
`status = 'uploaded'`. A redelivered message finds the upload already decided and does nothing.
Permanent verdicts (virus, wrong type, corrupt, hostile) become upload.failed. Infrastructure trouble raises Transient.
"""
from __future__ import annotations

import hashlib
import json
import logging
import shutil
import tempfile
import time
from pathlib import Path

import psycopg
from prometheus_client import Counter, Histogram
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

from . import clamav, log
from .config import Config
from .errors import Poison, Transient
from .signs import OFF_TOPIC, book_signs, topic_share
from .sandbox import SandboxConfig, SandboxFailure, run_job
from .storage import Storage

CONSUMER = "content-workers.upload-received"
JOBS = Counter("worker_jobs_total", "Uploads processed", ["result"])
DURATION = Histogram("worker_job_duration_seconds", "Time to process one upload",
                     buckets=(1, 5, 15, 30, 60, 120, 300, 600, 1200))
STAGE = Histogram("worker_stage_duration_seconds", "Time per stage", ["stage"], buckets=(0.1, 0.5, 1, 5, 15, 60, 300, 900))
logger = logging.getLogger("content-workers")

_ARTIFACT_TYPES = {"clean.pdf": "application/pdf", "clean.png": "image/png", "clean.jpg": "image/jpeg", "thumb.png": "image/png"}


class _Stage:
    def __init__(self, name: str) -> None:
        self.name = name

    def __enter__(self):
        self.t = time.monotonic()

    def __exit__(self, *_):
        STAGE.labels(self.name).observe(time.monotonic() - self.t)


def _connect(cfg: Config) -> psycopg.Connection:
    try:
        return psycopg.connect(cfg.database_url, row_factory=dict_row, connect_timeout=10)
    except psycopg.OperationalError as e:
        raise Transient(f"database unavailable: {e}") from e


def process(envelope: dict, cfg: Config, store: Storage, workdir_factory=None) -> str:
    """Returns "prepared", "failed" or "skipped". Raises Transient for retryable trouble, Poison for an unusable message."""
    try:
        event_id = envelope["id"]
        data = envelope["data"]
        upload_id = data["upload_id"]
    except (KeyError, TypeError) as e:
        raise Poison(f"malformed upload.received envelope: {e}") from e
    log.request_id.set(envelope.get("correlation_id") or event_id)
    t0 = time.monotonic()

    try:
        with _connect(cfg) as db:
            row = db.execute("SELECT * FROM uploads.uploads WHERE id = %s", [upload_id]).fetchone()
            db.rollback()
        if row is None:
            JOBS.labels("skipped").inc()
            logger.info("the uploader removed this draft before it was processed")
            return "skipped"
        log.sub.set(str(row["user_id"]))
        if row["status"] != "uploaded":
            JOBS.labels("skipped").inc()
            logger.info("upload already decided, skipping")
            return "skipped"

        jobdir = Path(tempfile.mkdtemp(prefix="job-", dir=workdir_factory or cfg.tmp_dir))
        try:
            outcome = _run(envelope, row, jobdir, cfg, store)
        finally:
            shutil.rmtree(jobdir, ignore_errors=True)           # temp dir wiped per job, whatever happened
        JOBS.labels(outcome).inc()
        return outcome
    finally:
        DURATION.observe(time.monotonic() - t0)


def _run(envelope: dict, row: dict, jobdir: Path, cfg: Config, store: Storage) -> str:
    key, bucket = row["object_key"], row["bucket"]
    src = jobdir / "input"
    with _Stage("download"):
        sha256, size = store.download(bucket, key, str(src), cfg.max_file_bytes)
    if row["size_bytes"] is not None and size != row["size_bytes"]:
        return _fail(envelope, row, cfg, "size_mismatch", {"expected": row["size_bytes"], "actual": size, "sha256": sha256})
    checks: dict = {"sha256": sha256, "size_bytes": size}

    with _Stage("clamav"):
        scan = clamav.scan_file(str(src), cfg.clamav_host, cfg.clamav_port)
    if not scan.clean:
        return _fail(envelope, row, cfg, "virus_detected", {**checks, "clamav": scan.signature})
    checks["clamav"] = "ok"

    spec = {
        "declared_type": row["content_type"],
        "title": row["title"], "max_pages": cfg.max_pages, "text_max_chars": cfg.text_max_chars,
        "finished": bool(row["checks"].get("finished")),        # archive files that carry their footer already
    }
    sandbox = SandboxConfig(timeout_seconds=cfg.sandbox_timeout, cpu_seconds=cfg.sandbox_cpu, memory_bytes=cfg.sandbox_memory)
    try:
        with _Stage("sandbox"):
            result = run_job(jobdir, spec, sandbox)
    except SandboxFailure as e:
        return _fail(envelope, row, cfg, e.code, {**checks, "detail": e.detail[:500]})
    if not result.get("ok"):
        return _fail(envelope, row, cfg, result["error"], {**checks, "detail": result.get("detail", "")})

    out = jobdir / "out"
    keys: dict[str, str | None] = {"cleaned": None, "thumbnail": None}
    with _Stage("upload_artifacts"):
        if result.get("cleaned"):
            keys["cleaned"] = f"{key}.clean"
            store.upload(bucket, keys["cleaned"], str(out / result["cleaned"]), _ARTIFACT_TYPES[result["cleaned"]])
        if result.get("thumbnail"):
            keys["thumbnail"] = f"{key}.thumb"
            store.upload(bucket, keys["thumbnail"], str(out / result["thumbnail"]), "image/png")
    if result.get("cleaned"):
        checks["cleaned_type"] = _ARTIFACT_TYPES[result["cleaned"]]
    text = (out / "text.txt").read_text(encoding="utf-8") if (out / "text.txt").exists() else ""
    checks.update({k: result[k] for k in ("detected_type", "pages", "scan_pages", "logo_clipped_pages", "text_chars")
                   if k in result})
    return _commit_prepared(envelope, row, cfg, sha256, result.get("pages"), keys, checks, text)


def _commit_prepared(envelope, row, cfg, sha256, pages, keys, checks, text) -> str:
    with _connect(cfg) as db:
        dup = db.execute(
            """SELECT id FROM uploads.uploads WHERE sha256 = %s AND id <> %s AND status IN ('prepared', 'approved')
               ORDER BY created_at LIMIT 1""", [sha256, row["id"]]).fetchone()
        duplicate_of = dup["id"] if dup else None
        if not _claim(db, envelope["id"]):
            return "skipped"
        n = db.execute(
            """UPDATE uploads.uploads SET status = 'prepared', sha256 = %s, pages = %s, duplicate_of = %s,
                      cleaned_key = %s, thumbnail_key = %s, checks = checks || %s
                WHERE id = %s AND status = 'uploaded'""",
            [sha256, pages, duplicate_of, keys["cleaned"], keys["thumbnail"], Jsonb(checks), row["id"]]).rowcount
        if n != 1:
            db.rollback()
            return "skipped"
        if text.strip():
            db.execute(
                """INSERT INTO uploads.upload_texts (upload_id, body) VALUES (%s, %s)
                   ON CONFLICT (upload_id) DO UPDATE SET body = EXCLUDED.body, ocr_used = false""", [row["id"], text])
        data = {"upload_id": str(row["id"]), "sha256": sha256, "duplicate_of": str(duplicate_of) if duplicate_of else None}
        if pages is not None:
            data["pages"] = pages
        _outbox(db, "upload.prepared", envelope, data)
        db.commit()
    logger.info("upload prepared", extra={"fields": {"upload_id": str(row["id"]), "duplicate": bool(duplicate_of)}})
    return "prepared"


def _fail(envelope, row, cfg, reason: str, checks: dict) -> str:
    with _connect(cfg) as db:
        if not _claim(db, envelope["id"]):
            return "skipped"
        n = db.execute(
            "UPDATE uploads.uploads SET status = 'failed', failure_reason = %s, checks = %s WHERE id = %s AND status = 'uploaded'",
            [reason, Jsonb(checks), row["id"]]).rowcount
        if n != 1:
            db.rollback()
            return "skipped"
        _outbox(db, "upload.failed", envelope, {"upload_id": str(row["id"]), "reason": reason})
        db.commit()
    logger.warning("upload failed", extra={"fields": {"upload_id": str(row["id"]), "reason": reason}})
    return "failed"


def _claim(db: psycopg.Connection, event_id: str) -> bool:
    """False when this event was already handled (a redelivery)."""
    return db.execute("INSERT INTO ops.processed_events (consumer, event_id) VALUES (%s, %s) ON CONFLICT DO NOTHING",
                      [CONSUMER, event_id]).rowcount == 1


def _outbox(db: psycopg.Connection, type_: str, envelope: dict, data: dict) -> None:
    corr = envelope.get("correlation_id")
    db.execute("INSERT INTO ops.outbox (type, correlation_id, data) VALUES (%s, %s, %s)",
               [type_, corr, Jsonb(data)])


class Stopped(Exception):
    """A moderator took the file away from the computer."""


def _job_on_clean(row: dict, spec: dict, cfg: Config, store: Storage, use, key: str = "cleaned_key", tick=None) -> None:
    """Runs a sandboxed job on the standardized PDF of an upload (or another of its files) and hands (result, output folder) to `use`."""
    jobdir = Path(tempfile.mkdtemp(prefix="job-", dir=cfg.tmp_dir))
    try:
        store.download(row["bucket"], row[key], str(jobdir / "input"), 2 * cfg.max_file_bytes)
        with _Stage(spec["mode"]):
            r = run_job(jobdir, {**spec, "ocr_langs": cfg.ocr_langs, "text_max_chars": cfg.text_max_chars},
                        SandboxConfig(timeout_seconds=cfg.sandbox_timeout, cpu_seconds=cfg.sandbox_cpu, memory_bytes=cfg.sandbox_memory), **({"tick": tick} if tick else {}))
        if not r.get("ok"):
            raise RuntimeError(f"{spec['mode']} failed: {r}")
        use(r, jobdir / "out")
    finally:
        shutil.rmtree(jobdir, ignore_errors=True)


def _is_pdf(row: dict) -> bool:
    return bool(row["cleaned_key"]) and row["checks"].get("cleaned_type") == "application/pdf"


def _next(db: psycopg.Connection, where: str, order: str = "random()") -> dict | None:
    """Locks one row for the length of the transaction: two workers never take the same one, and a crash gives it back."""
    return db.execute(f"SELECT * FROM uploads.uploads WHERE status = 'prepared' AND {where} ORDER BY {order} LIMIT 1 FOR UPDATE SKIP LOCKED").fetchone()


def cut_next(cfg: Config, store: Storage) -> bool:
    """Fast lane: cuts one paper out of its bundle. It was scanned and rebuilt as part of the bundle."""
    with _connect(cfg) as db:
        row = db.execute("""SELECT * FROM uploads.uploads WHERE status = 'uploaded' AND bundle_id IS NOT NULL
                            ORDER BY submitted_at NULLS LAST, created_at LIMIT 1 FOR UPDATE SKIP LOCKED""").fetchone()
        if row is None:
            db.rollback()
            return False
        whole = db.execute("SELECT * FROM uploads.uploads WHERE id = %s", [row["bundle_id"]]).fetchone()
        keys = (f"{row['object_key']}.clean", f"{row['object_key']}.thumb")

        def use(_r: dict, out: Path) -> None:
            store.upload(row["bucket"], keys[0], str(out / "clean.pdf"), "application/pdf")
            store.upload(row["bucket"], keys[1], str(out / "thumb.png"), "image/png")

        _job_on_clean(whole, {"mode": "cut", "pages": row["bundle_pages"]}, cfg, store, use)
        db.execute("""UPDATE uploads.uploads SET status = 'prepared', cleaned_key = %s, thumbnail_key = %s, pages = %s, checks = checks || %s WHERE id = %s""",
                   [*keys, len(row["bundle_pages"]), Jsonb({"clamav": whole["checks"].get("clamav"), "cleaned_type": "application/pdf"}), row["id"]])
        db.commit()
    return True


def heads_next(cfg: Config, store: Storage) -> bool:
    """Fast lane: the top of every page of a draft with several pages. Long files first: those are the bundles somebody is waiting for."""
    with _connect(cfg) as db:
        row = _next(db, "submitted_at IS NULL AND NOT is_bundle AND bundle_id IS NULL AND type = 'pyq' AND pages > 1 AND page_heads IS NULL AND (head_text IS NOT NULL OR pages <= 4)",
                    "(pages >= 5) DESC, created_at")
        if row is None:
            db.rollback()
            return False
        heads: list[str] = []
        if _is_pdf(row):
            try:
                _job_on_clean(row, {"mode": "heads", "count": row["pages"]}, cfg, store, lambda r, _out: heads.extend(r["heads"]))
            except (SandboxFailure, RuntimeError) as e:          # the uploader cuts alone
                logger.warning("could not look for papers in a bundle: %s", e)
        db.execute("UPDATE uploads.uploads SET page_heads = %s, head_text = coalesce(head_text, %s) WHERE id = %s", [heads, heads[0] if heads else "", row["id"]])
        db.commit()
    return True


def peek_next(cfg: Config, store: Storage) -> bool:
    """Fast lane: the top of page 1 of a question paper, so that the form can be filled in for the uploader."""
    with _connect(cfg) as db:
        # a draft of 2 to 4 pages gets all its pages read at once (heads_next), which includes the first
        row = _next(db, "head_text IS NULL AND type = 'pyq' AND (submitted_at IS NOT NULL OR bundle_id IS NOT NULL OR coalesce(pages, 1) NOT BETWEEN 2 AND 4)", "submitted_at IS NOT NULL, created_at")
        if row is None:
            db.rollback()
            return False
        head = [""]
        if _is_pdf(row):
            try:
                _job_on_clean(row, {"mode": "peek"}, cfg, store, lambda r, _out: head.__setitem__(0, r["head"]))
            except (SandboxFailure, RuntimeError) as e:          # the uploader fills in the form alone
                logger.warning("could not read the first page: %s", e)
        db.execute("UPDATE uploads.uploads SET head_text = %s WHERE id = %s", [head[0], row["id"]])
        db.commit()
    return True


def read_next(cfg: Config, store: Storage) -> bool:
    """Slow lane: OCR of the scanned pages, readability, and pages with words a moderator should look at. A moderator's order first, then papers, then short files."""
    with _connect(cfg) as db:
        row = _next(db, "submitted_at IS NOT NULL AND read_at IS NULL",
                    "queue_pos NULLS LAST, (type = 'pyq') DESC, coalesce(pages, 1) - extract(epoch FROM now() - submitted_at) / 60, submitted_at")
        if row is None:
            db.rollback()
            return False
        readability, checks, body = None, {}, ""

        def use(r: dict, out: Path) -> None:
            nonlocal readability, body
            readability = r["readability"]
            checks.update(pages_read=r["pages_read"], scan_pages=r["scan_pages"], word_pages=r["word_pages"])
            text = (out / "text.txt").read_text(encoding="utf-8")
            body = text
            if text.strip():
                db.execute("""INSERT INTO uploads.upload_texts (upload_id, body, ocr_used) VALUES (%s, %s, %s)
                              ON CONFLICT (upload_id) DO UPDATE SET body = EXCLUDED.body, ocr_used = EXCLUDED.ocr_used""", [row["id"], text, r["pages_read"] > 0])

        if _is_pdf(row):
            try:
                # a second connection: the first one keeps the file locked, and nobody would see its progress before the end
                with psycopg.connect(cfg.database_url, autocommit=True) as live:
                    live.execute("INSERT INTO uploads.reading (upload_id) VALUES (%s) ON CONFLICT (upload_id) DO UPDATE SET done = 0, total = 0, stop = false, at = now()", [row["id"]])

                    def tick(done: int, total: int) -> None:
                        r = live.execute("UPDATE uploads.reading SET done = %s, total = %s WHERE upload_id = %s RETURNING stop", [done, total, row["id"]]).fetchone()
                        if r and (r["stop"] if isinstance(r, dict) else r[0]):
                            raise Stopped

                    try:
                        _job_on_clean(row, {"mode": "read", "ocr_parallel": cfg.ocr_parallel}, cfg, store, use, tick=tick)
                    finally:
                        live.execute("DELETE FROM uploads.reading WHERE upload_id = %s", [row["id"]])
            except Stopped:
                db.rollback()                                    # the moderator waits for this file and gets it now
                logger.info("reading stopped by a moderator", extra={"fields": {"upload_id": str(row["id"])}})
                return True
            except (SandboxFailure, RuntimeError) as e:          # never blocks the review: the moderator is told that nobody read it
                logger.warning("could not read the document: %s", e)
                checks["read"] = "failed"
        if row["type"] != "pyq" and body.strip():
            checks["book_signs"] = book_signs(body, row["pages"] or 1)
            topics = db.execute("SELECT string_agg(topics, ' ') AS t FROM catalogue.modules WHERE course_code = %s", [row["course"]]).fetchone()["t"]
            share = topic_share(body, topics) if topics else None
            checks["off_topic"] = share is not None and share < OFF_TOPIC
        db.execute("UPDATE uploads.uploads SET read_at = now(), readability = %s, checks = checks || %s WHERE id = %s", [readability, Jsonb(checks), row["id"]])
        db.commit()
    logger.info("upload read", extra={"fields": {"upload_id": str(row["id"]), "readability": readability}})
    return True


def reprint_next(cfg: Config, store: Storage) -> bool:
    """Fast lane: the uploader's account was deleted. Published PDFs are printed again without name and student ID, over the old ones;
    Word and PowerPoint files lose the names of people in them. The original upload of a PDF or a picture is deleted, but only
    after the new copy was opened, has as many pages as before, and was read back from the store."""
    with _connect(cfg) as db:
        row = db.execute("SELECT * FROM uploads.uploads WHERE reprint ORDER BY random() LIMIT 1 FOR UPDATE SKIP LOCKED").fetchone()
        if row is None:
            db.rollback()
            return False

        pdf = _is_pdf(row)
        name, kind, own = ("final.pdf", "application/pdf", row["final_key"]) if pdf else ("final.office", row["content_type"], row["object_key"])

        def use(r: dict, out: Path) -> None:
            if pdf and r["pages"] != row["pages"]:
                raise RuntimeError(f"{row['id']}: printed again with {r['pages']} pages instead of {row['pages']}, nothing was changed")
            want = hashlib.sha256((out / name).read_bytes()).hexdigest()
            for bucket, key in ((row["published_bucket"], row["published_key"]), (row["bucket"], own)):
                if bucket and key:
                    store.upload(bucket, key, str(out / name), kind)
                    if store.download(bucket, key, str(out / "stored"), 2 * cfg.max_file_bytes)[0] != want:
                        raise RuntimeError(f"{row['id']}: the store returned another file than the new copy, the original stays")
            if pdf and row["object_key"] not in (row["cleaned_key"], own):
                store.delete(row["bucket"], row["object_key"])

        spec = {"mode": "stamp", "quote": row["footer_quote"] or "", "author": "", "title": row["title"], "uploader": "", "upload_id": str(row["id"]), "check": True} if pdf else {"mode": "nameless"}
        _job_on_clean(row, spec, cfg, store, use, "cleaned_key" if pdf else "object_key")
        db.execute("UPDATE uploads.uploads SET reprint = false WHERE id = %s", [row["id"]])
        db.commit()
    logger.info("file printed again without a name", extra={"fields": {"upload_id": str(row["id"])}})
    return True


def stamp_next(cfg: Config, store: Storage) -> bool:
    """Fast lane: a submitted upload gets its name, quote and student ID."""
    with _connect(cfg) as db:
        row = _next(db, "submitted_at IS NOT NULL AND stamped_at IS NULL")
        if row is None:
            db.rollback()
            return False
        final = None
        if _is_pdf(row):
            final = f"{row['object_key']}.final"
            _job_on_clean(row, {"mode": "stamp", "quote": row["footer_quote"] or "", "author": row["footer_author"] or "", "title": row["title"],
                                "uploader": row["uploader_student_id"] or "", "upload_id": str(row["id"])}, cfg, store,
                          lambda _r, out: store.upload(row["bucket"], final, str(out / "final.pdf"), "application/pdf"))
        db.execute("UPDATE uploads.uploads SET stamped_at = now(), final_key = %s WHERE id = %s", [final, row["id"]])
        db.commit()
    logger.info("upload stamped", extra={"fields": {"upload_id": str(row["id"])}})
    return True
