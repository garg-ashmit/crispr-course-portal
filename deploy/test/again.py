#!/usr/bin/env python3
"""After a restore or another version: the student signs in and the published paper of smoke.py opens."""
import sys; sys.argv = ["smoke.py"]
import pathlib
src = (pathlib.Path(__file__).parent / "smoke.py").read_text()
exec(src[:src.index('assert Person().get("/pyq")')])
paper = sql("SELECT id FROM uploads.uploads WHERE status = 'approved' ORDER BY decided_at LIMIT 1")
s = Person(STUDENT, name="Aarav", email="st22cse001@students.example.org", roles=["student"])
code, _, pdf = s.get(f"/items/{paper}/download")
assert code == 200 and pdf.startswith(b"%PDF"), code
ok(f"signed in, and the published paper opens ({len(pdf)} bytes)")
