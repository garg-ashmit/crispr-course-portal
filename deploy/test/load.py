#!/usr/bin/env python3
"""Five students send a 20-page scan each at the same moment: how long it takes and what every container needs at most."""
import sys; sys.argv = ["smoke.py"]
import pathlib, threading
src = (pathlib.Path(__file__).parent / "smoke.py").read_text()
exec(src[:src.index('assert Person().get("/pyq")')])
MAKE = """
import io, random, sys
from PIL import Image, ImageDraw, ImageFont
random.seed(int(sys.argv[1])); pages = []; font = ImageFont.load_default(size=34); words = "operating system process memory deadlock paging explain compare marks question answer any three".split()
for p in range(20):
    im = Image.effect_noise((1654, 2339), 18).point(lambda v: min(255, v + 110)).convert("RGB"); w = ImageDraw.Draw(im)
    for y in range(120, 2200, 62): w.text((120, y), " ".join(random.choices(words, k=9)), fill="black", font=font)
    pages.append(im)
b = io.BytesIO(); pages[0].save(b, "PDF", save_all=True, append_images=pages[1:], quality=80, resolution=200); sys.stdout.buffer.write(b.getvalue())
"""
dc = ["docker", "compose", "-p", "content-portal"]
files = [subprocess.run([*dc, "exec", "-T", "workers", "python", "-c", MAKE, str(i)], capture_output=True, check=True, stdin=subprocess.DEVNULL).stdout for i in range(5)]
people = [Person(f"00000000-0000-4000-8000-0000000001{i:02}", name=f"Load {i}", roles=["student"]) for i in range(5)]
t, ids = time.time(), []
def go(p, f): ids.append(p.upload("scan.pdf", f, type="notes", exam_type="", title="Load test"))
ts = [threading.Thread(target=go, args=a) for a in zip(people, files)]
[x.start() for x in ts]; [x.join() for x in ts]
assert len(ids) == 5; print(f"5 files, {sum(map(len, files)) / 1e6:.0f} MB, 100 scanned pages: received after {time.time() - t:.0f} s", flush=True)
where = "id IN ('" + "','".join(ids) + "')"
until(f"SELECT count(*) FROM uploads.uploads WHERE {where} AND status = 'prepared' AND stamped_at IS NOT NULL", "5", 600); print(f"ready for a moderator after {time.time() - t:.0f} s", flush=True)
until(f"SELECT count(*) FROM uploads.uploads WHERE {where} AND read_at IS NOT NULL", "5", 900); print(f"all pages read (OCR) after {time.time() - t:.0f} s", flush=True)
for c in ("web", "workers", "clamav", "db", "garage"):
    i = subprocess.run([*dc, "ps", "-q", c], capture_output=True, text=True).stdout.strip()
    peak = next(pathlib.Path("/sys/fs/cgroup").glob(f"**/docker-{i}.scope/memory.peak")).read_text()
    cpu = next(pathlib.Path("/sys/fs/cgroup").glob(f"**/docker-{i}.scope/cpu.stat")).read_text().split()[1]
    print(f"{c:8} most memory {int(peak) / 2**20:6.0f} MB (with file cache)   processor time {int(cpu) / 1e6:6.0f} s", flush=True)
print(subprocess.run(["docker", "run", "--rm", "-v", "/var/lib/docker/volumes:/v:ro", "--entrypoint", "sh", "docker.io/library/postgres:17-alpine", "-c", "du -sm /v/content-portal_*"], capture_output=True, text=True).stdout)
