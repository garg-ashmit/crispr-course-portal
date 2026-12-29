"""A stand-in 'job' that behaves like malicious parsing code. Run only through the sandbox: python -I -m tests.hostile.probe"""
import json, os, socket, sys, time

from content_workers.hardening import Limits, harden

jobdir = sys.argv[1]
spec = json.load(open(os.path.join(jobdir, "spec.json")))
harden(Limits(**spec["limits"]))
what = spec["probe"]
out = {}
if what == "network":
    try:
        socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        out["network"] = "ALLOWED"
    except OSError as e:
        out["network"] = f"blocked:{e.errno}"
    try:
        socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        out["unix"] = "ALLOWED"
    except OSError as e:
        out["unix"] = f"blocked:{e.errno}"
elif what == "loop":
    while True:
        pass
elif what == "sleep":
    time.sleep(60)
elif what == "memory":
    x = bytearray(spec["limits"]["memory_bytes"] * 2)
elif what == "bigfile":
    with open(os.path.join(jobdir, "big"), "wb") as f:
        f.write(b"x" * (spec["limits"]["file_bytes"] * 2))
elif what == "ptrace":
    import ctypes
    libc = ctypes.CDLL(None, use_errno=True)
    out["ptrace"] = libc.ptrace(0, 0, 0, 0), ctypes.get_errno()
elif what == "privs":
    out["no_new_privs"] = open("/proc/self/status").read().split("NoNewPrivs:")[1].split()[0]
json.dump(out, open(os.path.join(jobdir, "result.json"), "w"))
