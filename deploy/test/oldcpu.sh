#!/usr/bin/env bash
# For older servers: runs the programs on an emulated processor without AVX2. a library built for newer processors dies with "illegal instruction".
# usage: oldcpu.sh <web image> <workers image>      needs a static qemu-x86_64 (package qemu-user-static, or qemu-user in newer systems) and gcc
set -euo pipefail
ulimit -c 0      # the control program below dies on purpose: a crash file would hold every variable of this shell
Q="$(command -v qemu-x86_64-static || command -v qemu-x86_64)"; T="$(mktemp -d)"
run() { local img=$1; shift; docker run --rm -i --network none --user 0 --tmpfs /tmp -v "$Q:/qemu:ro" -v "$T:/t:ro" --entrypoint /qemu "$img" -cpu IvyBridge,-x2apic,-tsc-deadline "$@"; }
# the control: this program needs AVX2 and must die, otherwise the whole test proves nothing
echo 'void _start(void){__asm__("vpmulld %ymm0,%ymm1,%ymm2\n mov $60,%eax\n xor %edi,%edi\n syscall");}' > "$T/a.c"; gcc -nostdlib -static -o "$T/a" "$T/a.c"
grep -q avx2 /proc/cpuinfo && "$T/a" >/dev/null
if "$Q" -cpu IvyBridge "$T/a" >/dev/null 2>&1; then echo "the emulator lets AVX2 through: this test proves nothing" >&2; exit 1; fi; echo "ok   control: a program with AVX2 dies here"

run "$1" /usr/local/bin/node -e "Promise.all(['content/service.js','app.js','tools/import.js','web/auth.js'].map((f)=>import('/app/dist/'+f))).then(()=>{const c=require('crypto');c.createHash('sha256').update('x').digest();c.generateKeyPairSync('ec',{namedCurve:'P-256'});console.log('ok   web: all code loads, hashes and keys work')},(e)=>{console.error(e);process.exit(1)})"
run "$2" /usr/local/bin/python - <<'PY'
import io, boto3, pika, psycopg, prometheus_client, content_workers.main
from content_workers.job import pdfs
from PIL import Image, ImageDraw, ImageFont
im = Image.new("RGB", (1200, 400), "white"); ImageDraw.Draw(im).text((40, 120), "HELLO SCAN", fill="black", font=ImageFont.load_default(size=110))
im.save("/tmp/scan.pdf", "PDF"); r = pdfs.standardize("/tmp/scan.pdf", "/tmp/clean.pdf", title="x", max_pages=9, text_max_chars=9999); assert r.ocr_candidates == [0]
pdfs.stamp("/tmp/clean.pdf", "/tmp/final.pdf", quote="Stay curious \u0915\u094d\u0937", author="Name", title="x", uploader="y", upload_id="z"); pdfs.render_page("/tmp/final.pdf", 0, "/tmp/final.png")
assert "Stay curious" in pdfs.page_text("/tmp/final.pdf", 0) and Image.open("/tmp/final.png").size[1] == 2000
print("ok   workers: every library loads, a scan is placed on A4, drawn and saved")
PY
docker run --rm --network none -v "$T:/out" --user 0 --entrypoint python "$2" -c "
from PIL import Image, ImageDraw, ImageFont
im = Image.new('RGB', (1200, 400), 'white'); ImageDraw.Draw(im).text((40, 120), 'HELLO SCAN', fill='black', font=ImageFont.load_default(size=110)); im.save('/out/scan.png')"
run "$2" /usr/bin/tesseract /t/scan.png stdout 2>/dev/null | grep -q "HELLO SCAN" || { echo "FAIL workers: reading (OCR) works" >&2; exit 1; }; echo "ok   workers: reading (OCR) works"
clam="$(grep -oE 'docker.io/clamav/clamav:\S+' "$(dirname "$0")/../docker-compose.yml")"; echo 'Test.Word:0:*:48454c4c4f' > "$T/t.ndb"; echo HELLO > "$T/x.txt"; chmod a+rx "$T"; chmod a+r "$T/t.ndb" "$T/x.txt"
{ run "$clam" /usr/bin/clamscan -d /t/t.ndb /t/x.txt || true; } | grep -q "Test.Word.UNOFFICIAL FOUND" || { echo "FAIL clamav: scans and finds" >&2; exit 1; }; echo "ok   clamav: scans and finds"
run "$(grep -oE 'docker.io/dxflrs/garage:\S+' "$(dirname "$0")/../docker-compose.yml")" /garage --version >/dev/null || { echo "FAIL garage: starts" >&2; exit 1; }; echo "ok   garage: starts"
run "$(grep -oE 'docker.io/library/postgres:\S+' "$(dirname "$0")/../docker-compose.yml")" /usr/local/bin/postgres --version >/dev/null || { echo "FAIL postgres: starts" >&2; exit 1; }; echo "ok   postgres: starts"
