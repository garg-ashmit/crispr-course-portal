"""PDF standardization: "graft to a new canvas".

Every upload becomes a brand-new A4 PDF (595 x 842 pt). The source page is placed as an isolated Form XObject inside the
content rectangle (proportional, centred, never stretched), then a solid white footer strip is drawn edge to edge. The
attribution is typeset in it later (stamp). Nothing is edited in place, so damaged source streams cannot corrupt the output, and
because only page content is carried across, document-level JavaScript, open-actions, embedded files and form scripts are dropped.
Notes, drawings and filled-in form fields that a PDF app put on top of a page become part of the page, as the app drew them.

Libraries (no AGPL): pikepdf (MPL-2.0) takes PDFs apart and builds them, PDFium through pypdfium2 (BSD/Apache-2.0) draws pages and
reads their text, reportlab (BSD) with HarfBuzz (Apache-2.0) typesets the footer. Coordinates are those of PDF: y grows upwards.
"""
from __future__ import annotations

import io
import logging
import threading
from dataclasses import dataclass

import pikepdf
import pypdfium2 as pdfium
from pikepdf import Array, Dictionary, Name
from PIL import Image
from pypdfium2.raw import FPDF_PAGEOBJ_IMAGE

from .detect import Rejected
from .footer import footer_pdf

A4_W = 595.0
A4_H = 842.0
FOOTER_H = 28.0
USABLE_H = A4_H - FOOTER_H
LOGO_ZONE = 35.0   # scanner logos sit in the bottom 35 pt
LOGO_MAX_H = 30.0
MAX_QUOTE = 200
MAX_AUTHOR = 60
PRODUCER = "Crispr Content Portal"

_pdfium = threading.Lock()   # PDFium must never run in two threads of one process at once

Box = tuple[float, float, float, float]


@dataclass
class PdfResult:
    pages: int
    logo_clipped_pages: int
    source_text: list[str]       # text per source page (may be empty for scans)
    source_page_count: int
    blank_pages: int             # pages with nothing on them
    ocr_candidates: list[int]    # scan-like pages: (almost) no text layer but an image on the page


def _clean(s: str | None, limit: int) -> str:
    return " ".join((s or "").split())[:limit]


def _box(raw, m: pikepdf.Matrix = pikepdf.Matrix()) -> Box:
    """A rectangle after a transformation, corners in order."""
    x0, y0, x1, y1 = (float(v) for v in raw)
    ps = [m.transform(p) for p in ((x0, y0), (x1, y0), (x0, y1), (x1, y1))]
    xs, ys = [p[0] for p in ps], [p[1] for p in ps]
    return min(xs), min(ys), max(xs), max(ys)


def _visible(page: pikepdf.Page) -> Box:
    """The part of a page that viewers show. Broken boxes are common in the wild; then US Letter, as other programs do."""
    letter = (0.0, 0.0, 612.0, 792.0)
    try:
        media = _box(page.mediabox)
    except Exception:
        media = letter
    if not (media[2] - media[0] > 1 and media[3] - media[1] > 1):
        media = letter
    try:
        c = _box(page.cropbox)
        both = max(c[0], media[0]), max(c[1], media[1]), min(c[2], media[2]), min(c[3], media[3])
    except Exception:
        return media
    return both if both[2] - both[0] > 1 and both[3] - both[1] > 1 else media


def _logo_top(reader: pdfium.PdfDocument | None, pno: int, matrix: pikepdf.Matrix, page: Box) -> float | None:
    """The upper edge of a discrete image logo sitting in the bottom margin, so that scaling does not push it up into the content."""
    if reader is None or page[3] - page[1] < 4 * LOGO_ZONE:       # on a tiny page everything is near the bottom
        return None
    try:
        with _pdfium:
            p = reader[pno]
            try:
                for o in p.get_objects(filter=[FPDF_PAGEOBJ_IMAGE]):
                    box, up = _box(o.get_bounds()), o.container
                    while up is not None:                        # an image inside a form
                        box, up = _box(box, pikepdf.Matrix(*up.get_matrix().get())), up.container
                    box = _box(box, matrix)
                    if box[3] - page[1] <= LOGO_ZONE and box[3] - box[1] <= LOGO_MAX_H:
                        return box[3] + 2
            finally:
                p.close()
    except Exception:
        return None
    return None


def _image_page(pdf: pikepdf.Pdf, path: str) -> None:
    """A photo as a page of its own size. A JPEG goes in as it is, without losing quality once more."""
    with Image.open(path) as im:
        w, h = im.size
        if im.format == "JPEG" and im.mode == "RGB":
            with open(path, "rb") as f:
                x = pikepdf.Stream(pdf, f.read(), Filter=Name.DCTDecode)
        else:
            if im.mode in ("RGBA", "LA", "PA") or "transparency" in im.info:
                im = im.convert("RGBA")
                im = Image.alpha_composite(Image.new("RGBA", im.size, "white"), im)
            im = im.convert("L" if im.mode in ("1", "L") else "RGB")
            x = pikepdf.Stream(pdf, im.tobytes())
        x.Type, x.Subtype, x.Width, x.Height, x.BitsPerComponent = Name.XObject, Name.Image, w, h, 8
        x.ColorSpace = Name.DeviceGray if im.mode == "L" else Name.DeviceRGB
    page = pdf.add_blank_page(page_size=(w, h))
    page.obj.Resources = Dictionary(XObject=Dictionary(Im=x))
    page.obj.Contents = pdf.make_stream(b"%d 0 0 %d 0 0 cm /Im Do" % (w, h))


def _open(path: str) -> pikepdf.Pdf:
    try:
        return pikepdf.open(path)
    except pikepdf.PasswordError as e:
        raise Rejected("encrypted_file", "PDF is password protected") from e
    except Exception as e:
        raise Rejected("corrupt_file", f"cannot open PDF: {e}") from e


def _keep_notes(pdf: pikepdf.Pdf) -> None:
    """What people wrote or drew with a PDF app lies on top of the page as annotations. It becomes page content; hidden ones and pop-up windows do not."""
    try:
        if pdf.Root.get("/AcroForm") is not None:
            pdf.generate_appearance_streams()                    # form fields whose app left the drawing to the viewer
        pdf.flatten_annotations("screen")
    except Exception:                                            # damaged notes: the pages themselves still count
        logging.getLogger("content-workers").warning("notes could not be kept")


def _save(pdf: pikepdf.Pdf, path: str, info: dict[str, str]) -> None:
    for k, v in {**info, "Creator": PRODUCER, "Producer": PRODUCER}.items():
        pdf.docinfo[f"/{k}"] = pikepdf.String(v)
    pdf.save(path, object_stream_mode=pikepdf.ObjectStreamMode.generate)


def _place(out: pikepdf.Pdf, page: pikepdf.Page, reader: pdfium.PdfDocument | None, pno: int, whole: bool = False) -> tuple[Box, bool]:
    """Puts a page on a new A4 page. Returns where it stands and whether a logo was cut off. whole: the page has its footer already, nothing is covered."""
    strip = 0.0 if whole else FOOTER_H
    page.trimbox = Array(_visible(page))                         # as_form_xobject takes the trim box; people see the crop box
    form = page.as_form_xobject()                                # /Rotate and /UserUnit end up in its matrix
    matrix = pikepdf.Matrix(form.Matrix) if "/Matrix" in form else pikepdf.Matrix()
    x0, y0, x1, y1 = seen = _box(form.BBox, matrix)
    logo = None if whole else _logo_top(reader, pno, matrix, seen)
    if logo is not None:
        y0 = logo
    s = min(A4_W / (x1 - x0), (A4_H - strip) / (y1 - y0))
    w, h = (x1 - x0) * s, (y1 - y0) * s
    left, low = (A4_W - w) / 2, strip + (A4_H - strip - h) / 2
    new = out.add_blank_page(page_size=(A4_W, A4_H))
    new.obj.Resources = Dictionary(XObject=Dictionary(Page=out.copy_foreign(form)))
    new.obj.Contents = out.make_stream(
        f"q {s:.6f} 0 0 {s:.6f} {left - x0 * s:.4f} {low - y0 * s:.4f} cm {x0:.4f} {y0:.4f} {x1 - x0:.4f} {y1 - y0:.4f} re W n /Page Do Q\n"
        f"{'' if whole else f'q 1 1 1 rg 0 0 {A4_W:g} {FOOTER_H:g} re f Q'}\n".encode())
    return (left, low, left + w, low + h), logo is not None


def _text(page: pdfium.PdfPage, **area: float) -> str:
    t = page.get_textpage()
    try:
        return t.get_text_bounded(**area).replace("\r\n", "\n").replace("\r", "\n").replace("￾", "-").replace("\x02", "-")
    finally:
        t.close()


def _has_image(page: pdfium.PdfPage) -> bool:
    return any(True for _ in page.get_objects(filter=[FPDF_PAGEOBJ_IMAGE]))


def _draw(page: pdfium.PdfPage, scale: float, crop: Box = (0, 0, 0, 0), grey: bool = False) -> Image.Image:
    """crop: how much is left out at the left, bottom, right and top"""
    bitmap = page.render(scale=scale, crop=crop, grayscale=grey, may_draw_forms=False)
    try:
        im = bitmap.to_pil()
        return im.convert("L" if grey else "RGB") if im.mode != ("L" if grey else "RGB") else im.copy()
    finally:
        bitmap.close()


def _is_blank(page: pdfium.PdfPage, at: Box) -> bool:
    """(Almost) one single colour where the source page stands."""
    data = sorted(_draw(page, 0.5, (at[0] + 1, at[1] + 1, A4_W - at[2] + 1, A4_H - at[3] + 1), grey=True).tobytes())
    return not data or data[int(len(data) * 0.998)] - data[int(len(data) * 0.002)] < 24


def standardize(src_path: str, out_path: str, *, title: str, max_pages: int, text_max_chars: int, image: bool = False, whole: bool = False) -> PdfResult:
    """Rebuild on A4 with an EMPTY footer strip. The name and quote come later (stamp), once the uploader has chosen them."""
    reader = None
    if image:                                                    # a photo of a paper becomes a one-page PDF
        src = pikepdf.new()
        try:
            _image_page(src, src_path)
        except Exception as e:
            raise Rejected("corrupt_file", f"cannot read image: {e}") from e
    else:
        src = _open(src_path)
    try:
        try:
            n = len(src.pages)
        except Exception as e:
            raise Rejected("corrupt_file", f"cannot read the pages: {e}") from e
        if n == 0:
            raise Rejected("corrupt_file", "PDF has no pages")
        if n > max_pages:
            raise Rejected("too_many_pages", f"{n} pages, limit {max_pages}")
        if not image:
            _keep_notes(src)
            try:
                with _pdfium:
                    reader = pdfium.PdfDocument(src_path)        # only to look for logos: a file it cannot open is rebuilt all the same
            except pdfium.PdfiumError:
                pass

        places: list[Box] = []
        clipped = 0
        with pikepdf.new() as out:
            for pno in range(n):
                try:
                    at, logo = _place(out, src.pages[pno], reader, pno, whole)
                except Exception as e:
                    raise Rejected("corrupt_file", f"page {pno + 1} cannot be processed: {e}") from e
                places.append(at)
                clipped += logo
            try:
                _save(out, out_path, {"Title": _clean(title, 200)})
            except pikepdf.PdfError as e:
                raise Rejected("corrupt_file", f"cannot be rebuilt: {e}") from e
    finally:
        with _pdfium:
            if reader is not None:
                reader.close()
        src.close()

    # from here on only our own, clean file is read
    texts: list[str] = []
    scan_like: list[int] = []
    total = blank = 0
    with _pdfium, pdfium.PdfDocument(out_path) as doc:
        for pno, at in enumerate(places):
            page = doc[pno]
            try:
                t = _text(page) if total < text_max_chars else ""
                if len(t.strip()) < 25 and _has_image(page):
                    scan_like.append(pno)
                blank += not t.strip() and _is_blank(page, at)
            except pdfium.PdfiumError as e:
                raise Rejected("corrupt_file", f"page {pno + 1} cannot be read: {e}") from e
            finally:
                page.close()
            total += len(t)
            texts.append(t)
    return PdfResult(pages=n, blank_pages=blank, logo_clipped_pages=clipped, source_text=texts, source_page_count=n, ocr_candidates=scan_like)


def cut(clean_path: str, out_path: str, pages: list[int]) -> int:
    """Pages (1-based, in this order) of a standardized bundle as a PDF of their own."""
    with pikepdf.open(clean_path) as doc, pikepdf.new() as out:
        if not pages or min(pages) < 1 or max(pages) > len(doc.pages) or len(set(pages)) != len(pages):
            raise ValueError(f"cannot cut pages {pages} out of {len(doc.pages)}")
        for n in pages:
            out.pages.append(doc.pages[n - 1])
        _save(out, out_path, {"Title": str(doc.docinfo.get("/Title", ""))})
        return len(out.pages)


def stamp(clean_path: str, out_path: str, *, quote: str, author: str, title: str, uploader: str, upload_id: str) -> int:
    """The standardized PDF plus the footer text on every page, and who uploaded it in the document's properties."""
    quote, author, who = _clean(quote, MAX_QUOTE), _clean(author, MAX_AUTHOR), _clean(uploader, 40)
    with pikepdf.open(clean_path) as doc:
        if quote or author:
            with pikepdf.open(io.BytesIO(footer_pdf(quote, author, (15.0, 2.0, A4_W - 15.0, FOOTER_H - 2.0), (A4_W, A4_H)))) as line:
                text = doc.copy_foreign(line.pages[0].as_form_xobject())       # once in the file, used by every page
            for page in doc.pages:
                name = page.add_resource(text, Name.XObject)
                page.contents_add(b"q", prepend=True)
                page.contents_add(f"Q q {name} Do Q".encode())
        info = {"Title": _clean(title, 200), "Author": author or who, "Subject": f"Uploaded by {who}" if who else "",
                "Keywords": f"{f'uploader:{who}, ' if who else ''}upload:{upload_id}"}
        _save(doc, out_path, info)
        return len(doc.pages)


def count_readable_pages(pdf_path: str) -> int:
    """Opens the file as a viewer does and loads every page. Fails when one cannot be loaded."""
    with _pdfium, pdfium.PdfDocument(pdf_path) as doc:
        for i in range(len(doc)):
            doc[i].close()
        return len(doc)


def page_text(pdf_path: str, pno: int, top: float = 1.0) -> str:
    with _pdfium, pdfium.PdfDocument(pdf_path) as doc:
        page = doc[pno]
        return _text(page, bottom=page.get_height() * (1 - top))


def page_texts(pdf_path: str) -> tuple[list[str], list[int]]:
    """(text of every page, the pages that are pictures without text)"""
    texts = []
    with _pdfium, pdfium.PdfDocument(pdf_path) as doc:
        for i in range(len(doc)):
            page = doc[i]
            texts.append(_text(page))
            page.close()
    return texts, [i for i, t in enumerate(texts) if len(t.strip()) < 25]


def render_page(pdf_path: str, pno: int, out_png: str, max_side: int = 2000, dpi: int = 200, top: float = 1.0) -> None:
    with _pdfium, pdfium.PdfDocument(pdf_path) as doc:
        page = doc[pno]
        w, h = page.get_size()
        im = _draw(page, min(dpi / 72.0, max_side / max(w, h)), (0, h * (1 - top), 0, 0))
    im.save(out_png, compress_level=1)                           # read once by tesseract and deleted


def thumbnail(pdf_path: str, out_png: str, width: int = 400) -> None:
    with _pdfium, pdfium.PdfDocument(pdf_path) as doc:
        page = doc[0]
        im = _draw(page, width / page.get_width())
    im.save(out_png, optimize=True)
