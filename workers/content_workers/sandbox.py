"""Runs one untrusted file through the sandboxed job process (see hardening.py and job/__main__.py)."""
from __future__ import annotations

import json
import os
import signal
import subprocess
import time
import sys
from dataclasses import dataclass, field
from pathlib import Path


class SandboxFailure(Exception):
    """The child was killed by a limit, timed out, or crashed: treat the file as hostile or broken (permanent)."""

    def __init__(self, code: str, detail: str = "") -> None:
        super().__init__(f"{code}: {detail}")
        self.code = code
        self.detail = detail


@dataclass
class SandboxConfig:
    timeout_seconds: int = 900
    cpu_seconds: int = 600
    memory_bytes: int = 4 * 1024**3
    file_bytes: int = 1024**3
    processes_headroom: int = 256     # RLIMIT_NPROC = tasks this user already runs + headroom (it counts per user, so other programs starting up count too)
    target: tuple[str, ...] = ("-m", "content_workers.job")   # overridable in tests with a hostile script
    extra_env: dict[str, str] = field(default_factory=dict)


def _env(jobdir: Path, extra: dict[str, str]) -> dict[str, str]:
    tmp = jobdir / "tmp"
    tmp.mkdir(exist_ok=True)
    env = {
        "PATH": "/usr/local/bin:/usr/bin:/bin",
        "HOME": str(jobdir), "TMPDIR": str(tmp), "LANG": "C.UTF-8",
        "OMP_THREAD_LIMIT": "1", "PYTHONDONTWRITEBYTECODE": "1",
    }
    for k in ("TESSDATA_PREFIX",):
        if k in os.environ:
            env[k] = os.environ[k]
    env.update(extra)
    return env


def _uid_task_count() -> int:
    """RLIMIT_NPROC counts every thread (task) owned by the user, not just processes."""
    uid = os.getuid()
    n = 0
    with os.scandir("/proc") as it:
        for e in it:
            if e.name.isdigit():
                try:
                    if e.stat().st_uid == uid:
                        n += len(os.listdir(f"/proc/{e.name}/task"))
                except OSError:
                    pass
    return n


def _progress(jobdir: Path) -> tuple[int, int]:
    """What the child says about itself: two numbers, nothing else of it is believed."""
    try:
        with open(jobdir / "progress", "rb") as f:
            done, total = f.read(40).split(b"/")
        return min(int(done), 100_000), min(int(total), 100_000)
    except (OSError, ValueError):
        return 0, 0


def run_job(jobdir: Path, spec: dict, cfg: SandboxConfig, tick=None) -> dict:
    """`tick(done, total)` is called every second while the job runs. What it raises ends the job."""
    """jobdir must already contain `input`. Returns the child's result.json (ok facts or an error verdict)."""
    spec = {**spec, "limits": {
        "cpu_seconds": cfg.cpu_seconds, "memory_bytes": cfg.memory_bytes, "file_bytes": cfg.file_bytes,
        "processes": _uid_task_count() + cfg.processes_headroom,
    }}
    (jobdir / "spec.json").write_text(json.dumps(spec))
    err_path = jobdir / "stderr.txt"
    with open(err_path, "wb") as err:
        proc = subprocess.Popen(
            [sys.executable, "-I", *cfg.target, str(jobdir)],
            cwd=jobdir, env=_env(jobdir, cfg.extra_env), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=err,
            start_new_session=True,                     # own process group so the whole tree can be killed
        )
        try:
            if tick is None:
                rc = proc.wait(timeout=cfg.timeout_seconds)
            else:
                end = time.monotonic() + cfg.timeout_seconds
                while True:
                    try:
                        rc = proc.wait(timeout=1)
                        break
                    except subprocess.TimeoutExpired:
                        if time.monotonic() > end:
                            raise
                    tick(*_progress(jobdir))
        except subprocess.TimeoutExpired:
            _kill_group(proc)
            raise SandboxFailure("processing_timeout", f"no verdict within {cfg.timeout_seconds}s") from None
        finally:
            _kill_group(proc)                           # leftover grandchildren (tesseract, ...) never outlive the job
    tail = err_path.read_bytes()[-2000:].decode("utf-8", "replace")
    if rc != 0:
        reason = "processing_killed" if rc < 0 else "processing_failed"
        raise SandboxFailure(reason, f"exit {rc}: {tail}")
    try:
        return json.loads((jobdir / "result.json").read_text())
    except (OSError, ValueError) as e:
        raise SandboxFailure("processing_failed", f"no readable result: {e}") from e


def _kill_group(proc: subprocess.Popen) -> None:
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        pass
