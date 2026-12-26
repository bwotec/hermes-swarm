"""Write sets: the paths a ``paths`` Member may change in a shared checkout (ADR 0006).

An entry is a path relative to the checkout root and covers that path and everything under it.
Entries are compared after normalisation (``./`` and ``.`` segments, repeated and trailing ``/``)
and without regard to letter case, so the rule also holds on a case-insensitive file system.
"""

from __future__ import annotations

from collections.abc import Sequence
from itertools import combinations

from .models import ConflictError, ValidationError

WriteSets = Sequence[tuple[str, Sequence[str]]]
"""(member name, write-set entries) pairs."""

GIT_DIR = ".git"
_GLOB_CHARS = frozenset("*?[")


def _key(member: str, entry: str, place: int) -> str:
    """The comparison key of one entry; refuse a form the rule cannot compare safely."""
    reason: str | None = None
    if not entry.strip():
        reason = "empty"
    elif entry.startswith("/"):
        reason = "absolute (entries are relative to the checkout root)"
    elif _GLOB_CHARS & set(entry):
        reason = "a glob pattern (write sets take literal paths, no *, ? or [)"
    segments = [s for s in entry.split("/") if s not in ("", ".")]
    if reason is None and ".." in segments:
        reason = "outside the checkout (it has a '..' segment)"
    if reason is None and not segments:
        reason = "empty"
    if reason is not None:
        raise ValidationError(
            f"Write set entry owned_paths[{place}] of @{member} is {reason}",
            step="Write it from the root of the checkout, for example src/parser.py.",
        )
    return "/".join(segments).casefold()


def _covers(parent: str, child: str) -> bool:
    return child == parent or child.startswith(f"{parent}/")


def validate_write_set(member: str, entries: Sequence[str]) -> None:
    """Refuse an empty write set or any entry in a refused form."""
    if not entries:
        raise ValidationError(
            f'@{member} has workspace_policy "paths" and an empty write set',
            step="List in owned_paths every path that it may create, change or delete, "
            "generated outputs included.",
        )
    for place, entry in enumerate(entries):
        _key(member, entry, place)


def check_disjoint(write_sets: WriteSets) -> None:
    """Refuse two Members whose write sets overlap: an equal entry, or one entry inside another."""
    keyed = [
        (member, entry, _key(member, entry, place))
        for member, entries in write_sets
        for place, entry in enumerate(entries)
    ]
    for (m1, e1, k1), (m2, e2, k2) in combinations(keyed, 2):
        if m1 != m2 and (_covers(k1, k2) or _covers(k2, k1)):
            raise ConflictError(
                f"Write sets overlap: @{m1} {e1!r} and @{m2} {e2!r}",
                step="Give each Member disjoint paths, or dispatch them one writer per Wave or in separate "
                "worktrees.",
            )


def git_owner(write_sets: WriteSets) -> str | None:
    """The Member whose write set contains ``.git/``; None when no Member claims it (the Lead owns git)."""
    for member, entries in write_sets:
        if any(_key(member, entry, place) == GIT_DIR for place, entry in enumerate(entries)):
            return member
    return None
