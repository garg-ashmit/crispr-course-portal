"""Hints for the moderator about course material, from its text. Never a verdict: a person decides."""
from __future__ import annotations

import re

_ISBN = re.compile(r"\bISBN(?:-1[03])?\b[:\s]*[\d][\d\s\-–xX]{8,18}", re.I)
_RIGHTS = re.compile(r"all rights reserved|no part of this (?:book|publication|work) may be reproduced|library of congress|printed (?:and bound )?in (?:india|the united states|great britain|china)", re.I)
_PIRATE = re.compile(r"\b(?:libgen|library genesis|z-?lib(?:rary)?\b|pdf ?drive|it-ebooks|ebook777|allitebooks|vk\.com|downloadly|wowebook|free-?ebooks?)", re.I)
_PUBLISHER = re.compile(r"mcgraw[\s-]*hill|pearson|prentice[\s-]*hall|john wiley|wiley\s*(?:&|and) sons|cambridge university press|oxford university press|springer|elsevier|cengage|o['’]reilly|s\. ?chand|phi learning|crc press|addison[\s-]*wesley", re.I)
_WORD = re.compile(r"[a-z]{5,}")
_COMMON = frozenset("""introduction basic basics concept concepts theory applications application methods method using based various different between types their other
 design analysis system systems problems problem study model models course module techniques technique advanced overview general principles properties simple example
 examples development process function functions structure structures definition number numbers general approach representation implementation operations operation
 engineering linear control processing management information computer computing technology first second order these which through""".split())


# Measured on 214 real files with text: below this share 3% are in the right course, and 29% of files put into a wrong one are found.
OFF_TOPIC = 0.06


# Measured: 103 of 132 books found; of 239 files in the notes folders 28 were flagged, 26 of them with 288 pages or more.
def book_signs(text: str, pages: int) -> list[str]:
    """Why this may be a commercial book. Books say so on their first pages; lecture notes only name publishers in their reading list."""
    front = text[:30_000]
    found = {"isbn": bool(_ISBN.search(front)), "rights": bool(_RIGHTS.search(front)), "site": bool(_PIRATE.search(text)),
             "publisher": bool(_PUBLISHER.search(front)), "long": pages >= 150}
    n = sum(found[k] for k in ("isbn", "rights", "publisher", "long")) + 2 * found["site"]
    return [k for k, v in found.items() if v] if n >= 2 and (found["isbn"] or found["rights"] or found["site"]) or (found["long"] and pages >= 300) else []


def topic_share(text: str, topics: str) -> float | None:
    """Share of the syllabus' special words that appear in the text; None when there is too little to compare."""
    want = {w[:7] for w in _WORD.findall(topics.lower()) if w not in _COMMON}
    words = _WORD.findall(text.lower())
    if len(want) < 15 or len(words) < 150:
        return None
    return len(want & {w[:7] for w in words}) / len(want)
