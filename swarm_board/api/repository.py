"""The GitHub repository of a local git root, read from its remotes with git and without any network.

A remote address can hold a user name or a token, so nothing git printed leaves this module: the answer is
`owner/name` or None, and a failure is None without a message.
"""

from __future__ import annotations

import os
import re
import subprocess
from pathlib import Path

from ..core.work_refs import repository_of

GIT_TIMEOUT_S = 2.0
# What git needs to start and to find the configuration of the user. No other variable reaches it: a token
# has no use there, and a GIT_DIR would answer for another repository.
_CHILD_ENV = ("PATH", "HOME", "XDG_CONFIG_HOME", "DEVELOPER_DIR")
_FETCH_RE = re.compile(r"(?P<remote>\S+)\t(?P<address>.*) \(fetch\)(?: \[[^\]]*\])?")
_RESOLVED = "gh-resolved"


def _git(root: Path, *arguments: str) -> tuple[int, str] | None:
    """The status and the output of one git command that only reads the configuration of `root`; None when it
    did not run to its end."""
    variables = {
        **{key: value for key in _CHILD_ENV if (value := os.environ.get(key)) is not None},
        # A root that is no longer a repository must not answer for the folder above it.
        "GIT_CEILING_DIRECTORIES": str(root.parent),
        "GIT_TERMINAL_PROMPT": "0",
        "LC_ALL": "C",
    }
    try:
        done = subprocess.run(
            ["git", "-C", str(root), *arguments],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=GIT_TIMEOUT_S,
            env=variables,
            encoding="utf-8",
            errors="replace",
            check=False,
        )
    except (OSError, ValueError, subprocess.SubprocessError):
        return None
    return done.returncode, done.stdout


def github_repository(root: str) -> str | None:
    """`owner/name` when every remote of `root` is that one GitHub repository, or when it is the one that
    `gh repo set-default` marked there. None otherwise."""
    folder = Path(root)
    if not folder.is_absolute():
        return None
    listed = _git(folder, "remote", "-v")
    if listed is None or listed[0] != 0:
        return None
    remotes: dict[str, str | None] = {}
    for line in listed[1].splitlines():
        if (match := _FETCH_RE.fullmatch(line)) is not None:
            remotes[match["remote"]] = repository_of(match["address"])
    if not remotes:
        return None
    marked = _git(folder, "config", "--null", "--get-regexp", rf"^remote\..*\.{_RESOLVED}$")
    # Status 1 says that nothing is marked. After any other failure a mark can be there, unread.
    if marked is None or marked[0] not in (0, 1):
        return None
    found: set[str | None] = set()
    for entry in marked[1].split("\0")[:-1]:
        key, _, value = entry.partition("\n")
        remote = key.removeprefix("remote.").removesuffix(f".{_RESOLVED}")
        # `base` marks the repository of the remote itself; any other value names one on the same host.
        own = remotes.get(remote)
        found.add(own if value == "base" or own is None else repository_of(f"https://github.com/{value}"))
    found = found or set(remotes.values())
    names = {name.lower(): name for name in found if name is not None}
    return next(iter(names.values())) if len(names) == 1 and None not in found else None
