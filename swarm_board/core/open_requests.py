"""Open requests: the posts that ask a Member for something and that it has neither read nor answered."""

from __future__ import annotations

import json
import sqlite3
from collections.abc import Callable, Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass

from .mentions import parse_references
from .unread import load_unread
from .verdicts import without_verdict_lines


@dataclass(frozen=True, slots=True)
class OpenRequests:
    """Numbers of posts, oldest first in each list."""

    by_name: tuple[int, ...] = ()
    to_all: tuple[int, ...] = ()

    @property
    def seqs(self) -> tuple[int, ...]:
        """The calls by name come first, because a call to everyone asks nobody in particular."""
        return (*self.by_name, *self.to_all)

    def without(self, seqs: Collection[int]) -> OpenRequests:
        return OpenRequests(
            tuple(seq for seq in self.by_name if seq not in seqs),
            tuple(seq for seq in self.to_all if seq not in seqs),
        )


def unread_seqs(conn: sqlite3.Connection, swarm_id: str, member: str) -> list[int]:
    """The posts that call the Member and that it has not read, oldest first, by the Board's own rule."""
    return [post.seq for post in load_unread(conn, swarm_id, member).get(member, ())]


def _posts(conn: sqlite3.Connection, swarm_id: str, seqs: Iterable[int]) -> list[sqlite3.Row]:
    return conn.execute(
        "SELECT seq, kind, text, mentions_json, mention_all, created_at FROM messages "
        "WHERE swarm_id = ? AND seq IN (SELECT value FROM json_each(?)) ORDER BY seq",
        (swarm_id, json.dumps(sorted(set(seqs)))),
    ).fetchall()


def _roster(conn: sqlite3.Connection, swarm_id: str) -> list[str]:
    names = conn.execute("SELECT name FROM members WHERE swarm_id = ?", (swarm_id,))
    return [str(row["name"]) for row in names]


def asked_in(row: sqlite3.Row, roster: Collection[str]) -> tuple[list[str], bool]:
    """The Members that a post calls by name, and whether it calls everyone, outside its verdict lines."""
    names, everyone = [str(name) for name in json.loads(row["mentions_json"])], bool(row["mention_all"])
    rest = without_verdict_lines(row["text"])
    if rest is None:
        return names, everyone
    parsed = parse_references(rest, roster=roster)
    return [name for name in names if name in parsed.members], parsed.mention_all


def calls_among(conn: sqlite3.Connection, swarm_id: str, member: str, seqs: Sequence[int]) -> list[int]:
    """Which of these posts call `member` outside a verdict line, oldest first. A system post counts."""
    if not seqs:
        return []
    roster = _roster(conn, swarm_id)
    asked = ((int(row["seq"]), asked_in(row, roster)) for row in _posts(conn, swarm_id, seqs))
    return [seq for seq, (names, everyone) in asked if everyone or member in names]


def requests_among(rows: Iterable[sqlite3.Row], member: str, roster: Collection[str]) -> OpenRequests:
    """Which of these unread posts ask `member` for something, by name or with everyone.

    A brief is an assignment, a system post asks a Member for nothing, and a verdict line has its own rules:
    none of them is a request.
    """
    by_name: list[int] = []
    to_all: list[int] = []
    for row in rows:
        if row["kind"] != "post":
            continue
        names, everyone = asked_in(row, roster)
        if member in names:
            by_name.append(int(row["seq"]))
        elif everyone:
            to_all.append(int(row["seq"]))
    return OpenRequests(tuple(by_name), tuple(to_all))


def open_requests(
    conn: sqlite3.Connection, swarm_id: str, member: str, counts: Callable[[int, int], bool]
) -> OpenRequests:
    """The unread requests to one Member that no post of its own cites: a citation is an answer.

    `counts` gets the number and the time of each post.
    """
    unread = unread_seqs(conn, swarm_id, member)
    if not unread:
        return OpenRequests()
    cited = conn.execute(
        "SELECT DISTINCT r.value FROM messages AS m, json_each(m.refs_json) AS r "
        "WHERE m.swarm_id = ? AND m.author = ?",
        (swarm_id, member),
    )
    answered = {int(row[0]) for row in cited}
    rows = [
        row
        for row in _posts(conn, swarm_id, unread)
        if row["seq"] not in answered and counts(row["seq"], row["created_at"])
    ]
    return requests_among(rows, member, _roster(conn, swarm_id))


def later_requests(
    conn: sqlite3.Connection, swarm_id: str, unread: Mapping[str, Sequence[int]], roster: Collection[str]
) -> dict[str, OpenRequests]:
    """The same for many Members in one query, from the numbers of their unread posts.

    A Member that only calls to everyone wait for is left out: they ask nobody in particular.
    """
    wanted = [seq for seqs in unread.values() for seq in seqs]
    posts = {int(row["seq"]): row for row in _posts(conn, swarm_id, wanted)}
    found = {
        name: requests_among([posts[seq] for seq in seqs], name, roster) for name, seqs in unread.items()
    }
    return {name: requests for name, requests in found.items() if requests.by_name}
