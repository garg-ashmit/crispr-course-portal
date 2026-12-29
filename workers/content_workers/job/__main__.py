"""Sandboxed job: python -I -m content_workers.job <jobdir>

jobdir/input        the untrusted file          jobdir/spec.json   parameters
jobdir/out/         artifacts                   jobdir/result.json verdict + facts
Exit code 0 always means "I produced a verdict" (result.json has either ok facts or an error code). Anything else
(killed by a limit, crash) is treated by the coordinator as a hostile or broken file.
"""
import json
import os
import sys

from content_workers.hardening import Limits, harden


def main() -> int:
    jobdir = sys.argv[1]
    with open(os.path.join(jobdir, "spec.json")) as f:
        spec = json.load(f)
    lim = spec.get("limits", {})
    harden(Limits(**lim))                      # BEFORE any untrusted bytes are read or parsed

    from content_workers.job.run import run
    result = run(jobdir, spec)
    tmp = os.path.join(jobdir, "result.json.tmp")
    with open(tmp, "w") as f:
        json.dump(result, f)
    os.replace(tmp, os.path.join(jobdir, "result.json"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
