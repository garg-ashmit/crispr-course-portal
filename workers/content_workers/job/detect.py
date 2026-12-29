"""Content-based type check (never trusts the declared type or the file name) and zip-bomb checks for Office files."""
from __future__ import annotations

import zipfile

PDF = "application/pdf"
PNG = "image/png"
JPEG = "image/jpeg"
DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation"

MAX_ZIP_ENTRIES = 5000
MAX_ZIP_UNCOMPRESSED = 1024**3
MAX_ZIP_RATIO = 200


class Rejected(Exception):
    """The file is bad (permanent verdict). code becomes the upload.failed reason."""

    def __init__(self, code: str, detail: str = "") -> None:
        super().__init__(f"{code}: {detail}")
        self.code = code
        self.detail = detail


def check_zip(path: str) -> zipfile.ZipFile:
    try:
        zf = zipfile.ZipFile(path)
    except (zipfile.BadZipFile, OSError) as e:
        raise Rejected("corrupt_file", f"not a readable zip: {e}") from e
    infos = zf.infolist()
    if len(infos) > MAX_ZIP_ENTRIES:
        raise Rejected("unsafe_content", "too many entries in archive")
    total = 0
    for i in infos:
        n = i.filename
        if n.startswith("/") or ".." in n.split("/") or "\\" in n:
            raise Rejected("unsafe_content", "archive entry with an unsafe path")
        if i.flag_bits & 0x1:
            raise Rejected("encrypted_file", "encrypted archive entry")
        total += i.file_size
        if i.compress_size and i.file_size / i.compress_size > MAX_ZIP_RATIO and i.file_size > 10 * 1024 * 1024:
            raise Rejected("unsafe_content", "suspicious compression ratio")
    if total > MAX_ZIP_UNCOMPRESSED:
        raise Rejected("unsafe_content", "archive expands too large")
    return zf


def detect(path: str) -> str:
    with open(path, "rb") as f:
        head = f.read(1024)
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return PNG
    if head.startswith(b"\xff\xd8\xff"):
        return JPEG
    if b"%PDF-" in head[:1024]:
        return PDF
    if head.startswith(b"PK\x03\x04"):
        zf = check_zip(path)
        names = set(zf.namelist())
        if any(n.lower().endswith("vbaproject.bin") for n in names):
            raise Rejected("unsafe_content", "macros are not allowed")
        if "[Content_Types].xml" in names and "word/document.xml" in names:
            return DOCX
        if "[Content_Types].xml" in names and "ppt/presentation.xml" in names:
            return PPTX
        raise Rejected("unsupported_type", "zip archive that is not a Word or PowerPoint document")
    raise Rejected("unsupported_type", "unknown file type")
