"""The printed line: quote (slanted) and name (bold), at the right edge, 8.5 pt. public/assets/line.js counts with the same letter widths."""
from __future__ import annotations

import io
import unicodedata
from functools import lru_cache
from pathlib import Path

import uharfbuzz as hb
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen.canvas import Canvas

SIZE = 8.5
FONTS = Path("/usr/share/fonts")
SLANTED, BOLD = "LiberationSans-Italic", "LiberationSans-Bold"   # exactly as wide as Helvetica
# Letters these two do not have, in this order. DejaVu also has symbols and simple faces; Noto has the scripts of India.
MORE = ["DejaVuSans", *(f"NotoSans{s}" for s in ("Devanagari", "Bengali", "Gujarati", "Gurmukhi", "Kannada", "Malayalam", "Oriya", "Tamil", "Telugu")),
        "NotoNaskhArabic", "NotoSansSymbols2", "NotoSansMath"]


def _file(name: str) -> Path | None:
    files = [p for p in FONTS.rglob(f"{name}*.ttf") if p.stem in (name, f"{name}-Regular") or p.stem.startswith(f"{name}[")]
    return min(files, key=lambda p: len(p.name), default=None)


@lru_cache(None)
def _latin(name: str) -> TTFont | None:
    file = _file(name)
    if file is None:
        return None
    pdfmetrics.registerFont(TTFont(name, str(file)))
    return pdfmetrics.getFont(name)


@lru_cache(None)
def _other(name: str) -> hb.Font | None:
    file = _file(name)
    return hb.Font(hb.Face(hb.Blob.from_file_path(str(file)))) if file else None


def _has(name: str, ch: str) -> bool:
    if name in (SLANTED, BOLD):
        font = _latin(name)
        return font is not None and ord(ch) in font.face.charToGlyph
    font = _other(name)
    return font is not None and bool(font.get_nominal_glyph(ord(ch)))


class _Shaped:
    """Letters that join, stack and change places (Devanagari and others), put together by HarfBuzz and drawn as shapes."""

    def __init__(self, name: str, text: str) -> None:
        self.font = _other(name)
        buf = hb.Buffer()
        buf.add_str(text)
        buf.guess_segment_properties()
        hb.shape(self.font, buf)
        self.glyphs = list(zip(buf.glyph_infos, buf.glyph_positions))
        self.em = self.font.face.upem

    def width(self, size: float) -> float:
        return sum(p.x_advance for _, p in self.glyphs) * size / self.em

    def draw(self, c: Canvas, x: float, y: float, size: float) -> None:
        k = size / self.em
        for info, pos in self.glyphs:
            path = c.beginPath()
            at = [0.0, 0.0]
            ox, oy = x + pos.x_offset * k, y + pos.y_offset * k

            def to(px, py):
                at[:] = px, py
                return ox + px * k, oy + py * k

            def quad(cx, cy, px, py, _):
                sx, sy = at
                one, two = (sx + 2 * (cx - sx) / 3, sy + 2 * (cy - sy) / 3), (px + 2 * (cx - px) / 3, py + 2 * (cy - py) / 3)
                path.curveTo(*to(*one), *to(*two), *to(px, py))

            f = hb.DrawFuncs()
            f.set_move_to_func(lambda px, py, _: path.moveTo(*to(px, py)))
            f.set_line_to_func(lambda px, py, _: path.lineTo(*to(px, py)))
            f.set_cubic_to_func(lambda a, b, d, e, px, py, _: path.curveTo(*to(a, b), *to(d, e), *to(px, py)))
            f.set_quadratic_to_func(quad)
            f.set_close_path_func(lambda _: path.close())
            self.font.draw_glyph(info.codepoint, f)
            c.drawPath(path, stroke=0, fill=1, fillMode=1)       # non-zero: the parts of a letter may overlap
            x, y = x + pos.x_advance * k, y + pos.y_advance * k


def runs(text: str, first: str) -> list[tuple[str, str]]:
    """[(font, text)]: every letter in the first font that has it; marks and joiners stay with the letter before them. What no font has is left out."""
    out: list[list[str]] = []
    for ch in text:
        joined = out and (unicodedata.category(ch).startswith("M") or ch in "‌‍")
        names = [out[-1][0]] if joined and _has(out[-1][0], ch) else [first, *MORE]
        if out and ch == " " and _has(out[-1][0], ch):
            names = [out[-1][0]]
        name = next((n for n in names if _has(n, ch)), None)
        if name is None:
            continue
        if out and out[-1][0] == name:
            out[-1][1] += ch
        else:
            out.append([name, ch])
    return [(n, t) for n, t in out]


def footer_pdf(quote: str, author: str, box: tuple[float, float, float, float], page: tuple[float, float]) -> bytes:
    """One transparent page with the line in `box`. It gets smaller rather than being cut off."""
    if _latin(SLANTED) is None or _latin(BOLD) is None:
        raise RuntimeError("the fonts Liberation Sans are not installed")
    found = (runs(quote + (" " if author else ""), SLANTED) if quote else []) + (runs(f"-{author}", BOLD) if author else [])
    parts = [(n, t, None if n in (SLANTED, BOLD) else _Shaped(n, t)) for n, t in found]
    width = lambda n, t, shaped, size: shaped.width(size) if shaped else pdfmetrics.stringWidth(t, n, size)
    x0, y0, x1, y1 = box
    wide = sum(width(*p, SIZE) for p in parts)
    size = SIZE * min(1.0, (x1 - x0) / wide) if wide else SIZE
    b = io.BytesIO()
    c = Canvas(b, pagesize=page, invariant=1)
    c.setFillColorRGB(0x22 / 255, 0x22 / 255, 0x22 / 255)
    x, y = x1 - wide * size / SIZE, (y0 + y1) / 2 - size * 0.35
    for n, t, shaped in parts:
        if shaped:
            shaped.draw(c, x, y, size)
        else:
            c.setFont(n, size)
            c.drawString(x, y, t)
        x += width(n, t, shaped, size)
    c.showPage()
    c.save()
    return b.getvalue()
