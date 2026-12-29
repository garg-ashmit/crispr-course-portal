"""The consumer on a real, throwaway broker with the rights this app gets (deploy/test/broker-user.sh)."""
import dataclasses
import json
import os
import threading
import time

import pika
import pytest

from content_workers.consumer import DLQ, QUEUE, RETRY, RETRY_EXCHANGE, Consumer
from content_workers.errors import Transient

URL = os.environ.get("TEST_AMQP_URL")
pytestmark = pytest.mark.skipif(not URL, reason="TEST_AMQP_URL not set")


@pytest.fixture
def ch():
    conn = pika.BlockingConnection(pika.URLParameters(os.environ["TEST_AMQP_ADMIN_URL"]))
    ch = conn.channel()
    for q in (QUEUE, RETRY, DLQ):
        ch.queue_purge(q)
    yield ch
    for q in (QUEUE, RETRY, DLQ):
        ch.queue_purge(q)
    conn.close()


def _until(ok, seconds=20):
    end = time.monotonic() + seconds
    while not ok():
        assert time.monotonic() < end, "waited too long"
        time.sleep(0.05)


def test_retry_goes_through_our_own_exchange_and_comes_back(cfg, ch):
    seen = []

    def handler(env):
        seen.append(env["data"])
        if env["data"] == "never" or seen.count(env["data"]) < 3:
            raise Transient("the scanner is down")
        return "prepared"

    c = Consumer(dataclasses.replace(cfg, amqp_url=URL, max_attempts=5), handler)
    c.first_pause = 0.2
    t = threading.Thread(target=c.run)
    t.start()
    try:
        assert c.connected.wait(15)
        for d in ("later", "never"):
            ch.basic_publish("crisper.events", "upload.received", json.dumps({"type": "upload.received", "data": d}).encode())
        _until(lambda: ch.queue_declare(DLQ, passive=True).method.message_count == 1)
        assert seen.count("later") == 3 and seen.count("never") == 5
        ch.queue_delete(RETRY)                                   # somebody deletes the retry queue: the worker waits, the message is not lost
        ch.basic_publish("crisper.events", "upload.received", json.dumps({"type": "upload.received", "data": "again"}).encode())
        _until(lambda: not c.connected.is_set())
        time.sleep(0.7)
        assert not c.connected.is_set() and seen.count("again") == 1
        ch.queue_declare(RETRY, durable=True, arguments={"x-message-ttl": 300, "x-dead-letter-exchange": RETRY_EXCHANGE, "x-dead-letter-routing-key": QUEUE})
        ch.queue_bind(RETRY, RETRY_EXCHANGE, RETRY)
        _until(lambda: seen.count("again") == 3)
    finally:
        c.stop.set()
        t.join(15)
    assert ch.queue_declare(QUEUE, passive=True).method.message_count == 0
