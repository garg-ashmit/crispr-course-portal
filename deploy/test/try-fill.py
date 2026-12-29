#!/usr/bin/env python3
"""LAPTOP ONLY, after try.sh start: publishes three sample files the way people do, so that the library is not empty. With --check it also tries refusals and the
deletion of a person (afterwards: try.sh remove, start again).      Standard library only."""
import http.cookiejar, os, re, subprocess, sys, time, urllib.error, urllib.parse, urllib.request, uuid
from pathlib import Path

TRY = os.environ.get("TRY_NAME", "cp-try")
BASE, HERE = f"http://localhost:{os.environ.get('TRY_PORT', 18100)}", Path(__file__).parent
SAMPLES = HERE / "samples"

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a): return None

class Person:
    def __init__(self, who):
        self.open = urllib.request.build_opener(NoRedirect, urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
        back = self.get(self.get("/login")[1]["location"] + f"&as={who}")[1]["location"]
        assert self.get(back)[0] == 302, "sign-in failed"
        self.csrf = re.search(r'name="csrf" value="([^"]+)"', self.get("/my")[2].decode()).group(1)
    def get(self, url, data=None, headers=None):
        if isinstance(data, dict): data = urllib.parse.urlencode(data).encode()
        try: r = self.open.open(urllib.request.Request(url if "://" in url else BASE + url, data, headers or {}), timeout=60)
        except urllib.error.HTTPError as e: r = e
        return r.status, r.headers, r.read()
    def upload(self, name, **f):
        b = uuid.uuid4().hex
        fields = {"csrf": self.csrf, "semester": "4", "type": "pyq", "exam_type": "end_sem", "footer_author": "Asha", "footer_quote": "Stay curious.", **f}
        body = b"".join(f'--{b}\r\ncontent-disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode() for k, v in fields.items())
        body += f'--{b}\r\ncontent-disposition: form-data; name="file"; filename="{Path(name).name}"\r\n\r\n'.encode() + (SAMPLES / name).read_bytes() + f"\r\n--{b}--\r\n".encode()
        s, h, page = self.get("/upload", body, {"content-type": f"multipart/form-data; boundary={b}"})
        assert s == 303, (s, re.sub(r"<[^>]+>", " ", page.decode())[-400:])
        return h["location"].split("uploaded=")[1]

def sql(q): return subprocess.run(["podman", "exec", f"{TRY}-db", "psql", "-U", "postgres", "-d", "content", "-Atc", q], capture_output=True, text=True, check=True).stdout.strip()
def until(q, want, seconds=180):
    t = time.time()
    while (got := sql(q)) != want:
        assert time.time() - t < seconds, f"{q} is still {got!r}, not {want!r}"
        time.sleep(1)
def ready(u): until(f"SELECT status, stamped_at IS NOT NULL, read_at IS NOT NULL FROM uploads.uploads WHERE id = '{u}'", "prepared|t|t")
def publish(m, u):
    s, _, page = m.get(f"/moderate/{u}/approve", {"csrf": m.csrf, "seen": "1,2,3", "ticked": "unread,blurry,footer,words,twin,office,share,topic"})
    assert s == 303, (s, re.sub(r"<[^>]+>", " ", page.decode())[-400:])

student, teacher, mod = Person("student"), Person("teacher"), Person("moderator")
for who, name, f in [(student, "seed/daa-end-2023.pdf", {"title": "Design and Analysis of Algorithms End Sem 2022-23", "course": "CSL205", "year": "2022"}),
                     (student, "seed/se-end-2023.pdf", {"title": "Software Engineering End Sem 2022-23", "course": "CSL206", "year": "2022"}),
                     (teacher, "seed/os-notes.pdf", {"title": "Module 1: introduction", "course": "CSL207", "year": "2025", "type": "notes", "exam_type": "", "footer_author": "Tara"})]:
    u = who.upload(name, **f); ready(u); publish(mod, u)
    print("published", name)

if "--check" in sys.argv:
    assert student.get("/moderate")[0] == 403 and teacher.get("/moderate")[0] == 403 and mod.get("/moderate")[0] == 200
    refused = student.upload("8-empty-pages.pdf", title="Empty pages", course="CSL207", year="2023"); until(f"SELECT failure_reason FROM uploads.uploads WHERE id = '{refused}'", "blank_file"); print("empty file refused")
    word = student.upload("5-notes.docx", title="Module 2: scheduling", course="CSL207", year="2025", type="notes", exam_type=""); ready(word); publish(mod, word)
    waits = student.upload("2-scanned-paper.pdf", title="SE end sem", course="CSL206", year="2023"); ready(waits)
    bad = student.upload("7-too-blurry.pdf", title="OS mid sem", course="CSL207", year="2025", exam_type="mid_sem"); ready(bad)
    print("readability: scan and blurry", sql(f"SELECT readability FROM uploads.uploads WHERE id IN ('{waits}', '{bad}') ORDER BY id = '{bad}'").split())
    assert mod.get(f"/moderate/{bad}/reject", {"csrf": mod.csrf, "reason": "Too blurry to read"})[0] == 303 and b"Too blurry to read" in student.get("/my")[2]; print("rejected, the student sees why")
    pdf = sql("SELECT id FROM uploads.uploads WHERE course = 'CSL206' AND status = 'approved'")
    assert b"Software Engineering" in student.get("/pyq/c/CSL206")[2] and student.get("/search.json")[0] == 200
    key = f"(SELECT object_key FROM uploads.uploads WHERE id = '{pdf}')"
    seen = lambda data: subprocess.run(["podman", "exec", "-i", f"{TRY}-workers", "python", "-c", "import pypdfium2, sys; d = pypdfium2.PdfDocument(sys.stdin.buffer.read()); print(len(d), d[0].get_textpage().get_text_bounded(top=28), d.get_metadata_dict())"], input=data, capture_output=True, check=True).stdout.decode()
    before = seen(mod.get(f"/items/{pdf}/download")[2]); assert "ST22CSE001" in before and "Asha" in before and mod.get(f"/moderate/{pdf}/file?original=1")[0] == 200
    stored = lambda: subprocess.run(["podman", "exec", f"{TRY}-workers", "python", "-c", "import sys; from content_workers.config import Config; from content_workers.storage import Storage\ns = Storage(Config.from_env())._s3; print(*sorted(o['Key'].rsplit('/', 1)[1] for o in s.list_objects_v2(Bucket='quarantine')['Contents']))"], capture_output=True, text=True, check=True).stdout.split()
    assert pdf in stored()
    subprocess.run([HERE / "try.sh", "delete", "student"], check=True, stdout=subprocess.DEVNULL)
    until("SELECT count(*) FROM uploads.uploads WHERE uploader_name = 'Asha Student' OR uploader_student_id IS NOT NULL OR reprint", "0", 90)
    after, left = seen(mod.get(f"/items/{pdf}/download")[2]), stored()
    assert after.startswith("1 ") and "Stay curious" in after and "ST22CSE001" not in after and "Asha" not in after and mod.get(f"/moderate/{pdf}/file?original=1")[0] == 404
    assert pdf not in left and f"{pdf}.clean" in left and not any(waits in x for x in left), left; print("student deleted: published copy without student ID, original gone, waiting files gone")
    import io, zipfile
    z = zipfile.ZipFile(io.BytesIO(mod.get(f"/items/{word}/download")[2])); assert not any(b"Asha" in z.read(n) for n in z.namelist()) and b"Round robin" in z.read("word/document.xml"); print("Word file has no names, the text is there")
    assert student.get("/my")[0] == 302; print("signed out.   ALL OK")
