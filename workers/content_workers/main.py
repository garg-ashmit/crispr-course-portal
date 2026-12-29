from __future__ import annotations

import json
import logging
import shutil
import signal
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import psycopg
from prometheus_client import CONTENT_TYPE_LATEST, generate_latest

from . import log
from .config import Config
from .consumer import Consumer
from .lanes import lane, no_room
from .pipeline import cut_next, heads_next, peek_next, process, read_next, reprint_next, stamp_next
from .storage import Storage


def serve_http(cfg: Config, consumer: Consumer) -> ThreadingHTTPServer:
    """GET /healthz (alive), /readyz (database + broker), /metrics: the same endpoints every service exposes."""

    class H(BaseHTTPRequestHandler):
        def _send(self, code: int, body: bytes, ctype="application/json") -> None:
            self.send_response(code)
            self.send_header("content-type", ctype)
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:
            if self.path == "/healthz":
                self._send(200, b'{"status":"ok"}')
            elif self.path == "/readyz":
                checks = {"broker": "ok" if consumer.connected.is_set() else "down"}
                try:
                    with psycopg.connect(cfg.database_url, connect_timeout=3) as c:
                        c.execute("SELECT 1")
                    checks["database"] = "ok"
                except Exception:
                    checks["database"] = "down"
                ok = all(v == "ok" for v in checks.values())
                self._send(200 if ok else 503, json.dumps({"status": "ready" if ok else "not_ready", "checks": checks}).encode())
            elif self.path == "/metrics":
                self._send(200, generate_latest(), CONTENT_TYPE_LATEST)
            else:
                self._send(404, b'{"status":404,"title":"Not found"}', "application/problem+json")

        def log_message(self, *_args) -> None:
            pass

    srv = ThreadingHTTPServer(("0.0.0.0", cfg.port), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def main() -> None:
    cfg = Config.from_env()
    logger = log.setup(cfg.service, cfg.log_level)
    for left in Path(cfg.tmp_dir).glob("job-*"):               # files of a job that was cut off by a crash or a power loss
        shutil.rmtree(left, ignore_errors=True)
    store = Storage(cfg)
    consumer = Consumer(cfg, lambda env: process(env, cfg, store))
    srv = serve_http(cfg, consumer)

    def shutdown(signum, _frame) -> None:                       # graceful: finish the current message, then leave
        logger.info("signal %s received, shutting down", signum)
        consumer.stop.set()
    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)

    second = Consumer(cfg, lambda env: process(env, cfg, store))      # two files at a time are scanned and rebuilt
    second.stop = consumer.stop
    fast = [lambda: cut_next(cfg, store), lambda: peek_next(cfg, store), lambda: stamp_next(cfg, store), lambda: heads_next(cfg, store),
            lambda: reprint_next(cfg, store)]
    threads = [
        threading.Thread(target=second.run, name="consumer-2"),
        lane("fast", consumer.stop, fast),
        lane("fast-2", consumer.stop, fast),
        lane("fast-3", consumer.stop, fast),
        lane("slow", consumer.stop, [lambda: read_next(cfg, store)], lambda: no_room(cfg)),
    ]
    threads[0].start()
    consumer.run()
    for t in threads:
        t.join()
    srv.shutdown()


if __name__ == "__main__":
    main()
