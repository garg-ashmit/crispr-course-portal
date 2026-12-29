#!/usr/bin/env python3
"""Uses the running app like people do (stand-ins of test/stand-ins.yml): sign in, upload, virus scan, review, publish, download, delete a person.
usage: smoke.py <paper.pdf>      Standard library only."""
import http.cookiejar, io, json, re, subprocess, sys, time, urllib.error, urllib.parse, urllib.request, uuid, zipfile

BASE, IDP = "http://localhost:18100", "http://oidc.localhost:8181"
STUDENT, MOD = "00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000003"

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a): return None

class Person:
    def __init__(self, sub=None, **claims):
        self.open = urllib.request.build_opener(NoRedirect, urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
        if sub is None: return
        url = self.get("/login")[1]["location"]
        claims["aud"] = ["content-portal", "urn:crisper:api"]
        back = self.get(url.replace(IDP, "http://127.0.0.1:8181"), {"username": sub, "claims": json.dumps(claims)}, {"host": "oidc.localhost:8181"})[1]["location"]
        assert back.startswith(BASE + "/auth/callback"), back
        assert self.get(back)[0] == 302, "sign-in failed"
        self.csrf = re.search(r'name="csrf" value="([^"]+)"', self.get("/my")[2].decode()).group(1)
    def get(self, url, form=None, headers=None):
        data = urllib.parse.urlencode(form).encode() if isinstance(form, dict) else form
        try: r = self.open.open(urllib.request.Request(url if "://" in url else BASE + url, data, headers or {}), timeout=60)
        except urllib.error.HTTPError as e: r = e
        return r.status, r.headers, r.read()
    def upload(self, name, data, **f):
        b = uuid.uuid4().hex
        fields = {"csrf": self.csrf, "title": "Operating Systems smoke", "course": "CSL207", "semester": "4", "year": YEAR, "type": "pyq", "exam_type": "end_sem", "footer_author": "Smoke Student", "footer_quote": "Stay curious", **f}
        body = b"".join(f'--{b}\r\ncontent-disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode() for k, v in fields.items())
        body += f'--{b}\r\ncontent-disposition: form-data; name="file"; filename="{name}"\r\n\r\n'.encode() + data + f"\r\n--{b}--\r\n".encode()
        s, h, page = self.get("/upload", body, {"content-type": f"multipart/form-data; boundary={b}"})
        assert s == 303, (s, re.sub(r"<[^>]+>", " ", page.decode())[-600:])
        return h["location"].split("uploaded=")[1]

YEAR = "2022" if "--delete" in sys.argv else "2023"      # a second run needs a paper that is not there yet
def ok(text): print("ok  ", text, flush=True)
def sql(q): return subprocess.run(["docker", "compose", "-p", "content-portal", "exec", "-T", "db", "psql", "-U", "postgres", "-d", "content", "-At", "-c", q], capture_output=True, text=True, check=True, stdin=subprocess.DEVNULL).stdout.strip()
def until(q, want, seconds):
    t = time.time()
    while (got := sql(q)) != want:
        assert time.time() - t < seconds, f"{q} is still {got!r}, not {want!r}"
        time.sleep(2)
    return round(time.time() - t)

assert Person().get("/pyq")[1]["location"].startswith("/login"); ok("nothing is visible without signing in")
s = Person(STUDENT, name="Aarav", email="st22cse001@students.example.org", roles=["student"])
m = Person(MOD, name="Mira", email="mira@students.example.org", roles=["moderator"], acr="urn:crisper:mfa")
ok("student and moderator signed in (code + PKCE)")
assert s.get("/moderate")[0] == 403 and Person(MOD, name="Mira", roles=["moderator"]).get("/moderate")[0] == 403; ok("no review for students, nor for a moderator without second factor")

paper = s.upload("paper.pdf", open(sys.argv[1], "rb").read())
ok(f"scanned, rebuilt, stamped and read in {until(f'''SELECT status, stamped_at IS NOT NULL, read_at IS NOT NULL FROM uploads.uploads WHERE id = '{paper}' ''', 'prepared|t|t', 300)} s")
z = io.BytesIO()
with zipfile.ZipFile(z, "w") as f:
    f.writestr("word/document.xml", "<w/>"); f.writestr("word/x.com", "X5O!P%@AP[4\\PZX54(P^)7CC)7}$" + "EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*")
virus = s.upload("notes.docx", z.getvalue(), type="notes", exam_type="", title="Notes with a test virus")
until(f"SELECT status, failure_reason FROM uploads.uploads WHERE id = '{virus}'", "failed|virus_detected", 120); ok("the test virus was stopped")

assert m.get("/moderate/c/CSL207")[0] == 200
code, _, page = m.get(f"/moderate/{paper}/approve", {"csrf": m.csrf, "seen": "1", "ticked": "unread,blurry,footer,words,twin"}); assert code == 303, page[-500:]
code, h, pdf = s.get(f"/items/{paper}/download"); assert code == 200 and pdf.startswith(b"%PDF"); ok(f"published and downloaded ({len(pdf)} bytes)")
assert f"/items/{paper}".encode() in s.get("/pyq/c/CSL207")[2]; ok("it is in the library")
until("SELECT count(*) FROM ops.outbox WHERE sent_at IS NULL", "0", 60); ok("all events reached the broker")

if "--delete" in sys.argv:
    event = {"id": str(uuid.uuid4()), "type": "user.deleted", "version": 1, "occurred_at": "2026-01-29T00:00:00Z", "producer": "crisper-one", "data": {"user_id": STUDENT}}
    send = "import pika,sys; c=pika.BlockingConnection(pika.URLParameters('amqp://stand-in:stand-in@crisper-broker/')).channel(); c.basic_publish('crisper.events','user.deleted',sys.argv[1].encode())"
    subprocess.run(["docker", "compose", "-p", "content-portal", "exec", "-T", "workers", "python", "-c", send, json.dumps(event)], check=True, stdin=subprocess.DEVNULL)
    seen = lambda: subprocess.run(["docker", "compose", "-p", "content-portal", "exec", "-T", "workers", "python", "-c", "import pypdfium2, sys; d = pypdfium2.PdfDocument(sys.stdin.buffer.read()); print(d[0].get_textpage().get_text_bounded(top=28), d.get_metadata_dict())"], input=m.get(f"/items/{paper}/download")[2], capture_output=True, check=True).stdout.decode()
    before = seen(); assert "ST22CSE001" in before, before
    until(f"SELECT uploader_name, uploader_student_id IS NULL FROM uploads.uploads WHERE id = '{paper}'", "deleted user|t", 60)
    assert s.get("/my")[0] == 302; ok("a deleted person is signed out and the name is gone")
    until(f"SELECT reprint FROM uploads.uploads WHERE id = '{paper}'", "f", 60)
    after = seen(); assert "ST22CSE001" not in after and "Aarav" not in after and after != before, after; ok("the published file was printed again without the name")
print("SMOKE PASSED")
