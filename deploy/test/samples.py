"""LAPTOP ONLY: harmless sample files for trying the portal, all invented. Writes a tar to standard output; runs in the workers' image (try.sh)."""
import io
import sys
import tarfile
import zipfile

from PIL import Image, ImageDraw, ImageFilter, ImageFont
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen.canvas import Canvas

FONT = "/usr/share/fonts/truetype/liberation/LiberationSerif-Regular.ttf"
TOPICS = {
    "Operating Systems": ["Explain the difference between a process and a thread with an example.", "Four processes arrive at 0, 1, 2 and 3 ms. Draw the Gantt chart for round robin with a quantum of 4 ms.",
                          "State the four conditions for a deadlock. How does the banker's algorithm avoid it?", "Compare paging and segmentation.", "A disk head is at cylinder 53. Find the head movement for SSTF and SCAN."],
    "Software Engineering": ["Compare the waterfall model and the spiral model.", "Draw a use case diagram for a library system.", "What is coupling? Name its types from best to worst.", "Write test cases for a login form."],
    "Design and Analysis of Algorithms": ["Solve T(n) = 2T(n/2) + n with the master theorem.", "Find the shortest paths from A with Dijkstra's algorithm.", "Give a dynamic programming solution for the 0/1 knapsack problem.",
                                         "Prove that comparison sorting needs at least n log n steps."],
}


def lines(code, name, exam, when, page=1):
    head = ["Example Institute of Technology", f"{exam} Examination, {when}", f"Course: {name} ({code})", "Time: 2 hours          Maximum marks: 40", "SAMPLE PAPER, INVENTED FOR A TEST", ""]
    return (head if page == 1 else [f"{name} ({code}), page {page}", ""]) + [f"Q{i + 1 + (page - 1) * 5}. {q}   [8]" for i, q in enumerate(TOPICS[name])]


def typed(*pages) -> bytes:
    out = io.BytesIO()
    c = Canvas(out, pagesize=A4)
    for page in pages:
        y = 780
        for n, text in enumerate(page):
            size = 15 if n == 0 and text.startswith("Example") else 11.5
            c.setFont("Times-Roman", size)
            while text:
                cut = text if len(text) < 88 else text[:text.rfind(" ", 0, 88)]
                c.drawString(60, y, cut)
                text, y = text[len(cut):].strip(), y - 20
            y -= 8
        c.showPage()
    c.save()
    return out.getvalue()


def photo(page, angle=0.0, blur=0.0, paper=(250, 248, 240)) -> Image.Image:
    im = Image.new("RGB", (1240, 1754), paper)
    d, f, y = ImageDraw.Draw(im), ImageFont.truetype(FONT, 27), 130
    for text in page:
        while text:
            cut = text if len(text) < 80 else text[:text.rfind(" ", 0, 80)]
            d.text((110, y), cut, fill=(35, 35, 45), font=f)
            text, y = text[len(cut):].strip(), y + 44
        y += 18
    im = im.rotate(angle, fillcolor=(120, 110, 100), resample=Image.Resampling.BICUBIC)
    return im.filter(ImageFilter.GaussianBlur(blur)) if blur else im


def image(im, kind, **kw) -> bytes:
    out = io.BytesIO()
    im.save(out, kind, **kw)
    return out.getvalue()


def word(author="Asha Student") -> bytes:
    w = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
    ct, rel = "application/vnd.openxmlformats-officedocument.wordprocessingml", "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    p = lambda t: f"<w:p><w:r><w:t>{t}</w:t></w:r></w:p>"
    text = ["Operating Systems, module 2: processor scheduling", "A sample note, invented for a test.", "First come, first served is simple, but a long process makes all others wait.",
            "Round robin gives every process a small slice of time. A short quantum means many context switches.", "Priority scheduling can starve a process. Ageing cures it."]
    files = {
        "[Content_Types].xml": f'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="{ct}.document.main+xml"/><Override PartName="/word/comments.xml" ContentType="{ct}.comments+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>',
        "_rels/.rels": f'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="{rel}/officeDocument" Target="word/document.xml"/><Relationship Id="r2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>',
        "word/_rels/document.xml.rels": f'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="{rel}/comments" Target="comments.xml"/></Relationships>',
        "word/document.xml": f'<w:document {w}><w:body>{"".join(map(p, text))}<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>Next: memory.</w:t></w:r><w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r></w:p></w:body></w:document>',
        "word/comments.xml": f'<w:comments {w}><w:comment w:id="0" w:author="{author}" w:date="2026-01-01T10:00:00Z" w:initials="AS">{p("Add an example here.")}</w:comment></w:comments>',
        "docProps/core.xml": f'<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Scheduling</dc:title><dc:creator>{author}</dc:creator><cp:lastModifiedBy>{author}</cp:lastModifiedBy></cp:coreProperties>',
    }
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for name, body in files.items():
            z.writestr(name, body)
    return out.getvalue()


OS, SE, DAA = ("CSL207", "Operating Systems"), ("CSL206", "Software Engineering"), ("CSL205", "Design and Analysis of Algorithms")
FILES = {
    "1-typed-paper.pdf": typed(lines(*OS, "End Semester", "April 2025"), lines(*OS, "End Semester", "April 2025", 2)),
    "2-scanned-paper.pdf": image(photo(lines(*SE, "End Semester", "April 2024"), 0.7, 0.6), "PDF", resolution=150),
    "3-photo-of-a-paper.jpg": image(photo(lines(*DAA, "Mid Semester", "February 2026"), -1.2, 0.8), "JPEG", quality=85),
    "4-two-papers-in-one-file.pdf": typed(lines(*SE, "Mid Semester", "February 2026"), lines(*DAA, "End Semester", "April 2024"), lines(*DAA, "End Semester", "April 2024", 2)),
    "5-notes.docx": word(),
    "6-notes.pdf": typed(["Operating Systems, module 3: memory management", "Sample notes, invented for a test.", "Paging divides memory into frames of the same size.", "The page table maps every page of a process to a frame.",
                          "A page fault happens when the page is not in memory.", "FIFO, LRU and optimal are strategies for page replacement.", "Thrashing: the system swaps more than it computes."]),
    "7-too-blurry.pdf": image(photo(lines(*OS, "Mid Semester", "February 2026"), 2.0, 5.0, (190, 180, 165)), "PDF", resolution=150),
    "8-empty-pages.pdf": typed([], []),
    "9-not-really-a-pdf.pdf": b"This is only a text file with the wrong name.\n",
    "seed/daa-end-2023.pdf": typed(lines(*DAA, "End Semester", "April 2023")),
    "seed/se-end-2023.pdf": typed(lines(*SE, "End Semester", "April 2023")),
    "seed/os-notes.pdf": typed(["Operating Systems, module 1: introduction", "Sample notes, invented for a test.", "An operating system manages processes, memory, files and devices.", "A system call is the door from a program to the kernel."]),
}
with tarfile.open(fileobj=sys.stdout.buffer, mode="w|") as tar:
    for name, data in FILES.items():
        t = tarfile.TarInfo(name)
        t.size, t.mode = len(data), 0o644
        tar.addfile(t, io.BytesIO(data))
