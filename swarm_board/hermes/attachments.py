"""Host checks for files named by a Decision or a post."""

from __future__ import annotations

import os
import stat
import sys
import tempfile
from contextlib import ExitStack
from pathlib import Path
from typing import Any

from .config import read_attachment_folders
from .refusals import invalid


def _check_host(path: str, resolved: Path, field: str) -> None:
    try:
        from agent.file_safety import (  # noqa: PLC0415
            get_read_block_error,
            is_project_env_basename,
            raise_if_read_blocked,
        )

        for spelling in (path, str(resolved)):
            # The raising wrapper swallows internal errors. Require an explicit all-clear too.
            if get_read_block_error(spelling) is not None:
                raise ValueError
            raise_if_read_blocked(spelling)
        # Hermes resolves names again. Also apply its project-wide basename rule to
        # the exact final component we will open, independent of any later rename.
        if is_project_env_basename(resolved.name):
            raise ValueError
    except Exception:
        raise invalid(
            f"{field} failed the Hermes read check",
            "Use a non-sensitive file in the project or ask the operator to check Hermes.",
        ) from None


def _folder(value: object) -> Path | None:
    if not isinstance(value, str) or not Path(value).is_absolute():
        return None
    try:
        folder = Path(value).resolve(strict=True)
        return folder if folder.is_dir() else None
    except (OSError, RuntimeError, ValueError):
        return None


def _project(ctx: Any) -> Path | None:
    try:
        from hermes_constants import get_hermes_home  # noqa: PLC0415 - lazy host API

        project = _folder(ctx.session_cwd())
        if project is None or project == project.parent or project == Path.home().resolve(strict=True):
            return None
        if Path(get_hermes_home()).resolve(strict=True).is_relative_to(project):
            return None
    except Exception:
        return None  # Do not substitute the server's working directory.
    return project


def _check_folder(ctx: Any, resolved: Path, field: str, step: str) -> None:
    extra = (tempfile.gettempdir(), *read_attachment_folders(ctx))
    for folder in (_project(ctx), *map(_folder, extra)):
        if folder == resolved:
            raise invalid(f"{field} must name a regular file", step)
        if folder in resolved.parents:
            return
    raise invalid(
        f"{field} is outside the permitted folders",
        "Ask the operator to set attachment_folders or use a project file that you can read now.",
    )


def _open_resolved(path: Path, stack: ExitStack) -> int:
    """Walk the checked spelling from the root. No lookup can follow a new link."""
    # Search, not list: on Darwin some Python builds lack O_SEARCH (O_EXEC | O_DIRECTORY).
    search = getattr(os, "O_PATH", None)
    if search is None:
        search = getattr(os, "O_SEARCH", 0x40000000 if sys.platform == "darwin" else None)
    if search is None:
        raise OSError
    flags = search | os.O_DIRECTORY | os.O_NOFOLLOW
    parent = os.open(path.anchor, flags)
    stack.callback(os.close, parent)
    for name in path.parts[1:-1]:
        parent = os.open(name, flags, dir_fd=parent)
        stack.callback(os.close, parent)
    fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    stack.callback(os.close, fd)
    return fd


def read_attachment(ctx: Any, path: Any, field: str, limit: int, step: str) -> bytes:
    """Read the same bounded file for a Decision or a post, before any store write."""
    if not isinstance(path, str) or not Path(path).is_absolute():
        raise invalid(f"{field} must be an absolute path", step)
    try:
        resolved = Path(path).resolve(strict=True)
        _check_host(path, resolved, field)
        _check_folder(ctx, resolved, field, step)
        with ExitStack() as stack:
            fd = _open_resolved(resolved, stack)
            file = stack.enter_context(open(fd, "rb", closefd=False))
            opened = os.fstat(fd)
            if not stat.S_ISREG(opened.st_mode):
                raise invalid(f"{field} must name a regular file", step)
            if opened.st_nlink == 0:
                raise invalid(f"{field} changed during the check", "Use a stable file in the project.")
            if opened.st_nlink != 1:
                raise invalid(f"{field} has multiple hard links", "Use a separate file in the project.")
            if opened.st_size > limit:
                raise invalid(f"{field} names a file over {limit} bytes")
            data = file.read(limit + 1)
    except IsADirectoryError:
        raise invalid(f"{field} must name a regular file", step) from None
    except (AttributeError, OSError, RuntimeError, TypeError, ValueError):
        raise invalid(f"{field} cannot be read", step) from None
    if len(data) > limit:
        raise invalid(f"{field} names a file over {limit} bytes")
    return data
