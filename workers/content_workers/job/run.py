from __future__ import annotations

import os
import zipfile
from concurrent.futures import ThreadPoolExecutor

from . import detect as d
from .detect import Rejected
from .images import clean_image
from .ocr import PageText, ocr_image, ocr_page
from .office import docx_text, pptx_text, without_names
from .language import blocked_words
from .pdfs import count_readable_pages, cut, page_text, page_texts, render_page, stamp, standardize, thumbnail


def run(jobdir: str, spec: dict) -> dict:
    src = os.path.join(jobdir, "input")
    out = os.path.join(jobdir, "out")
    os.makedirs(out, exist_ok=True)
    try:
        return _run(src, out, spec)
    except Rejected as r:
        return {"ok": False, "error": r.code, "detail": r.detail[:500]}


def _run(src: str, out: str, spec: dict) -> dict:
    mode = spec.get("mode", "prepare")
    if mode == "stamp":
        pages = stamp(src, os.path.join(out, "final.pdf"), quote=spec.get("quote", ""), author=spec.get("author", ""),
                      title=spec.get("title", ""), uploader=spec.get("uploader", ""), upload_id=spec.get("upload_id", ""))
        if spec.get("check"):                                    # the original is deleted after this: the new copy must be whole
            pages = count_readable_pages(os.path.join(out, "final.pdf"))
        return {"ok": True, "pages": pages}
    if mode == "nameless":
        kind = d.detect(src)
        if kind not in (d.DOCX, d.PPTX):
            raise Rejected("unsupported_type", "not a Word or PowerPoint document")
        with zipfile.ZipFile(src) as zf:
            without_names(zf, os.path.join(out, "final.office"))
        if d.detect(os.path.join(out, "final.office")) != kind:
            raise Rejected("corrupt_file", "the document changed its type")
        return {"ok": True, "detected_type": kind}
    if mode == "peek":
        return _peek(src, out, spec)
    if mode == "heads":
        return _heads(src, out, spec)
    if mode == "cut":
        pages = cut(src, os.path.join(out, "clean.pdf"), [int(n) for n in spec["pages"]])
        thumbnail(os.path.join(out, "clean.pdf"), os.path.join(out, "thumb.png"))
        return {"ok": True, "pages": pages}
    if mode == "read":
        return _read(src, out, spec)
    return _prepare(src, out, spec)


def _prepare(src: str, out: str, spec: dict) -> dict:
    """Fast lane: only what the uploader has to wait for. No OCR here."""
    detected = d.detect(src)
    declared = spec.get("declared_type")
    if declared and declared != detected:
        raise Rejected("type_mismatch", f"declared {declared}, content is {detected}")
    max_chars = int(spec.get("text_max_chars", 1_000_000))
    res: dict = {"ok": True, "detected_type": detected, "cleaned": None, "thumbnail": None, "pages": None, "scan_pages": 0}

    if detected in (d.PDF, d.PNG, d.JPEG):
        page_src = src
        if detected != d.PDF:                                # re-encode first: drops EXIF (location, phone) and hidden payloads
            page_src, _ = clean_image(src, detected, out)
        clean = os.path.join(out, "clean.pdf")
        r = standardize(page_src, clean, title=spec.get("title", ""), max_pages=int(spec.get("max_pages", 2000)),
                        text_max_chars=max_chars, image=detected != d.PDF, whole=bool(spec.get("finished")) and detected == d.PDF)
        if r.blank_pages == r.pages:
            raise Rejected("blank_file", "every page is empty")
        thumbnail(clean, os.path.join(out, "thumb.png"))
        res.update(pages=r.pages, cleaned="clean.pdf", thumbnail="thumb.png", logo_clipped_pages=r.logo_clipped_pages, scan_pages=len(r.ocr_candidates))
        text = "\n".join(r.source_text)
    else:
        with zipfile.ZipFile(src) as zf:
            text, res["pages"] = docx_text(zf, max_chars) if detected == d.DOCX else pptx_text(zf, max_chars)

    text = text.replace("\x00", "")[:max_chars]
    with open(os.path.join(out, "text.txt"), "w", encoding="utf-8") as f:
        f.write(text)
    res["text_chars"] = len(text.strip())
    hits = blocked_words(text)                               # typed text is taken at its word; scans are checked in the slow lane
    if hits:
        raise Rejected("bad_language", f"{len(hits)} blocked word(s)")
    return res


def _head(src: str, out: str, spec: dict, pno: int) -> str:
    """The top of a page: college, course, exam, date. 45% of the page at 150 dpi reads about as well as the whole page and is three times faster."""
    text = page_text(src, pno, top=0.45)
    if len(text.strip()) < 60:
        png = os.path.join(out, f"peek{pno}.png")
        render_page(src, pno, png, dpi=150, top=0.45)
        text = ocr_image(png, spec.get("ocr_langs", "eng"), 40)
        os.unlink(png)
    return text.replace("\x00", "")[:3000]


def _peek(src: str, out: str, spec: dict) -> dict:
    return {"ok": True, "head": _head(src, out, spec, 0)}


def _heads(src: str, out: str, spec: dict) -> dict:
    """The top of every page, to find where the papers of a bundle begin."""
    with ThreadPoolExecutor(2) as pool:
        heads = list(pool.map(lambda i: _head(src, out, spec, i), range(min(int(spec["count"]), int(spec.get("limit", 100))))))
    return {"ok": True, "heads": heads}


def sample_pages(pages: list[int], limit: int) -> list[int]:
    """Everything when short; otherwise the first five, the last two and the rest evenly spread."""
    if len(pages) <= limit:
        return pages
    middle, n = pages[5:-2], limit - 7
    return pages[:5] + [middle[i * len(middle) // n] for i in range(n)] + pages[-2:]


def _read(src: str, out: str, spec: dict) -> dict:
    """Slow lane: read the pages that are pictures, rate how readable they are, and find words a moderator should look at."""
    os.nice(19)
    langs, timeout = spec.get("ocr_langs", "eng"), int(spec.get("ocr_page_timeout", 120))
    texts, scans = page_texts(src)
    chosen = sample_pages(scans, int(spec.get("ocr_sample", 17)))

    ready = [0]

    def say(more: int) -> None:                             # for the moderator's queue: pages done / pages to read
        ready[0] += more
        with open("progress", "w", encoding="ascii") as f:
            f.write(f"{ready[0]}/{len(chosen)}")

    def one(i: int) -> tuple[int, PageText]:
        png = os.path.join(out, f"ocr_{i}.png")
        render_page(src, i, png)
        try:
            return i, ocr_page(png, langs, timeout)
        finally:
            os.unlink(png)
            say(1)

    say(0)

    with ThreadPoolExecutor(int(spec.get("ocr_parallel", 4))) as pool:
        read = dict(pool.map(one, chosen))
    for i, p in read.items():
        texts[i] = p.text
    # a page with a handful of recognised words is not readable, however sure tesseract is of them
    scores = [p.confidence * min(1.0, p.words / 30) for p in read.values()] + [100.0] * (len(texts) - len(scans))
    words: dict[str, list[int]] = {}
    for i, t in enumerate(texts):
        for w in set(blocked_words(t)):
            words.setdefault(w, []).append(i + 1)
    with open(os.path.join(out, "text.txt"), "w", encoding="utf-8") as f:
        f.write("\n".join(texts).replace("\x00", "")[:int(spec.get("text_max_chars", 1_000_000))])
    return {"ok": True, "readability": round(sum(scores) / len(scores)) if scores else 0, "pages_read": len(read), "scan_pages": len(scans),
            "word_pages": sorted({n for pages in words.values() for n in pages})[:50]}
