"""Runs inside the workers container while ClamAV is stopped: the retry of an upload.received must reach the retry queue and come back.
Uses the app's own rights on the broker, so it also proves that these rights are enough."""
import json, os, time, urllib.request, uuid
import pika

def metric():
    text = urllib.request.urlopen("http://127.0.0.1:3000/metrics").read().decode()
    return next((float(l.split()[1]) for l in text.splitlines() if l.startswith("worker_retries_total ")), 0)

import psycopg
with psycopg.connect(os.environ["DATABASE_URL"]) as db:
    row = db.execute("SELECT * FROM uploads.uploads LIMIT 0"); cols = [c.name for c in row.description]
    src = dict(zip(cols, db.execute("SELECT * FROM uploads.uploads WHERE status = 'approved' LIMIT 1").fetchone()))
    new = str(uuid.uuid4())
    db.execute("INSERT INTO uploads.uploads (id, user_id, course, semester, year, type, title, content_type, size_bytes, bucket, object_key) VALUES (%s, %s, 'CSL207', 4, 2020, 'notes', 'Waits for the scanner', %s, %s, %s, %s)",
               [new, src["user_id"], src["content_type"], src["size_bytes"], src["bucket"], src["object_key"] + ".waits"])
from content_workers.config import Config
from content_workers.storage import Storage
store = Storage(Config.from_env())
store.download(src["bucket"], src["object_key"], "/tmp/again.pdf", 10**8)
store.upload(src["bucket"], src["object_key"] + ".waits", "/tmp/again.pdf", src["content_type"])
before = metric()
ch = pika.BlockingConnection(pika.URLParameters(os.environ["AMQP_URL"])).channel(); ch.confirm_delivery()
ch.basic_publish("crisper.events", "upload.received", json.dumps({"id": str(uuid.uuid4()), "type": "upload.received", "version": 1, "data": {"upload_id": new}}).encode())
for _ in range(60):
    if metric() > before: print("ok   the file waits in the retry queue"); break
    time.sleep(1)
else: raise SystemExit("no retry happened: look at the log of the workers")
