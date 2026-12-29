from __future__ import annotations

import hashlib

import boto3
from botocore.client import Config as BotoConfig
from botocore.exceptions import BotoCoreError, ClientError

from .config import Config
from .errors import Transient

CHUNK = 1024 * 1024


class Storage:
    def __init__(self, cfg: Config) -> None:
        self._s3 = boto3.client(
            "s3", endpoint_url=cfg.s3_endpoint, region_name=cfg.s3_region,
            aws_access_key_id=cfg.s3_access_key, aws_secret_access_key=cfg.s3_secret_key,
            config=BotoConfig(s3={"addressing_style": "path"}, retries={"max_attempts": 3}, connect_timeout=10, read_timeout=60,
                              request_checksum_calculation="when_required", response_checksum_validation="when_required"),
        )

    def download(self, bucket: str, key: str, dest: str, max_bytes: int) -> tuple[str, int]:
        """Streams to dest, hashing as it goes. Stops at max_bytes (never trust the declared size). Returns (sha256, size)."""
        h = hashlib.sha256()
        size = 0
        try:
            body = self._s3.get_object(Bucket=bucket, Key=key)["Body"]
            with open(dest, "wb") as f:
                for chunk in body.iter_chunks(CHUNK):
                    size += len(chunk)
                    if size > max_bytes:
                        raise Transient(f"object larger than the limit of {max_bytes} bytes")
                    h.update(chunk)
                    f.write(chunk)
        except (BotoCoreError, ClientError) as e:
            raise Transient(f"s3 download failed: {e}") from e
        return h.hexdigest(), size

    def upload(self, bucket: str, key: str, path: str, content_type: str) -> None:
        try:
            self._s3.upload_file(path, bucket, key, ExtraArgs={"ContentType": content_type})
        except (BotoCoreError, ClientError) as e:
            raise Transient(f"s3 upload failed: {e}") from e

    def delete(self, bucket: str, key: str) -> None:
        """Fine when it is gone already."""
        try:
            self._s3.delete_object(Bucket=bucket, Key=key)
        except (BotoCoreError, ClientError) as e:
            raise Transient(f"s3 delete failed: {e}") from e
