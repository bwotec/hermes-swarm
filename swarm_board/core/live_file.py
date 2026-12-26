"""The small file that says what the Members of one process do now (pure stdlib).

It lives beside `swarm.db`, because each write of the store makes the next poll read everything again. It is a
hint: nobody but the pane reads it, and it can be lost or deleted at any time. So a reader takes what is whole
and leaves the rest, and never fails.
"""

from __future__ import annotations

import json
import os
import re
import stat
from collections.abc import Collection, Iterator, Mapping
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Any, TypeGuard

from .actions import ActionKind, stored_action_kind
from .lead_activity import LeadRecord, turn_goes_on

FOLDER = "last-actions"
KEPT_SECONDS = 24 * 3600
# What one look reads at most. A process writes far less: see `MAX_RUNS` in `live_actions`.
MAX_BYTES = 65536
MAX_FILES = 16
_MAX_NAMES = 256
_NAME_RE = re.compile(r"[0-9]{1,10}\.json")
# A link is refused, and a pipe with such a name never blocks the reader. Windows has neither flag.
_FLAGS = getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0)


@dataclass(frozen=True, slots=True)
class LiveAction:
    """A kind with its second: of the last result, or of the start of a tool that still runs."""

    kind: ActionKind
    at: int


@dataclass(frozen=True, slots=True)
class LiveRun:
    seen: int
    done: LiveAction | None
    running: LiveAction | None


def folder_of(db_path: Path) -> Path:
    return db_path.parent / FOLDER


def _is_folder(folder: Path) -> bool:
    """Whether it is a folder of its own, and no link to another place."""
    try:
        return stat.S_ISDIR(os.lstat(folder).st_mode)
    except OSError:
        return False


def _files(folder: Path) -> list[tuple[float, os.DirEntry[str]]]:
    """The files with their times, newest first. Of a very full folder only the first names count."""
    found = []
    with os.scandir(folder) as entries:
        for _, entry in zip(range(_MAX_NAMES), entries, strict=False):
            with suppress(OSError):  # gone meanwhile
                if _NAME_RE.fullmatch(entry.name) and entry.is_file(follow_symlinks=False):
                    found.append((entry.stat(follow_symlinks=False).st_mtime, entry))
    return sorted(found, key=lambda item: item[0], reverse=True)


def write_live(folder: Path, content: str) -> None:
    """Replace the file of this process whole. No sync to the disk: what a crash loses is one hint."""
    folder.mkdir(mode=0o700, exist_ok=True)
    if not _is_folder(folder):
        raise NotADirectoryError(folder)
    beside = folder / f"{os.getpid()}.tmp"
    beside.unlink(missing_ok=True)
    fd = os.open(beside, os.O_WRONLY | os.O_CREAT | os.O_EXCL | _FLAGS, 0o600)
    with os.fdopen(fd, "w", encoding="ascii") as file:
        file.write(content)
    beside.replace(folder / f"{os.getpid()}.json")


def remove_live(folder: Path) -> None:
    if _is_folder(folder):
        (folder / f"{os.getpid()}.json").unlink(missing_ok=True)


def remove_old(folder: Path, now: float) -> None:
    """Remove what other processes left behind more than a day ago."""
    if _is_folder(folder):
        for modified, entry in _files(folder):
            if modified < now - KEPT_SECONDS:
                Path(entry.path).unlink(missing_ok=True)


def _content(path: str) -> Mapping[str, Any] | None:
    try:
        fd = os.open(path, os.O_RDONLY | _FLAGS)
        try:
            info = os.fstat(fd)
            is_ours = stat.S_ISREG(info.st_mode) and info.st_size <= MAX_BYTES
            raw = os.read(fd, MAX_BYTES) if is_ours else b""
        finally:
            os.close(fd)
        content = json.loads(raw)
    except (OSError, ValueError, RecursionError):
        return None
    is_whole = isinstance(content, dict) and isinstance(content.get("runs"), dict)
    return content if is_whole else None


def _contents(folder: Path) -> Iterator[Mapping[str, Any]]:
    try:
        files = _files(folder)[:MAX_FILES] if _is_folder(folder) else []
    except OSError:
        return
    for _, entry in files:
        content = _content(entry.path)
        if content is not None:
            yield content


def _is_int(value: object) -> TypeGuard[int]:
    return type(value) is int


def _process(value: object, seen: int) -> LeadRecord | None:
    """The process that wrote the file, kept like the one of a turn of the Lead."""
    if not isinstance(value, dict):
        return None
    pid, machine, uptime = value.get("pid"), value.get("machine"), value.get("uptime")
    if not (_is_int(pid) and pid > 0 and isinstance(machine, str) and _is_int(uptime)):
        return None
    return LeadRecord("working", seen, pid, value.get("is_gateway") is True, machine, uptime)


def _action(value: object, now: int) -> LiveAction | None:
    match value:
        case [kind, int() as at] if _is_int(at) and 0 < at <= now:
            known = stored_action_kind(kind)
            return None if known is None else LiveAction(known, at)
    return None


def read_live(
    folder: Path, swarm_id: str, runs: Collection[int], *, now: int, host_started_at: int | None
) -> dict[int, LiveRun]:
    """What the open `runs` of this Swarm do, by the id of the Run; of two entries the newer one counts.

    A tool runs only while the process that says so is known to live.
    """
    found: dict[int, LiveRun] = {}
    for content in _contents(folder):
        for run in runs:
            entry = content["runs"].get(str(run))
            if not isinstance(entry, dict) or entry.get("swarm") != swarm_id:
                continue
            seen = entry.get("seen")
            if not _is_int(seen) or (run in found and found[run].seen >= seen):
                continue
            process = _process(content.get("process"), seen)
            lives = process is not None and turn_goes_on(process, host_started_at) is True
            running = _action(entry.get("running"), now) if lives else None
            found[run] = LiveRun(seen, _action(entry.get("done"), now), running)
    return found


__all__ = [
    "FOLDER",
    "KEPT_SECONDS",
    "MAX_BYTES",
    "MAX_FILES",
    "LiveAction",
    "LiveRun",
    "folder_of",
    "read_live",
    "remove_live",
    "remove_old",
    "write_live",
]
