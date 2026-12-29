"""Two lanes. Fast: work an uploader waits for. Slow: everything else, at the lowest priority, and only while the machine has room to spare."""
from __future__ import annotations

import logging
import os
import shutil
import threading
from typing import Callable

from prometheus_client import Gauge

from .config import Config

logger = logging.getLogger("content-workers")
PAUSED = Gauge("worker_slow_lane_paused", "1 while the slow lane waits for the server to have room")


def no_room(cfg: Config) -> str | None:
    """Why the slow lane should wait. /proc shows the whole machine, also from inside a container."""
    with open("/proc/meminfo") as f:
        free = next(int(line.split()[1]) * 1024 for line in f if line.startswith("MemAvailable:"))
    if free < cfg.min_free_memory:
        return f"only {free // 1024**2} MB of memory free"
    disk = shutil.disk_usage(cfg.tmp_dir)
    if disk.used * 100 // (disk.used + disk.free) > cfg.max_disk_percent:
        return "the disk is nearly full"
    if os.getloadavg()[1] > cfg.max_load_percent / 100 * (os.cpu_count() or 1):
        return "the processors are busy"
    return None


def lane(name: str, stop: threading.Event, jobs: list[Callable[[], bool]], room: Callable[[], str | None] = lambda: None) -> threading.Thread:
    """Repeats the jobs in order of importance; a job returns False when it has nothing to do."""
    def loop() -> None:
        said = None
        while not stop.is_set():
            why = room()
            if name == "slow":
                PAUSED.set(1 if why else 0)
            if why:
                if why != said:
                    logger.warning("%s lane pauses: %s", name, why)
                said = why
                stop.wait(30)
                continue
            said = None
            try:
                if any(job() for job in jobs):                  # any() stops at the first job that did something, then starts over
                    continue
            except Exception:
                logger.exception("%s lane: a job failed, will retry", name)
                stop.wait(15)
            stop.wait(0.5)
    t = threading.Thread(target=loop, name=f"lane-{name}")
    t.start()
    return t
