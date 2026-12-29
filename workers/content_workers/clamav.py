"""Minimal clamd client (INSTREAM). Needs StreamMaxLength in clamd.conf >= the largest upload (default 100 MB is too small)."""
from __future__ import annotations

import socket
import struct
from dataclasses import dataclass

from .errors import Transient

CHUNK = 1024 * 1024


@dataclass
class ScanResult:
    clean: bool
    signature: str | None = None


def scan_file(path: str, host: str, port: int, timeout: float = 600.0) -> ScanResult:
    try:
        with socket.create_connection((host, port), timeout=30) as s, open(path, "rb") as f:
            s.settimeout(timeout)
            s.sendall(b"zINSTREAM\0")
            while chunk := f.read(CHUNK):
                s.sendall(struct.pack("!I", len(chunk)) + chunk)
            s.sendall(struct.pack("!I", 0))
            reply = b""
            while not reply.endswith(b"\0"):
                part = s.recv(4096)
                if not part:
                    break
                reply += part
    except OSError as e:
        raise Transient(f"clamd unreachable or dropped the stream: {e}") from e
    msg = reply.rstrip(b"\0").decode("utf-8", "replace").strip()
    if msg.endswith("OK"):
        return ScanResult(True)
    if msg.endswith("FOUND"):
        return ScanResult(False, msg.removeprefix("stream:").removesuffix("FOUND").strip())
    raise Transient(f"clamd error: {msg or 'empty reply'}")   # e.g. "INSTREAM size limit exceeded. ERROR"
