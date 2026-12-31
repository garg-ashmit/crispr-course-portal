import json
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator
from referencing import Registry, Resource

from content_workers import pipeline
from content_workers.consumer import Consumer
from content_workers.errors import Poison, Transient
from . import fixtures as fx
from .conftest import EICAR

EVENTS = Path(__file__).resolve().parents[2] / "contracts" / "events"


def validator(name: str) -> Draft202012Validator:
    reg = Registry().with_resource("envelope.schema.json", Resource.from_contents(json.loads((EVENTS / "envelope.schema.json").read_text())))
    return Draft202012Validator(json.loads((EVENTS / f"{name}.schema.json").read_text()), registry=reg)


def outbox(db):
    return db.execute("SELECT type, data, correlation_id FROM ops.outbox ORDER BY seq").fetchall()


def as_event(row) -> dict:
    return {"id": "11111111-1111-4111-8111-111111111111", "type": row["type"], "version": 1, "occurred_at": "2026-01-13T00:00:00Z",
            "producer": "content-workers", "data": row["data"]}


def test_good_pdf_becomes_prepared(db, store, cfg, make_upload):
    uid, env = make_upload(fx.text_pdf(("Maxwell equations and light", "Second page about optics")), quote="Stay curious", author="Asha")
    assert pipeline.process(env, cfg, store) == "prepared"

    up = db.execute("SELECT * FROM uploads.uploads WHERE id = %s", [uid]).fetchone()
    assert up["status"] == "prepared" and up["pages"] == 2 and len(up["sha256"]) == 64 and up["duplicate_of"] is None
    assert up["checks"]["clamav"] == "ok" and up["checks"]["detected_type"] == "application/pdf"
    # artifacts are in the quarantine bucket next to the original
    clean = store.objects[("quarantine", up["cleaned_key"])]
    assert fx.Read(clean).size() == (595.0, 842.0)
    assert up["stamped_at"] is None and up["checks"]["cleaned_type"] == "application/pdf"
    # the second step: submitted uploads get their footer and the uploader's student ID
    assert pipeline.stamp_next(cfg, store) is True and pipeline.stamp_next(cfg, store) is False
    done = db.execute("SELECT * FROM uploads.uploads WHERE id = %s", [uid]).fetchone()
    f = fx.Read(store.objects[("quarantine", done["final_key"])])
    assert done["stamped_at"] and "Stay curious" in f.text(area=fx.FOOTER) and "ST22CSE001" in f.metadata["Keywords"]
    assert store.objects[("quarantine", up["thumbnail_key"])][:8] == b"\x89PNG\r\n\x1a\n"
    assert "optics" in db.execute("SELECT body FROM uploads.upload_texts WHERE upload_id = %s", [uid]).fetchone()["body"]

    (ev,) = outbox(db)
    assert ev["type"] == "upload.prepared" and ev["data"]["pages"] == 2
    v = validator("upload.prepared")
    assert not list(v.iter_errors(as_event(ev)))


def test_both_lanes(db, store, cfg, make_upload):
    uid, env = make_upload(fx.scan_pdf("HELLO SCAN"))
    db.execute("UPDATE uploads.uploads SET submitted_at = NULL WHERE id = %s", [uid])
    get = lambda: db.execute("SELECT * FROM uploads.uploads WHERE id = %s", [uid]).fetchone()
    assert pipeline.process(env, cfg, store) == "prepared"
    assert get()["head_text"] is None and pipeline.peek_next(cfg, store) and "HELLO" in get()["head_text"].upper()
    assert not pipeline.peek_next(cfg, store) and not pipeline.read_next(cfg, store)          # a draft is not worth the slow lane
    db.execute("UPDATE uploads.uploads SET submitted_at = now() WHERE id = %s", [uid])
    assert pipeline.read_next(cfg, store) and not pipeline.read_next(cfg, store)
    u = get()
    assert u["read_at"] and 0 <= u["readability"] <= 100 and u["checks"]["pages_read"] == 1 and u["checks"]["clamav"] == "ok"
    assert "HELLO" in db.execute("SELECT body FROM uploads.upload_texts WHERE upload_id = %s", [uid]).fetchone()["body"].upper()


def test_a_short_draft_is_read_in_one_go_and_keeps_its_notes(db, store, cfg, make_upload):
    uid, env = make_upload(fx.text_pdf(tuple(f"This is the text of page number {n} of a short paper with enough words" for n in range(1, 4))))
    db.execute("""UPDATE uploads.uploads SET submitted_at = NULL, checks = '{"new_course": "Quantum"}' WHERE id = %s""", [uid])
    assert pipeline.process(env, cfg, store) == "prepared"
    assert not pipeline.peek_next(cfg, store) and pipeline.heads_next(cfg, store) and not pipeline.heads_next(cfg, store) and not pipeline.peek_next(cfg, store)
    u = db.execute("SELECT * FROM uploads.uploads WHERE id = %s", [uid]).fetchone()
    assert len(u["page_heads"]) == 3 and "number 1" in u["head_text"]
    assert u["checks"]["new_course"] == "Quantum" and u["checks"]["clamav"] == "ok"          # sent before it was checked: the note stays


def test_a_bundle_is_looked_through_and_cut(db, store, cfg, make_upload):
    uid, env = make_upload(fx.text_pdf(tuple(f"This is the text of page number {n} of the whole bundle" for n in range(1, 6))))
    db.execute("UPDATE uploads.uploads SET submitted_at = NULL WHERE id = %s", [uid])
    assert pipeline.process(env, cfg, store) == "prepared"
    assert not pipeline.heads_next(cfg, store) and pipeline.peek_next(cfg, store) and pipeline.heads_next(cfg, store) and not pipeline.heads_next(cfg, store)
    heads = db.execute("SELECT page_heads FROM uploads.uploads WHERE id = %s", [uid]).fetchone()["page_heads"]
    assert len(heads) == 5 and "number 4" in heads[3]
    part = db.execute("""INSERT INTO uploads.uploads (user_id, status, course, semester, year, type, title, bucket, object_key, submitted_at, bundle_id, bundle_pages, checks)
                         SELECT user_id, 'uploaded', course, semester, year, type, title, bucket, object_key || '-2', NULL, id, '{4,2}', '{"bundle": {"part": 1}}' FROM uploads.uploads WHERE id = %s RETURNING id""", [uid]).fetchone()["id"]
    assert pipeline.cut_next(cfg, store) and not pipeline.cut_next(cfg, store)
    u = db.execute("SELECT * FROM uploads.uploads WHERE id = %s", [part]).fetchone()
    d = fx.Read(store.objects[("quarantine", u["cleaned_key"])])
    assert u["status"] == "prepared" and u["pages"] == 2 and u["checks"] == {"bundle": {"part": 1}, "clamav": "ok", "cleaned_type": "application/pdf"}
    assert "number 4" in d.text(0) and "number 2" in d.text(1) and d.size() == (595.0, 842.0)


def test_material_is_compared_with_the_syllabus(db, store, cfg, make_upload):
    uid, env = make_upload(fx.text_pdf(("All rights reserved. ISBN 978-0-470-12872-5\n" + "Fourier transform convolution sampling filters\n" * 12,) * 6))
    db.execute("UPDATE uploads.uploads SET type = 'notes', course = 'CSL207' WHERE id = %s", [uid])
    assert pipeline.process(env, cfg, store) == "prepared" and pipeline.read_next(cfg, store)
    c = db.execute("SELECT checks FROM uploads.uploads WHERE id = %s", [uid]).fetchone()["checks"]
    assert c["book_signs"] == ["isbn", "rights"] and c["off_topic"] is True


def test_the_slow_lane_waits_for_room(cfg):
    from dataclasses import replace
    from content_workers.lanes import no_room
    assert no_room(replace(cfg, min_free_memory=0, max_disk_percent=100)) in (None, "the processors are busy")
    assert "memory" in no_room(replace(cfg, min_free_memory=1 << 60))
    assert "disk" in no_room(replace(cfg, max_disk_percent=-1))


def test_drafts_are_prepared_but_not_stamped(db, store, cfg, make_upload):
    uid, env = make_upload(fx.text_pdf())
    db.execute("UPDATE uploads.uploads SET submitted_at = NULL WHERE id = %s", [uid])
    assert pipeline.process(env, cfg, store) == "prepared"
    assert pipeline.stamp_next(cfg, store) is False


def test_redelivery_is_idempotent(db, store, cfg, make_upload):
    uid, env = make_upload(fx.text_pdf())
    assert pipeline.process(env, cfg, store) == "prepared"
    assert pipeline.process(env, cfg, store) == "skipped"
    # a different event id for the same already-decided upload must not decide it again either
    assert pipeline.process({**env, "id": "22222222-2222-4222-8222-222222222222"}, cfg, store) == "skipped"
    assert len(outbox(db)) == 1
    assert db.execute("SELECT count(*) AS n FROM ops.processed_events").fetchone()["n"] == 1


def test_infected_file_is_stopped(db, store, cfg, make_upload):
    uid, env = make_upload(EICAR, content_type="application/pdf")
    assert pipeline.process(env, cfg, store) == "failed"
    up = db.execute("SELECT status, failure_reason, checks, cleaned_key FROM uploads.uploads WHERE id = %s", [uid]).fetchone()
    assert up["status"] == "failed" and up["failure_reason"] == "virus_detected"
    assert "Eicar" in up["checks"]["clamav"] and up["cleaned_key"] is None
    (ev,) = outbox(db)
    assert ev["type"] == "upload.failed" and ev["data"] == {"upload_id": uid, "reason": "virus_detected"}
    assert not list(validator("upload.failed").iter_errors(as_event(ev)))


@pytest.mark.parametrize("data,ctype,reason", [
    (b"MZ\x90\x00" + b"\0" * 200, "application/pdf", "unsupported_type"),
    (fx.png_bytes(fx.text_image("x")), "application/pdf", "type_mismatch"),
    (b"%PDF-1.7\n" + b"\xde\xad" * 300, "application/pdf", "corrupt_file"),
    (fx.encrypted_pdf(), "application/pdf", "encrypted_file"),
])
def test_bad_files_fail_with_a_reason(db, store, cfg, make_upload, data, ctype, reason):
    uid, env = make_upload(data, content_type=ctype)
    assert pipeline.process(env, cfg, store) == "failed"
    assert db.execute("SELECT failure_reason FROM uploads.uploads WHERE id = %s", [uid]).fetchone()["failure_reason"] == reason


def test_size_mismatch_fails(db, store, cfg, make_upload):
    uid, env = make_upload(fx.text_pdf(), size=12345)
    assert pipeline.process(env, cfg, store) == "failed"
    assert db.execute("SELECT failure_reason FROM uploads.uploads WHERE id = %s", [uid]).fetchone()["failure_reason"] == "size_mismatch"


def test_duplicate_is_flagged_not_rejected(db, store, cfg, make_upload):
    same = fx.text_pdf(("identical content",))
    first, e1 = make_upload(same)
    second, e2 = make_upload(same)
    pipeline.process(e1, cfg, store)
    pipeline.process(e2, cfg, store)
    up = db.execute("SELECT status, duplicate_of FROM uploads.uploads WHERE id = %s", [second]).fetchone()
    assert up["status"] == "prepared" and str(up["duplicate_of"]) == first
    assert [e["data"].get("duplicate_of") for e in outbox(db)] == [None, first]


def test_infrastructure_trouble_is_transient_and_leaves_the_upload_untouched(db, store, cfg, make_upload, clamd):
    uid, env = make_upload(fx.text_pdf())
    store.fail_download = True
    with pytest.raises(Transient):
        pipeline.process(env, cfg, store)
    store.fail_download = False
    from dataclasses import replace
    with pytest.raises(Transient):
        pipeline.process(env, replace(cfg, clamav_port=1), store)        # clamd unreachable
    assert db.execute("SELECT status FROM uploads.uploads WHERE id = %s", [uid]).fetchone()["status"] == "uploaded"
    assert outbox(db) == []
    assert pipeline.process(env, cfg, store) == "prepared"               # and the retry succeeds


def test_poison_and_missing_upload(db, store, cfg):
    with pytest.raises(Poison):
        pipeline.process({"id": "x"}, cfg, store)
    # the uploader removed the draft before its turn came: nothing to do, and no error
    assert pipeline.process({"id": "1", "data": {"upload_id": "00000000-0000-4000-8000-000000000000"}}, cfg, store) == "skipped"


def test_temp_dir_is_wiped_after_every_job(db, store, cfg, make_upload):
    for data in (fx.text_pdf(), EICAR):
        _, env = make_upload(data)
        pipeline.process(env, cfg, store)
    assert list(Path(cfg.tmp_dir).iterdir()) == []


def test_consumer_classifies_outcomes(cfg):
    def handler(env):
        if env["data"] == "t":
            raise Transient("x")
        if env["data"] == "b":
            raise RuntimeError("bug")
        return "prepared"
    c = Consumer(cfg, handler)
    msg = lambda d, t="upload.received": json.dumps({"type": t, "data": d}).encode()
    assert c._handle(msg("ok")) == ("ack", "")
    assert c._handle(msg("t"))[0] == "retry"
    assert c._handle(msg("b"))[0] == "retry"                 # a bug must not lose the message
    assert c._handle(b"not json")[0] == "dead"
    assert c._handle(msg("ok", "upload.approved"))[0] == "dead"


def test_a_file_of_a_deleted_person_is_printed_again_without_name_and_bt_id(db, store, cfg, make_upload):
    uid, env = make_upload(fx.text_pdf(("Maxwell equations and light",)), quote="Stay curious", author="Asha")
    assert pipeline.process(env, cfg, store) == "prepared" and pipeline.stamp_next(cfg, store) and not pipeline.reprint_next(cfg, store)
    u = db.execute("SELECT * FROM uploads.uploads WHERE id = %s", [uid]).fetchone()
    store.objects[("published", "p")] = old = store.objects[("quarantine", u["final_key"])]
    assert "Asha" in fx.Read(old).text() and "ST22CSE001" in str(fx.Read(old).metadata)
    db.execute("""UPDATE uploads.uploads SET status = 'approved', published_bucket = 'published', published_key = 'p', footer_author = NULL, uploader_student_id = NULL,
                  uploader_name = 'deleted user', reprint = true WHERE id = %s""", [uid])
    # a copy with another number of pages, or one the store does not give back, changes nothing and keeps the original
    original = ("quarantine", u["object_key"])
    db.execute("UPDATE uploads.uploads SET pages = 2 WHERE id = %s", [uid])
    with pytest.raises(RuntimeError, match="1 pages instead of 2"):
        pipeline.reprint_next(cfg, store)
    assert store.objects[("published", "p")] == old and original in store.objects
    db.execute("UPDATE uploads.uploads SET pages = 1 WHERE id = %s", [uid])
    put = store.upload
    store.upload = lambda b, k, p, t: store.objects.__setitem__((b, k), b"half")
    with pytest.raises(RuntimeError, match="another file"):
        pipeline.reprint_next(cfg, store)
    store.upload = put
    assert original in store.objects and db.execute("SELECT reprint FROM uploads.uploads WHERE id = %s", [uid]).fetchone()["reprint"]
    assert pipeline.reprint_next(cfg, store) and not pipeline.reprint_next(cfg, store)
    assert original not in store.objects and ("quarantine", u["cleaned_key"]) in store.objects
    for where in (("published", "p"), ("quarantine", u["final_key"])):
        d = fx.Read(store.objects[where])
        assert "Stay curious" in d.text(area=fx.FOOTER) and "Maxwell" in d.text() and "Asha" not in d.text()
        assert "ST22" not in str(d.metadata) and "Asha" not in str(d.metadata) and b"ST22" not in store.objects[where]


def test_a_word_file_of_a_deleted_person_loses_the_name_in_its_properties(db, store, cfg, make_upload):
    import io
    import zipfile
    word = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    data = fx.docx("Maxwell equations by hand", extra={**fx.props(), **fx.comments(), "word/media/image1.png": fx.png_bytes(fx.text_image("x"))})
    uid, env = make_upload(data, content_type=word)
    assert pipeline.process(env, cfg, store) == "prepared"
    u = db.execute("SELECT * FROM uploads.uploads WHERE id = %s", [uid]).fetchone()
    store.objects[("published", "w")] = data
    db.execute("UPDATE uploads.uploads SET status = 'approved', published_bucket = 'published', published_key = 'w', reprint = true WHERE id = %s", [uid])
    assert pipeline.reprint_next(cfg, store) and not pipeline.reprint_next(cfg, store)
    before = zipfile.ZipFile(io.BytesIO(data))
    for where in (("published", "w"), ("quarantine", u["object_key"])):
        z = zipfile.ZipFile(io.BytesIO(store.objects[where]))
        assert z.testzip() is None and z.namelist() == before.namelist()
        for n in z.namelist():
            assert b"Asha" not in z.read(n)
            assert n.startswith(("docProps/", "word/comments", "word/people", "word/header")) or z.read(n) == before.read(n)      # text and pictures are the same
        from defusedxml import ElementTree
        assert all(ElementTree.fromstring(z.read(n)) is not None for n in fx.comments())
        assert b'w:author="Author"' in z.read("word/comments.xml") and b'w:initials="A"' in z.read("word/comments.xml") and b'the text w:author="me" stays' in z.read("word/comments.xml")
        assert b'w:author="Author"' in z.read("word/header1.xml") and b'<w:t>new</w:t>' in z.read("word/header1.xml") and b"person" not in z.read("word/people.xml")
        core = z.read("docProps/core.xml").decode()
        assert "<dc:creator></dc:creator>" in core and "<dc:title>Light</dc:title>" in core and 'xsi:type="dcterms:W3CDTF"' in core
        assert b"Heading" in z.read("docProps/app.xml")


def test_names_of_people_who_commented_on_slides_go():
    from content_workers.job.office import _anonymous
    for name, xml in fx.slide_authors().items():
        out = _anonymous(name, xml.encode()).decode()
        assert "Asha" not in out and 'name="Author" initials="A"' in out and ("lastIdx" in out or 'id="{1}"' in out)


def test_a_moderator_stops_the_reading(cfg, store, db, make_upload, monkeypatch):
    uid, env = make_upload(fx.text_pdf())
    assert pipeline.process(env, cfg, store) == "prepared"
    db.execute("UPDATE uploads.uploads SET submitted_at = now(), queue_pos = 1 WHERE id = %s", [uid])
    seen = []

    def slow(row, spec, _cfg, _store, use, key="cleaned_key", tick=None):
        tick(3, 17)
        seen.append(db.execute("SELECT done, total FROM uploads.reading WHERE upload_id = %s", [uid]).fetchone())
        db.execute("UPDATE uploads.reading SET stop = true WHERE upload_id = %s", [uid])
        tick(4, 17)
        raise AssertionError("not stopped")

    monkeypatch.setattr(pipeline, "_job_on_clean", slow)
    assert pipeline.read_next(cfg, store)
    assert seen == [{"done": 3, "total": 17}]
    assert db.execute("SELECT read_at FROM uploads.uploads WHERE id = %s", [uid]).fetchone()["read_at"] is None
    assert not db.execute("SELECT 1 FROM uploads.reading").fetchone()
