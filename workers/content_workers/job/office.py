"""Text from .docx / .pptx without any Office software, and taking the names of people out of them. XML is parsed with defusedxml, entries are size-capped."""
from __future__ import annotations

import re
import shutil
import zipfile
from io import BytesIO

from defusedxml import ElementTree as ET
from defusedxml.common import DefusedXmlException

from .detect import Rejected

MAX_ENTRY = 64 * 1024 * 1024
_W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
_A = "{http://schemas.openxmlformats.org/drawingml/2006/main}"


def _read(zf: zipfile.ZipFile, name: str) -> bytes:
    with zf.open(name) as f:
        data = f.read(MAX_ENTRY + 1)
    if len(data) > MAX_ENTRY:
        raise Rejected("unsafe_content", f"{name} is too large")
    return data


def _texts(xml: bytes, text_tag: str, para_tag: str, limit: int) -> str:
    out: list[str] = []
    size = 0
    try:
        for _, el in ET.iterparse(BytesIO(xml)):
            if el.tag == text_tag and el.text:
                out.append(el.text)
                size += len(el.text)
            elif el.tag == para_tag:
                out.append("\n")
            el.clear()
            if size > limit:
                break
    except (ET.ParseError, DefusedXmlException) as e:
        raise Rejected("unsafe_content", f"unreadable or hostile XML: {e}") from e
    return "".join(out)


# File > Info in Word and PowerPoint: author, last changed by, manager, company, and fields somebody made up (custom.xml)
_NAMES = re.compile(r"(<((?:[\w.-]+:)?(?:creator|lastModifiedBy|Manager|Company|lpwstr|lpstr))(?:\s[^<>]*)?>)[^<]*(</\2\s*>)")


def _nameless(name: str, data: bytes) -> bytes:
    enc = "utf-16" if data[:2] in (b"\xff\xfe", b"\xfe\xff") else "utf-8"
    text = data.decode(enc)
    if name.lower().endswith("/app.xml"):                        # its lists (TitlesOfParts) are headings and font names, and must keep their length
        text = re.sub(r"(<((?:[\w.-]+:)?(?:Manager|Company))(?:\s[^<>]*)?>)[^<]*(</\2\s*>)", r"\1\3", text)
    else:
        text = _NAMES.sub(r"\1\3", text)
    return text.encode(enc)


# Comments and tracked changes. Word: w:author and w:initials at every comment and change, and the list in people.xml. PowerPoint: the list of authors.
_BY = re.compile(r"""(\s[\w.-]+:(author|initials)\s*=\s*)("[^"]*"|'[^']*')""")
_PERSON = re.compile(r"<((?:[\w.-]+:)?person)\b[^<>]*?(?:/>|>.*?</\1\s*>)", re.S)
_AUTHOR = re.compile(r"<(?:[\w.-]+:)?(?:cmAuthor|author)\s[^<>]*>")
_AUTHOR_NAME = re.compile(r"""(\s(name|initials|userId)\s*=\s*)("[^"]*"|'[^']*')""")


def _anonymous(name: str, data: bytes) -> bytes:
    if b"\x00" not in data and not re.search(rb"author|person", data, re.I):
        return data
    enc = "utf-16" if data[:2] in (b"\xff\xfe", b"\xfe\xff") else "utf-8"
    text = data.decode(enc)
    if name.lower().startswith("ppt/"):
        new = _AUTHOR.sub(lambda t: _AUTHOR_NAME.sub(lambda m: m[1] + ('"A"' if m[2] == "initials" else '"Author"'), t[0]), text)
    elif name.lower() == "word/people.xml":
        new = _PERSON.sub("", text)
    else:                                                        # only inside a tag: the same words in the text of the document stay
        new = _BY.sub(lambda m: m[1] + ('"Author"' if m[2] == "author" else '"A"') if text.rfind("<", 0, m.start()) > text.rfind(">", 0, m.start()) else m[0], text)
    return data if new == text else new.encode(enc)


def without_names(src: zipfile.ZipFile, out_path: str) -> None:
    """The same document, text and pictures untouched, with nobody's name in its properties, comments and tracked changes."""
    with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as out:
        for info in src.infolist():
            new = zipfile.ZipInfo(info.filename, info.date_time)
            new.compress_type = info.compress_type if info.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED) else zipfile.ZIP_DEFLATED
            if re.fullmatch(r"docProps/[^/]+\.xml", info.filename, re.I):
                out.writestr(new, _nameless(info.filename, _read(src, info.filename)))
            elif re.fullmatch(r"word/[^/]+\.xml|ppt/(commentAuthors|authors)\.xml", info.filename, re.I):
                out.writestr(new, _anonymous(info.filename, _read(src, info.filename)))
            else:
                with src.open(info) as a, out.open(new, "w", force_zip64=info.file_size > 1 << 30) as b:
                    shutil.copyfileobj(a, b, 1 << 20)


def docx_text(zf: zipfile.ZipFile, limit: int) -> tuple[str, int | None]:
    return _texts(_read(zf, "word/document.xml"), _W + "t", _W + "p", limit), None


def pptx_text(zf: zipfile.ZipFile, limit: int) -> tuple[str, int]:
    slides = sorted((n for n in zf.namelist() if re.fullmatch(r"ppt/slides/slide\d+\.xml", n)),
                    key=lambda n: int(re.findall(r"\d+", n)[0]))
    parts, size = [], 0
    for n in slides:
        t = _texts(_read(zf, n), _A + "t", _A + "p", limit)
        parts.append(t)
        size += len(t)
        if size > limit:
            break
    return "\n".join(parts), len(slides)
