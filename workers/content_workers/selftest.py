"""Proves on THIS machine that the image can do its job: python -m content_workers.selftest
A scanned page made in memory goes through the real sandbox: A4 rebuild, footer, thumbnail, OCR. deploy/release.sh runs it before a release goes
live, because a library built for newer CPUs dies with "illegal instruction" on our server (no AVX2)."""
from __future__ import annotations

import io
import os
import shutil
import sys
import tempfile
from pathlib import Path

import pypdfium2 as pdfium
from PIL import Image, ImageDraw, ImageFont

from .sandbox import SandboxConfig, run_job


def main() -> int:
    im = Image.new("RGB", (900, 300), "white")
    ImageDraw.Draw(im).text((30, 90), "HELLO SCAN", fill="black", font=ImageFont.load_default(size=80))
    paper = Image.new("RGB", (1000, 1400), "white")
    paper.paste(im, (50, 200))
    pdf = io.BytesIO()
    paper.save(pdf, "PDF")
    job = Path(tempfile.mkdtemp(prefix="job-selftest-", dir=_tmp_dir()))
    try:
        (job / "input").write_bytes(pdf.getvalue())
        r = run_job(job, {"declared_type": "application/pdf"}, SandboxConfig(timeout_seconds=180))
        shutil.copy(job / "out" / "clean.pdf", job / "input")
        run_job(job, {"mode": "stamp", "quote": "Stay curious", "author": "Self Test", "uploader": "ST00XXX000", "upload_id": "x"}, SandboxConfig(timeout_seconds=180))
        read = run_job(job, {"mode": "read"}, SandboxConfig(timeout_seconds=180))
        final = pdfium.PdfDocument((job / "out" / "final.pdf").read_bytes())
        line = final[0].get_textpage().get_text_bounded(top=28)
        checks = {
            "verdict": r.get("ok") is True,
            "A4": final[0].get_size() == (595.0, 842.0),
            "footer": "Stay curious -Self Test" in line,
            "uploader in the metadata": "ST00XXX000" in final.get_metadata_dict()["Keywords"],
            "OCR": "HELLO" in (job / "out" / "text.txt").read_text().upper() and read["pages_read"] == 1,
            "thumbnail": (job / "out" / "thumb.png").stat().st_size > 0,
        }
    finally:
        shutil.rmtree(job, ignore_errors=True)
    for name, ok in checks.items():
        print(("ok   " if ok else "FAIL ") + name)
    return 0 if all(checks.values()) else 1


def _tmp_dir() -> str:
    return os.environ.get("JOB_TMP_DIR") or tempfile.gettempdir()


if __name__ == "__main__":
    sys.exit(main())
