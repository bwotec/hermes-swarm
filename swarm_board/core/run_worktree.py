"""What the host saw in its own worktree at the end of a Run: two facts and a count, no path or name."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

RUN_WORKTREE_ACTION = "run_worktree"
_MAX_COMMITS = 1_000_000


@dataclass(frozen=True, slots=True)
class RunWorktree:
    """Signs of work that was left. The host saw them once, so they can be old."""

    dirty: bool = False
    commits: int = 0
    branch_kept: bool = False

    def audit_detail(self) -> dict[str, Any]:
        return {"dirty": self.dirty, "commits": self.commits, "branch_kept": self.branch_kept}


def _signs(dirty: object, commits: object, branch_kept: object) -> RunWorktree | None:
    count = commits if type(commits) is int and 0 < commits <= _MAX_COMMITS else 0
    found = RunWorktree(dirty is True, count, branch_kept is True)
    return found if found != RunWorktree() else None


def reported_worktree(payload: object) -> RunWorktree | None:
    """Read the `worktree` of one delegate_task result; None when it shows no work.

    A failed inspection leaves the defaults "clean, 0 commits", which prove nothing, and keeps the branch. The
    host removes the branch only with a clean tree; an archived tree keeps it.
    """
    if not isinstance(payload, Mapping):
        return None
    has_branch = isinstance(payload.get("branch"), str) and bool(payload["branch"])
    kept = has_branch and (payload.get("pruned") is False or bool(payload.get("archive")))
    return _signs(payload.get("dirty"), payload.get("commits"), kept)


def stored_worktree(detail: Mapping[str, Any]) -> RunWorktree | None:
    """The same from the audit detail of a Run."""
    return _signs(detail.get("dirty"), detail.get("commits"), detail.get("branch_kept"))
