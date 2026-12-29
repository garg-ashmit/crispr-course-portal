from __future__ import annotations

import os
import tempfile
from dataclasses import dataclass


def _req(name: str) -> str:
    v = os.environ.get(name)
    if not v:
        raise RuntimeError(f"missing environment variable {name}")
    return v


@dataclass(frozen=True)
class Config:
    service: str
    port: int
    log_level: str
    database_url: str
    amqp_url: str
    s3_endpoint: str
    s3_region: str
    s3_access_key: str
    s3_secret_key: str
    quarantine_bucket: str
    clamav_host: str
    clamav_port: int
    tmp_dir: str
    max_attempts: int
    ocr_langs: str
    ocr_parallel: int
    min_free_memory: int
    max_disk_percent: int
    max_load_percent: int
    max_pages: int
    text_max_chars: int
    sandbox_timeout: int
    sandbox_cpu: int
    sandbox_memory: int
    max_file_bytes: int

    @classmethod
    def from_env(cls) -> "Config":
        e = os.environ.get
        return cls(
            service=e("SERVICE_NAME", "content-workers"), port=int(e("PORT", "3000")), log_level=e("LOG_LEVEL", "info"),
            database_url=_req("DATABASE_URL"), amqp_url=_req("AMQP_URL"),
            s3_endpoint=_req("S3_ENDPOINT"), s3_region=e("S3_REGION", "garage"),
            s3_access_key=_req("S3_ACCESS_KEY"), s3_secret_key=_req("S3_SECRET_KEY"),
            quarantine_bucket=e("QUARANTINE_BUCKET", "quarantine"),
            clamav_host=e("CLAMAV_HOST", "localhost"), clamav_port=int(e("CLAMAV_PORT", "3310")),
            tmp_dir=e("JOB_TMP_DIR") or tempfile.gettempdir(),
            max_attempts=int(e("MAX_ATTEMPTS", "5")),
            ocr_langs=e("OCR_LANGS", "eng"), ocr_parallel=int(e("OCR_PARALLEL", "4")),
            min_free_memory=int(e("SLOW_LANE_MIN_FREE_MEMORY", str(10 * 1024**3))), max_disk_percent=int(e("SLOW_LANE_MAX_DISK_PERCENT", "88")),
            max_load_percent=int(e("SLOW_LANE_MAX_LOAD_PERCENT", "80")),
            max_pages=int(e("MAX_PAGES", "2000")), text_max_chars=int(e("TEXT_MAX_CHARS", "1000000")),
            sandbox_timeout=int(e("SANDBOX_TIMEOUT_SECONDS", "900")), sandbox_cpu=int(e("SANDBOX_CPU_SECONDS", "600")),
            sandbox_memory=int(e("SANDBOX_MEMORY_BYTES", str(4 * 1024**3))),
            max_file_bytes=int(e("MAX_UPLOAD_BYTES", str(1024**3))),
        )
