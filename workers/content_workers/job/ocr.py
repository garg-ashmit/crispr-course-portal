"""tesseract, one process per page. OMP_THREAD_LIMIT=1: several pages at once is faster than one page on several threads (measured)."""
from __future__ import annotations

import os
import subprocess
from dataclasses import dataclass


@dataclass
class PageText:
    text: str = ""
    confidence: float = 0.0      # mean word confidence, 0 to 100, longer words count more
    words: int = 0


def _run(path: str, langs: str, timeout: int, *extra: str) -> str:
    try:
        p = subprocess.run(["tesseract", path, "stdout", "-l", langs, "--psm", "3", *extra], capture_output=True, timeout=timeout,
                           env={**os.environ, "OMP_THREAD_LIMIT": "1"}, stdin=subprocess.DEVNULL)
    except subprocess.TimeoutExpired:
        return ""
    return p.stdout.decode("utf-8", "replace") if p.returncode == 0 else ""


def ocr_image(path: str, langs: str, timeout: int) -> str:
    return _run(path, langs, timeout)


def ocr_page(path: str, langs: str, timeout: int) -> PageText:
    lines: dict[tuple[str, ...], list[str]] = {}
    total = weight = 0.0
    words = 0
    for row in _run(path, langs, timeout, "tsv").splitlines()[1:]:
        c = row.split("\t")
        if len(c) != 12 or not c[11].strip():
            continue
        lines.setdefault(tuple(c[2:5]), []).append(c[11])
        n = sum(ch.isalnum() for ch in c[11])
        if n >= 2:
            total += max(float(c[10]), 0) * n
            weight += n
            words += 1
    return PageText("\n".join(" ".join(w) for w in lines.values()), total / weight if weight else 0.0, words)
