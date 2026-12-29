"""Blocked words inside documents. The list is the same as in public/assets/language.js (a test compares them)."""
from __future__ import annotations

import re
from pathlib import Path

WORDS = frozenset((Path(__file__).parent / "blocked_words.txt").read_text(encoding="utf-8").split())
# Words with an ordinary meaning in papers, books and names. They stay blocked in the footer, where they have no business.
ACADEMIC = frozenset("anal ass bkl mkc fuk cock cum dick dyke lund orgasm penis prick rape rapist retard tits vagina chod gand loda tatte".split())
_TOKEN = re.compile(r"[^\W\d_]+(?:[\u0900-\u097F]+)*", re.UNICODE)


def blocked_words(text: str) -> list[str]:
    return [w for w in (m.group(0).lower() for m in _TOKEN.finditer(text)) if w in WORDS and w not in ACADEMIC]
