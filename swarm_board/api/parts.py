"""A Swarm detail in parts, so that a poll carries only what changed (pure stdlib).

The token of a part is a hash of the content that is sent. So nothing in a part is without a token, also what
only time or a setting changes, and a token that the client kept from an earlier answer fits or names nothing.
"""

from __future__ import annotations

import base64
import hashlib
import json
from collections.abc import Collection, Iterator, Mapping, Sequence
from typing import Any

ROWS_PER_PART = 16
SEPARATOR = "."
# The lists that are cut into parts, with the field that names the Member of a row.
_MEMBER_FIELDS = {"overview.members": "name", "members": "name", "runs": "member"}

Part = dict[str, Any]
# The content is made for one answer, so it holds no cycle that the encoder would have to look for.
_encode = json.JSONEncoder(separators=(",", ":"), check_circular=False).encode


def token_of(swarm_id: str, content: Any) -> str:
    """A short opaque name for `content` in one Swarm. It is no secret, and tells nothing of the content."""
    digest = hashlib.sha256(_encode([swarm_id, content]).encode("ascii")).digest()
    return base64.urlsafe_b64encode(digest[:9]).decode("ascii")


def _chunks(key: str, rows: Sequence[Any], places: Sequence[int]) -> Iterator[Part]:
    for start in range(0, len(places), ROWS_PER_PART):
        at = list(places[start : start + ROWS_PER_PART])
        yield {"key": key, "at": at, "rows": [rows[place] for place in at]}


def _cut(sections: Mapping[str, Any]) -> Iterator[Part]:
    """The retired Members stand apart, in the order they were retired: ordinary work changes no part of
    theirs, and one more retirement changes only the last one."""
    overview = dict(sections["overview"])
    lists = {**sections, "overview.members": overview.pop("members")}
    yield {"key": "overview", "value": overview}
    retired = {
        member["name"]: (member["killed_at"], member["name"])
        for member in sections["members"]
        if member["killed_at"] is not None
    }
    for key, field in _MEMBER_FIELDS.items():
        rows = lists[key]
        yield from _chunks(key, rows, [i for i, row in enumerate(rows) if row[field] not in retired])
        gone = [i for i, row in enumerate(rows) if row[field] in retired]
        yield from _chunks(key, rows, sorted(gone, key=lambda i: (retired[rows[i][field]], i)))
    yield {"key": "plan", "value": sections["plan"]}
    if "member_groups" in sections:
        yield {"key": "member_groups", "value": sections["member_groups"]}
    yield {"key": "thread_times", "value": sections["thread_times"]}
    if "task_counts" in sections:  # apart from the times, so that a count does not send all of them again
        yield {"key": "task_counts", "value": sections["task_counts"]}
    if "pictures" in sections:
        yield {"key": "pictures", "value": sections["pictures"]}
    yield from _chunks("verdicts", sections["verdicts"], range(len(sections["verdicts"])))


def detail_parts(swarm_id: str, sections: Mapping[str, Any]) -> dict[str, Part]:
    """The `sections` of a detail as its parts by token. Each row has its place (`at`) in its list."""
    return {token_of(swarm_id, part): part for part in _cut(sections)}


def changed_parts(parts: Mapping[str, Part], held: Collection[str]) -> list[str | Part]:
    """Every part of now, in order: its token when the client holds it, else the token with the content."""
    return [token if token in held else {"token": token, **part} for token, part in parts.items()]


__all__ = ["ROWS_PER_PART", "SEPARATOR", "changed_parts", "detail_parts", "token_of"]
