"""When Hermes last started for this profile, read from the lock file that its gateway writes."""

from __future__ import annotations

import json
import os
import stat
from collections.abc import Callable
from pathlib import Path

LOCK_FILENAME = "gateway.lock"
_MAX_BYTES = 65536
# A link is refused, and a pipe with that name never blocks the reader. Windows has neither flag.
_FLAGS = (
    os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0)
)


def _read_lock(home: Path) -> tuple[int, object] | None:
    """When a gateway took the profile at `home`, and the number of its process. None when no file says so.

    The gateway writes the file once, when it starts, so every process reads the same time. A record with a
    `purpose` is a maintenance reservation: it is taken while no gateway runs, and it starts no Member.
    Hermes holds the file with `flock`, which a reader that opens and closes it does not release.
    """
    try:
        fd = os.open(home / LOCK_FILENAME, _FLAGS)
        try:
            info = os.fstat(fd)
            raw = os.read(fd, _MAX_BYTES) if stat.S_ISREG(info.st_mode) else b""
        finally:
            os.close(fd)
        record = json.loads(raw)
    except (OSError, ValueError, RecursionError):
        return None
    if not isinstance(record, dict) or record.get("purpose"):
        return None
    return int(info.st_mtime), record.get("pid")


def read_host_start(home: Path) -> int | None:
    """The second in which a gateway took the profile at `home`."""
    found = _read_lock(home)
    return None if found is None else found[0]


def read_host_pid(db_path: Path) -> int | None:
    """The process of the last gateway of the profile that holds this database."""
    data_dir = db_path.parent.parent
    found = _read_lock(data_dir.parent) if data_dir.name == "plugin-data" else None
    return found[1] if found is not None and isinstance(found[1], int) else None


def host_start_reader(db_path: Path) -> Callable[[], int | None] | None:
    """The reader for the profile that holds this database; None for a database outside a Hermes home."""
    data_dir = db_path.parent.parent
    if data_dir.name != "plugin-data":
        return None
    return lambda: read_host_start(data_dir.parent)
