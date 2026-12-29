import time
from pathlib import Path

import pytest

from content_workers.sandbox import SandboxConfig, SandboxFailure, run_job

MiB = 1024 * 1024


def probe(tmp_path: Path, what: str, **cfg) -> dict:
    (tmp_path / "input").write_bytes(b"x")
    base = dict(target=(str(Path(__file__).parent / "hostile" / "probe.py"),), timeout_seconds=20, cpu_seconds=3,
                memory_bytes=512 * MiB, file_bytes=5 * MiB)
    return run_job(tmp_path, {"probe": what}, SandboxConfig(**{**base, **cfg}))


def test_network_is_blocked_inside_the_sandbox(tmp_path):
    r = probe(tmp_path, "network")
    assert r["network"].startswith("blocked:")     # EPERM: cannot even create a socket
    assert r["unix"].startswith("blocked:")


def test_ptrace_is_blocked(tmp_path):
    r = probe(tmp_path, "ptrace")
    assert r["ptrace"] == [-1, 1]                  # EPERM


def test_no_new_privs_is_set(tmp_path):
    assert probe(tmp_path, "privs")["no_new_privs"] == "1"


def test_cpu_loop_is_killed_by_the_cpu_limit(tmp_path):
    t = time.time()
    with pytest.raises(SandboxFailure) as e:
        probe(tmp_path, "loop")
    assert e.value.code == "processing_killed"
    assert time.time() - t < 15


def test_hang_is_killed_by_the_wall_clock_timeout(tmp_path):
    with pytest.raises(SandboxFailure) as e:
        probe(tmp_path, "sleep", timeout_seconds=2)
    assert e.value.code == "processing_timeout"


def test_memory_hog_is_stopped(tmp_path):
    with pytest.raises(SandboxFailure) as e:
        probe(tmp_path, "memory")
    assert e.value.code in ("processing_failed", "processing_killed")


def test_oversized_write_is_stopped(tmp_path):
    with pytest.raises(SandboxFailure):
        probe(tmp_path, "bigfile")
    assert (tmp_path / "big").stat().st_size <= 5 * MiB
