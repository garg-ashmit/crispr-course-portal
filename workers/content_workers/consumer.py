"""RabbitMQ consumer for upload.received.

This app may create nothing on the shared broker: the broker's operator makes everything (RUNBOOK.txt, BROKER; on a laptop and
in tests deploy/test/broker-user.sh). Here we only check that it is there:
  crisper.events --upload.received--> content-workers.upload-received
  retry:  content-workers.retry --> content-workers.upload-received.retry (waits) --> content-workers.retry --> main queue
  dead:   crisper.dlx --content-workers.upload-received.dead--> content-workers.upload-received.dlq
Delivery is at-least-once; the pipeline is idempotent on the event id. Failed attempts go to the retry queue with an attempt
counter; after max_attempts (or for a poison message) the message is dead-lettered.
Processing runs in a thread so this thread keeps answering broker heartbeats during a long OCR job.
"""
from __future__ import annotations

import json
import logging
import threading
from concurrent.futures import ThreadPoolExecutor
from typing import Callable

import pika
from prometheus_client import Counter

from .config import Config
from .errors import Poison, Transient

QUEUE = "content-workers.upload-received"
RETRY = QUEUE + ".retry"
RETRY_EXCHANGE = "content-workers.retry"
DLQ = QUEUE + ".dlq"
RETRIES = Counter("worker_retries_total", "Messages sent to the retry queue")
DEAD = Counter("worker_dead_lettered_total", "Messages dead-lettered", ["reason"])
logger = logging.getLogger("content-workers")

Handler = Callable[[dict], str]


class Consumer:
    first_pause = 5.0

    def __init__(self, cfg: Config, handler: Handler) -> None:
        self.cfg = cfg
        self.handler = handler
        self.stop = threading.Event()
        self.connected = threading.Event()
        self._pool = ThreadPoolExecutor(max_workers=1)

    @staticmethod
    def check(ch) -> None:
        ch.exchange_declare(RETRY_EXCHANGE, passive=True)
        for q in (QUEUE, RETRY, DLQ):
            ch.queue_declare(q, passive=True)

    def run(self) -> None:
        params = pika.URLParameters(self.cfg.amqp_url)
        params.heartbeat = 30
        failed = 0
        while not self.stop.is_set():
            conn = None
            try:
                conn = pika.BlockingConnection(params)
                ch = conn.channel()
                ch.confirm_delivery()
                self.check(ch)
                ch.basic_qos(prefetch_count=1)
                self.connected.set()
                failed = 0
                logger.info("consumer connected")
                self._loop(conn, ch)
            except pika.exceptions.AMQPError as e:
                failed += 1
                logger.warning("broker not usable, trying again: %r", e)
            finally:
                self.connected.clear()
                if conn is not None and conn.is_open:              # refused by the broker: do not leave a connection behind at every try
                    try:
                        conn.close()
                    except pika.exceptions.AMQPError:
                        pass
            self.stop.wait(min(60, self.first_pause * 2 ** max(0, failed - 1)))        # 5 seconds, 10, 20, 40, then one minute

    def _loop(self, conn, ch) -> None:
        while not self.stop.is_set():
            conn.process_data_events(time_limit=1)
            method, props, body = ch.basic_get(QUEUE, auto_ack=False)
            if method is None:
                continue
            fut = self._pool.submit(self._handle, body)
            while not fut.done():
                conn.process_data_events(time_limit=1)           # keep heartbeats flowing during long jobs
            action, reason = fut.result()
            headers = dict(props.headers or {})
            attempt = int(headers.get("x-attempt", 0))
            if action == "ack":
                ch.basic_ack(method.delivery_tag)
            elif action == "retry" and attempt + 1 < self.cfg.max_attempts:
                headers["x-attempt"] = attempt + 1
                ch.basic_publish(RETRY_EXCHANGE, RETRY, body, pika.BasicProperties(
                    delivery_mode=2, content_type="application/json", headers=headers), mandatory=True)   # confirmed and in a queue before the ack below
                RETRIES.inc()
                ch.basic_ack(method.delivery_tag)
            else:
                DEAD.labels(reason if action == "dead" else "attempts_exhausted").inc()
                logger.error("dead-lettering message: %s", reason)
                ch.basic_nack(method.delivery_tag, requeue=False)

    def _handle(self, body: bytes) -> tuple[str, str]:
        try:
            envelope = json.loads(body)
            if not isinstance(envelope, dict) or envelope.get("type") != "upload.received":
                raise Poison("not an upload.received envelope")
            self.handler(envelope)
            return "ack", ""
        except (Poison, ValueError) as e:
            return "dead", f"poison: {e}"
        except Transient as e:
            logger.warning("transient failure, will retry: %s", e)
            return "retry", str(e)
        except Exception as e:                                     # a bug must not lose the message
            logger.exception("unexpected error while processing")
            return "retry", f"unexpected: {e}"
