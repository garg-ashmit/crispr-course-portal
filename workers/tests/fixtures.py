"""Builds test files in code (no binary fixtures in git)."""
from __future__ import annotations

import io
import zipfile

import pikepdf
import pypdfium2 as pdfium
from PIL import Image, ImageDraw, ImageFont
from reportlab.lib.pdfencrypt import StandardEncryption
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen.canvas import Canvas


class Read:
    """What a reader of a finished PDF sees. Areas: (left, bottom, right, top)."""

    def __init__(self, file) -> None:
        self.doc = pdfium.PdfDocument(file)
        self.pages = [self.doc[i] for i in range(len(self.doc))]
        self.metadata = self.doc.get_metadata_dict()

    def size(self, i=0):
        return self.pages[i].get_size()

    def text(self, i=0, area=(None, None, None, None)) -> str:
        return self.pages[i].get_textpage().get_text_bounded(*area)

    def image(self, i=0, scale=1.0) -> Image.Image:
        return self.pages[i].render(scale=scale).to_pil().convert("RGB")


FOOTER = (0, 0, 595, 28)


def text_image(text: str, size=(900, 300)) -> Image.Image:
    im = Image.new("RGB", size, "white")
    ImageDraw.Draw(im).text((30, 90), text, fill="black", font=ImageFont.load_default(size=80))
    return im


def png_bytes(im: Image.Image, fmt="PNG") -> bytes:
    b = io.BytesIO()
    im.save(b, fmt)
    return b.getvalue()


def pdf(*pages, encrypt=None) -> bytes:
    """Every page: (width, height, function that draws on the canvas)."""
    b = io.BytesIO()
    c = Canvas(b, encrypt=encrypt)
    for w, h, draw in pages:
        c.setPageSize((w, h))
        draw(c)
        c.showPage()
    c.save()
    return b.getvalue()


def text_pdf(pages=("Hello from page one", "Second page about thermodynamics")) -> bytes:
    def write(t):
        def draw(c):
            c.setFont("Helvetica", 18)
            for i, line in enumerate(t.split("\n")):
                c.drawString(72, 692 - 22 * i, line)
        return draw
    return pdf(*((612, 792, write(t)) for t in pages))


def blank_pdf(pages=2) -> bytes:
    return pdf(*[(595, 842, lambda c: None)] * pages)


def changed(data: bytes, change) -> bytes:
    """The same file after `change(pdf)`."""
    b = io.BytesIO()
    with pikepdf.open(io.BytesIO(data)) as d:
        change(d)
        d.save(b)
    return b.getvalue()


def js_pdf() -> bytes:
    def add(d):
        js = pikepdf.Dictionary(S=pikepdf.Name.JavaScript, JS="app.alert(1)")
        d.Root.OpenAction = js
        d.pages[0].obj.AA = pikepdf.Dictionary(O=js)
        d.pages[0].obj.Annots = pikepdf.Array([pikepdf.Dictionary(Type=pikepdf.Name.Annot, Subtype=pikepdf.Name.Link, Rect=[0, 0, 9, 9], A=js)])
        d.attachments["evil.txt"] = b"hidden attachment"
    return changed(text_pdf(("innocent looking",)), add)


def scan_pdf(text="HELLO SCAN", logo=False) -> bytes:
    def draw(c):
        c.drawImage(ImageReader(text_image(text)), 20, 562, 555, 180)
        if logo:
            c.drawImage(ImageReader(Image.new("RGB", (90, 26), "red")), 250, 4, 90, 26)
    return pdf((595, 842, draw))


def encrypted_pdf() -> bytes:
    return pdf((595, 842, lambda c: c.drawString(72, 700, "secret")), encrypt=StandardEncryption("u", ownerPassword="o", strength=128))


def _zip(files: dict[str, bytes | str], big: tuple[str, int] | None = None) -> bytes:
    b = io.BytesIO()
    with zipfile.ZipFile(b, "w", zipfile.ZIP_DEFLATED) as z:
        for n, c in files.items():
            z.writestr(n, c)
        if big:
            with z.open(big[0], "w", force_zip64=True) as f:
                chunk = b"\0" * (1024 * 1024)
                for _ in range(big[1]):
                    f.write(chunk)
    return b.getvalue()


W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
A = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'


def docx(text="Hello docx world", extra: dict | None = None, big=None) -> bytes:
    return _zip({"[Content_Types].xml": "<Types/>",
                 "word/document.xml": f"<w:document {W}><w:body><w:p><w:r><w:t>{text}</w:t></w:r></w:p></w:body></w:document>",
                 **(extra or {})}, big)


def pptx(slides=("Slide one", "Slide two")) -> bytes:
    files = {"[Content_Types].xml": "<Types/>", "ppt/presentation.xml": "<p/>"}
    for i, t in enumerate(slides, 1):
        files[f"ppt/slides/slide{i}.xml"] = f"<p {A}><a:p><a:r><a:t>{t}</a:t></a:r></a:p></p>"
    return _zip(files)


def xml_bomb_docx() -> bytes:
    bomb = '<?xml version="1.0"?><!DOCTYPE l [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;">' \
           '<!ENTITY c "&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;">]>' + f'<w:document {W}><w:t>&c;</w:t></w:document>'
    return _zip({"[Content_Types].xml": "<Types/>", "word/document.xml": bomb})


def props(author="Asha Rao") -> dict[str, str]:
    """docProps as Word writes them."""
    return {
        "docProps/core.xml": f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="c" xmlns:dc="d" xmlns:dcterms="t" xmlns:xsi="x"><dc:title>Light</dc:title>'
                             f'<dc:creator>{author}</dc:creator><cp:lastModifiedBy>{author}</cp:lastModifiedBy><dcterms:created xsi:type="dcterms:W3CDTF">2026-01-01T00:00:00Z</dcterms:created></cp:coreProperties>',
        "docProps/app.xml": f"<Properties><TitlesOfParts><vt:vector><vt:lpstr>Heading</vt:lpstr></vt:vector></TitlesOfParts><Manager>{author}</Manager><Company>{author}</Company></Properties>",
        "docProps/custom.xml": f'<Properties><property name="Student"><vt:lpwstr>{author}</vt:lpwstr></property></Properties>',
    }


def comments(author="Asha Rao") -> dict[str, str]:
    """A comment, a tracked change and the list of people as Word writes them."""
    return {
        "word/comments.xml": f'<w:comments {W}><w:comment w:id="0" w:author="{author}" w:date="2026-01-01T00:00:00Z" w:initials="AshaR"><w:p><w:r><w:t>the text w:author="me" stays</w:t></w:r></w:p></w:comment></w:comments>',
        "word/header1.xml": f"<w:hdr {W}><w:p><w:ins w:id='1' w:author='{author}'><w:r><w:t>new</w:t></w:r></w:ins></w:p></w:hdr>",
        "word/people.xml": f'<w15:people xmlns:w15="p"><w15:person w15:author="{author}"><w15:presenceInfo w15:providerId="AD" w15:userId="S::Asha"/></w15:person></w15:people>',
    }


def slide_authors(author="Asha Rao") -> dict[str, str]:
    """The two lists of people who commented, of old and new PowerPoint."""
    return {
        "ppt/commentAuthors.xml": f'<p:cmAuthorLst xmlns:p="p"><p:cmAuthor id="1" name="{author}" initials="AshaR" lastIdx="1" clrIdx="0"/></p:cmAuthorLst>',
        "ppt/authors.xml": f'<p188:authorLst xmlns:p188="q"><p188:author id="{{1}}" name="{author}" initials="AshaR" userId="S::Asha" providerId="AD"/></p188:authorLst>',
    }
