import json
from pathlib import Path

import pikepdf
import pytest
from PIL import Image
from reportlab.lib.utils import ImageReader

from content_workers.sandbox import SandboxConfig, run_job
from . import fixtures as fx

PDF, PNG, JPEG = "application/pdf", "image/png", "image/jpeg"
DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation"


def process(tmp: Path, data: bytes, declared: str, **spec):
    (tmp / "input").write_bytes(data)
    cfg = SandboxConfig(timeout_seconds=120, cpu_seconds=100, memory_bytes=3 * 1024**3, file_bytes=512 * 1024**2)
    r = run_job(tmp, {"declared_type": declared, "ocr_page_timeout": 60, **spec}, cfg)
    return r, tmp / "out"


def test_text_pdf_is_standardized_to_a4_with_an_empty_footer(tmp_path):
    r, out = process(tmp_path, fx.text_pdf(), PDF, title="Thermo")
    assert r["ok"] and r["pages"] == 2 and r["scan_pages"] == 0 and r["thumbnail"] == "thumb.png"
    d = fx.Read(out / "clean.pdf")
    assert d.size(0) == d.size(1) == (595.0, 842.0)
    assert "Hello from page one" in d.text() and d.text(area=fx.FOOTER).strip() == ""
    assert "thermodynamics" in (out / "text.txt").read_text()


def stamp(tmp_path, **spec):
    r, out = process(tmp_path, fx.text_pdf(), PDF, title="Thermo")
    return process(tmp_path, (out / "clean.pdf").read_bytes(), PDF, mode="stamp", title="Thermo", upload_id="u-1", **spec)


def test_stamp_adds_the_footer_to_every_page_and_the_bt_id_to_the_metadata(tmp_path):
    r, out = stamp(tmp_path, quote="Stay curious", author="Night Owl", uploader="ST22CSE001")
    d = fx.Read(out / "final.pdf")
    assert r["pages"] == len(d.pages) == 2
    for i in range(2):
        assert "Stay curious -Night Owl" in d.text(i, fx.FOOTER)
    assert "Hello from page one" in d.text()
    m = d.metadata
    assert m["Title"] == "Thermo" and m["Author"] == "Night Owl" and m["Subject"] == "Uploaded by ST22CSE001" and "uploader:ST22CSE001" in m["Keywords"]


def test_footer_input_is_escaped(tmp_path):
    _, out = stamp(tmp_path, quote="<b>bold</b> & <script>alert(1)</script>", author="A<i>", uploader="X")
    assert "<script>alert(1)</script>" in fx.Read(out / "final.pdf").text(area=fx.FOOTER)     # shown literally, not interpreted


def test_blank_documents_are_refused(tmp_path):
    r, _ = process(tmp_path, fx.blank_pdf(), PDF)
    assert r["ok"] is False and r["error"] == "blank_file"


def test_vulgar_documents_are_refused_and_ordinary_words_are_not(tmp_path):
    r, _ = process(tmp_path, fx.text_pdf(("this exam is bullshit, sorry",)), PDF)
    assert r["error"] == "bad_language"
    t2 = tmp_path / "b"; t2.mkdir()
    r, _ = process(t2, fx.text_pdf(("Class analysis: grape rape seed oil, Dick and Lund, cocktail, shift register",)), PDF)
    assert r["ok"]


def test_javascript_and_open_actions_do_not_survive(tmp_path):
    r, out = process(tmp_path, fx.js_pdf(), PDF)
    raw = (out / "clean.pdf").read_bytes()
    assert r["ok"]
    for needle in (b"JavaScript", b"/JS", b"OpenAction", b"app.alert", b"/Annots", b"EmbeddedFile", b"hidden attachment"):
        assert needle not in raw


def test_a_scan_is_ready_without_ocr_and_its_logo_is_clipped(tmp_path):
    r, out = process(tmp_path, fx.scan_pdf("HELLO SCAN", logo=True), PDF)
    assert r["ok"] and r["scan_pages"] == 1 and r["logo_clipped_pages"] == 1
    assert (out / "text.txt").read_text().strip() == ""


def again(tmp_path, data, declared=PDF, **spec):
    process(tmp_path, data, declared)
    return process(tmp_path, (tmp_path / "out" / "clean.pdf").read_bytes(), PDF, **spec)


def test_peek_reads_the_top_of_the_first_page(tmp_path):
    r, _ = again(tmp_path, fx.scan_pdf("HELLO SCAN"), mode="peek")
    assert "HELLO" in r["head"].upper()
    t2 = tmp_path / "b"; t2.mkdir()
    r, _ = again(t2, fx.text_pdf(("CSL 207 Operating Systems, End Semester Examination, November 2025, Maximum marks 60",)), mode="peek")
    assert "CSL 207" in r["head"]


def test_read_rates_readability_and_finds_the_pages_to_look_at(tmp_path):
    r, out = again(tmp_path, fx.scan_pdf("HELLO SCAN"), mode="read")
    assert r["pages_read"] == 1 and "HELLO" in (out / "text.txt").read_text().upper()
    assert r["readability"] < 50                         # sure of its two words, but two words are not a page
    t2 = tmp_path / "b"; t2.mkdir()
    r, _ = again(t2, fx.text_pdf(("a page with real text on it, long enough", "another page with real text on it")), mode="read")
    assert r["readability"] == 100 and r["pages_read"] == 0 and r["word_pages"] == []


def test_long_scans_are_sampled_not_read_completely():
    from content_workers.job.run import sample_pages
    assert sample_pages(list(range(10)), 17) == list(range(10))
    s = sample_pages(list(range(300)), 17)
    assert len(s) == len(set(s)) == 17 and s[:5] == [0, 1, 2, 3, 4] and s[-2:] == [298, 299] and s == sorted(s)


def test_photo_becomes_an_a4_pdf(tmp_path):
    r, out = process(tmp_path, fx.png_bytes(fx.text_image("PHYSICS NOTES"), "JPEG"), JPEG)
    assert r["ok"] and r["pages"] == 1 and r["cleaned"] == "clean.pdf" and r["scan_pages"] == 1


def test_office_documents_yield_text_and_page_counts(tmp_path):
    r, out = process(tmp_path, fx.docx("Maxwell equations"), DOCX)
    assert r["ok"] and r["cleaned"] is None and "Maxwell" in (out / "text.txt").read_text()
    t2 = tmp_path / "p"; t2.mkdir()
    r, out = process(t2, fx.pptx(), PPTX)
    assert r["pages"] == 2 and "Slide two" in (out / "text.txt").read_text()


@pytest.mark.parametrize("name,data,declared,code", [
    ("exe renamed pdf", b"MZ\x90\x00" + b"\0" * 500, PDF, "unsupported_type"),
    ("png declared as pdf", fx.png_bytes(fx.text_image("x")), PDF, "type_mismatch"),
    ("garbage pdf", b"%PDF-1.7\n" + b"\xde\xad\xbe\xef" * 200, PDF, "corrupt_file"),
    ("truncated png", fx.png_bytes(fx.text_image("x"))[:200], PNG, "corrupt_file"),
    ("encrypted pdf", fx.encrypted_pdf(), PDF, "encrypted_file"),
    ("macro docm in docx clothes", fx.docx(extra={"word/vbaProject.bin": "x"}), DOCX, "unsafe_content"),
    ("zip bomb docx", fx.docx(big=("word/media/big.bin", 150)), DOCX, "unsafe_content"),
    ("xml entity bomb", fx.xml_bomb_docx(), DOCX, "unsafe_content"),
    ("zip with path traversal", fx._zip({"../evil": "x", "[Content_Types].xml": "x", "word/document.xml": "x"}), DOCX, "unsafe_content"),
    ("random zip", fx._zip({"a.txt": "hi"}), DOCX, "unsupported_type"),
])
def test_hostile_and_broken_files_get_a_clean_verdict(tmp_path, name, data, declared, code):
    r, _ = process(tmp_path, data, declared)
    assert r["ok"] is False and r["error"] == code, name


def test_image_decompression_bomb_is_rejected(tmp_path):
    from PIL import Image
    big = Image.new("1", (20000, 20000))        # 400 megapixels, tiny on disk
    r, _ = process(tmp_path, fx.png_bytes(big), PNG)
    assert r["ok"] is False and r["error"] == "unsafe_content"


def test_too_many_pages(tmp_path):
    r, _ = process(tmp_path, fx.text_pdf(("a", "b", "c")), PDF, max_pages=2)
    assert r["error"] == "too_many_pages"


def box(im: Image.Image, colour) -> tuple[float, float, float, float]:
    """Where a colour is on an A4 page drawn at scale 1, from the top left."""
    mask = Image.eval(im.getchannel(0), lambda v: 0)
    mask.putdata([255 if all(abs(a - b) < 60 for a, b in zip(p, colour)) else 0 for p in im.get_flattened_data()])
    return mask.getbbox()


def placed(tmp_path, data: bytes) -> Image.Image:
    r, out = process(tmp_path, data, PDF)
    assert r["ok"], r
    return fx.Read(out / "clean.pdf").image()


@pytest.mark.parametrize("turn,corner", [(0, "low left"), (90, "top left"), (180, "top right"), (270, "low right")])
def test_turned_pages_stand_as_people_see_them(tmp_path, turn, corner):
    def draw(c):
        c.setFillColorRGB(1, 0, 0); c.rect(0, 0, 60, 60, stroke=0, fill=1)
        c.setFillColorRGB(0, 0, 0); c.drawString(200, 300, "some text")
    data = fx.changed(fx.pdf((400, 600, draw)), lambda d: d.pages[0].obj.__setattr__("Rotate", turn))
    x0, y0, x1, y1 = box(placed(tmp_path, data), (255, 0, 0))
    wide = turn in (90, 270)
    left, right = (0, 595) if wide else (26, 569)                    # 600 x 400 fills the width, 400 x 600 the height above the footer
    top, low = (208, 605) if wide else (0, 814)
    want = {"low left": (left, None, None, low), "top left": (left, top, None, None), "top right": (None, top, right, None), "low right": (None, None, right, low)}[corner]
    assert all(w is None or abs(w - g) <= 2 for w, g in zip(want, (x0, y0, x1, y1))), (turn, (x0, y0, x1, y1))


def test_only_the_visible_part_of_a_page_is_shown(tmp_path):
    def draw(c):
        c.setFillColorRGB(1, 0, 0); c.rect(0, 0, 100, 800, stroke=0, fill=1)          # outside of the crop box
        c.setFillColorRGB(0, 0, 1); c.rect(100, 100, 300, 400, stroke=0, fill=1)
        c.setFillColorRGB(1, 1, 1); c.drawString(150, 300, "visible")
    def crop(d):
        d.pages[0].obj.CropBox = [100, 100, 400, 500]
        d.pages[0].obj.TrimBox = [200, 200, 300, 300]
    im = placed(tmp_path, fx.changed(fx.pdf((600, 800, draw)), crop))
    assert box(im, (255, 0, 0)) is None
    x0, y0, x1, y1 = box(im, (0, 0, 255))
    assert x0 <= 1 and x1 >= 594 and abs((y1 - y0) - 595 * 400 / 300) <= 2


def test_a_logo_is_cut_off_and_nothing_else(tmp_path):
    r, out = process(tmp_path, fx.scan_pdf("HELLO SCAN", logo=True), PDF)
    im = fx.Read(out / "clean.pdf").image()
    assert box(im, (255, 0, 0)) is None and box(im, (0, 0, 0)) is not None
    t2 = tmp_path / "b"; t2.mkdir()
    r, out = process(t2, fx.scan_pdf("HELLO SCAN"), PDF)
    assert r["logo_clipped_pages"] == 0


def test_footer_long_lines_get_smaller_and_other_scripts_are_printed(tmp_path):
    long = "A quote that is far too long for one line of the page " * 3
    _, out = stamp(tmp_path, quote=long[:190], author="Night Owl", uploader="X")
    d = fx.Read(out / "final.pdf")
    assert "A quote that is" in d.text(area=fx.FOOTER) and "-Night Owl" in d.text(area=fx.FOOTER)
    x0, _, x1, _ = Image.eval(d.image(scale=2).convert("L").crop((0, 1630, 1190, 1684)), lambda v: 255 - v).getbbox()
    assert x0 >= 28 and x1 <= 1162                                   # within the margins
    t2 = tmp_path / "b"; t2.mkdir()
    _, out = stamp(t2, quote="\u0915\u094d\u0937\u092e\u093e \u2192 \u03c0", author="\u0906\u0936\u093e", uploader="X")
    assert "-" in fx.Read(out / "final.pdf").text(area=fx.FOOTER)
    ink = lambda d: Image.eval(d.image(scale=2).convert("L").crop((600, 1630, 1190, 1684)), lambda v: 255 - v).getbbox()
    x0, _, x1, _ = ink(fx.Read(out / "final.pdf"))
    assert 30 <= x1 - x0 <= 200


def test_devanagari_letters_are_joined():
    from content_workers.job.footer import _Shaped, runs
    (font, text), = runs("\u0915\u094d\u0937", "LiberationSans-Bold")
    assert font == "NotoSansDevanagari" and len(_Shaped(font, text).glyphs) == 1          # three characters, one letter


def test_a_photo_keeps_its_quality_and_a_transparent_picture_gets_white_paper(tmp_path):
    im = Image.new("RGBA", (300, 200), (0, 0, 0, 0)); im.paste((255, 0, 0, 255), (0, 0, 150, 200))
    r, out = process(tmp_path, fx.png_bytes(im), PNG)
    got = fx.Read(out / "clean.pdf").image()
    assert r["ok"] and got.getpixel((100, 400)) == (255, 0, 0) and got.getpixel((500, 400)) == (255, 255, 255)


def test_a_tiny_page_has_no_logo(tmp_path):
    def draw(c):
        c.setFillColorRGB(1, 1, 1); c.rect(0, 0, 40, 40, stroke=0, fill=1); c.drawImage(ImageReader(Image.new("RGB", (9, 9), "red")), 10, 10, 20, 20)
    r, out = process(tmp_path, fx.pdf((40, 40, draw)), PDF)
    x0, y0, x1, y1 = box(fx.Read(out / "clean.pdf").image(), (255, 0, 0))
    assert r["logo_clipped_pages"] == 0 and abs((x0 + x1) / 2 - 297) <= 3 and abs((y0 + y1) / 2 - 407) <= 3


def test_notes_and_drawings_of_a_pdf_app_stay_visible(tmp_path):
    def add(d):
        def note(colour, rect, **more):
            look = pikepdf.Stream(d, f"{colour} rg 0 0 60 40 re f".encode(), Type=pikepdf.Name.XObject, Subtype=pikepdf.Name.Form, BBox=[0, 0, 60, 40])
            return d.make_indirect(pikepdf.Dictionary(Type=pikepdf.Name.Annot, Rect=rect, AP=pikepdf.Dictionary(N=look), T="ST22CSE001", Contents="written by me", **more))
        d.pages[0].obj.Annots = pikepdf.Array([
            note("1 0 0", [100, 300, 160, 340], Subtype=pikepdf.Name.Ink, F=4),
            note("0 0 1", [300, 300, 360, 340], Subtype=pikepdf.Name.Ink, F=2)])          # hidden
    data = fx.changed(fx.blank_pdf(1), add)
    r, out = process(tmp_path, data, PDF)
    assert r["ok"], r                                                # a page with only a drawing is not empty
    im = fx.Read(out / "clean.pdf").image()
    x0, y0, x1, y1 = box(im, (255, 0, 0))
    assert abs((x1 - x0) - 58) <= 2 and abs((y1 - y0) - 39) <= 2 and box(im, (0, 0, 255)) is None
    raw = (out / "clean.pdf").read_bytes()
    assert b"/Annots" not in raw and b"ST22CSE001" not in raw


def test_damaged_boxes_and_shared_pages(tmp_path):
    def spoil(d):
        d.pages[0].obj.MediaBox = [0, 0, 0, 0]
        d.pages[1].obj.CropBox = [5000, 5000, 6000, 6000]
    r, out = process(tmp_path, fx.changed(fx.text_pdf(), spoil), PDF)
    d = fx.Read(out / "clean.pdf")
    assert r["ok"] and "Hello from page one" in d.text(0) and "thermodynamics" in d.text(1)
