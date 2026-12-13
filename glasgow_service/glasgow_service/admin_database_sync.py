"""Daily local IobeamAdmin refresh, isolated from the Glasgow service loop."""

from __future__ import annotations

import logging
import os
import subprocess
import sys
import threading
from datetime import datetime, time, timedelta
from pathlib import Path


logger = logging.getLogger("glasgow_service.admin_database_sync")
_DEVELOPMENT_ROOT = Path(__file__).resolve().parents[2]
_SYNC_SCRIPT = _DEVELOPMENT_ROOT / "Scripts" / "sync-iobeam-admin-database.py"


def _seconds_until_next_run(now: datetime | None = None) -> float:
    current = now or datetime.now().astimezone()
    try:
        run_hour = int(os.environ.get("IOBEAM_ADMIN_DB_SYNC_HOUR", "2"))
    except ValueError:
        run_hour = 2
    if not 0 <= run_hour <= 23:
        run_hour = 2
    next_run = datetime.combine(current.date(), time(hour=run_hour), tzinfo=current.tzinfo)
    if next_run <= current:
        next_run += timedelta(days=1)
    return max(1.0, (next_run - current).total_seconds())


def start_daily_admin_database_sync() -> tuple[threading.Event, threading.Thread]:
    """Start a daemon worker; its failures never propagate to the main service."""
    stop_event = threading.Event()

    def worker() -> None:
        while not stop_event.wait(_seconds_until_next_run()):
            try:
                result = subprocess.run(
                    [sys.executable, str(_SYNC_SCRIPT)],
                    cwd=_DEVELOPMENT_ROOT,
                    check=False,
                    timeout=45 * 60,
                    capture_output=True,
                    text=True,
                )
                if result.returncode == 0:
                    logger.info("Daily admin database sync completed: %s", result.stdout.strip() or "success")
                else:
                    detail = result.stderr.strip() or result.stdout.strip() or f"exit code {result.returncode}"
                    logger.error("Daily admin database sync failed; Glasgow service continues: %s", detail)
            except Exception:
                logger.exception("Daily admin database sync worker failed; Glasgow service continues")

    thread = threading.Thread(target=worker, name="admin-database-daily-sync", daemon=True)
    thread.start()
    return stop_event, thread


def stop_daily_admin_database_sync(worker: tuple[threading.Event, threading.Thread]) -> None:
    stop_event, thread = worker
    stop_event.set()
    thread.join(timeout=2)
