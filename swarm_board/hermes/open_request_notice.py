"""What a Member and the Lead read about requests that are still open. A notice, never a refusal.

Each text has numbers and a call, never a word of a post, and no read here moves a Cursor.
"""

from __future__ import annotations

import logging
import sqlite3
import threading
from collections import OrderedDict
from collections.abc import Callable, Collection, Sequence
from dataclasses import dataclass, replace
from typing import TypeVar

from ..core import COORDINATOR_NAME, MemberRole, MessageRecord, SwarmBoard
from ..core.open_requests import calls_among, open_requests, unread_seqs
from ..core.projection import (
    CHECKPOINT_MARKER,
    StallCandidate,
    StallInfo,
    SwarmSnapshot,
    load_advisories,
    opening_marker,
)

logger = logging.getLogger(__name__)

T = TypeVar("T")

MAX_NAMED = 5


def _named(seqs: Sequence[int]) -> str:
    more = f" (+{len(seqs) - MAX_NAMED} more)" if len(seqs) > MAX_NAMED else ""
    return f"{', '.join(f'#{seq}' for seq in seqs[:MAX_NAMED])}{more}"


def _read_call(seqs: Sequence[int]) -> str:
    return f"swarm_read(seqs={list(seqs[:MAX_NAMED])})"


def _calls(seqs: Sequence[int]) -> str:
    return "1 post that calls you" if len(seqs) == 1 else f"{len(seqs)} posts that call you"


def _unread(seqs: Sequence[int]) -> str:
    return f"{_calls(seqs)} {'is' if len(seqs) == 1 else 'are'} unread: {_named(seqs)}."


def _still_open(
    conn: sqlite3.Connection, swarm_id: str, member: str, counts: Callable[[int, int], bool]
) -> tuple[int, ...]:
    """The open requests to one Member, without the advisories on a delivery that was accepted."""
    found = open_requests(conn, swarm_id, member, counts)
    return found.without(load_advisories(conn, swarm_id, member, found.seqs)).seqs


# --- the answer of swarm_post ----------------------------------------------------------------


def _marked_posts(conn: sqlite3.Connection, swarm_id: str, member: str) -> list[tuple[int, int, str]]:
    """Number, time and marker of each `[checkpoint]` and `[done]` that the Member wrote."""
    rows = conn.execute(
        "SELECT seq, created_at, text FROM messages WHERE swarm_id = ? AND author = ? AND kind = 'post' "
        "ORDER BY seq",
        (swarm_id, member),
    )
    return [(int(r[0]), int(r[1]), marker) for r in rows if (marker := opening_marker(r[2])) is not None]


def _on_first_pass(conn: sqlite3.Connection, swarm_id: str, member: str, role: MemberRole) -> bool:
    """A verifier reads only the posts that its task names until a Run follows its own marked post."""
    if role != "verifier":
        return False
    started = conn.execute(
        "SELECT MAX(started_at) FROM member_runs WHERE swarm_id = ? AND member = ?", (swarm_id, member)
    ).fetchone()[0]
    return started is None or not any(at < started for _, at, _ in _marked_posts(conn, swarm_id, member))


def _is_silent_answer(
    conn: sqlite3.Connection, swarm_id: str, member: str, role: MemberRole, marker: str
) -> bool:
    return marker == CHECKPOINT_MARKER and _on_first_pass(conn, swarm_id, member, role)


def delivery_warnings(board: SwarmBoard, message: MessageRecord, role: MemberRole) -> list[str]:
    """The requests that the author of a stored `[checkpoint]` or `[done]` had not read when it wrote it."""
    marker = opening_marker(message.text)
    if marker is None or role == "coordinator":
        return []

    def find(conn: sqlite3.Connection) -> tuple[int, ...]:
        if _is_silent_answer(conn, message.swarm_id, message.author, role, marker):
            return ()
        return _still_open(conn, message.swarm_id, message.author, lambda seq, _: seq < message.seq)

    try:
        seqs = board.db.read(find)
    except Exception:
        logger.debug("swarm-board could not look for unread requests; the post is stored", exc_info=True)
        return []
    if not seqs:
        return []
    it, changes = ("it", "it changes") if len(seqs) == 1 else ("them", "they change")
    return [
        f"{_unread(seqs)} Your post is stored. Read {it} with {_read_call(seqs)}, "
        f"and post again if {changes} your result."
    ]


def told_in_answer(conn: sqlite3.Connection, swarm_id: str, member: str, started_at: int) -> int:
    """Every open request below this number was named in an answer of the Run that began at `started_at`.

    For the line in the middle of a turn, so that the next request does not name the same posts again. It
    comes from the store, so it is the same after a restart. 0 when no answer named anything.
    """
    of_run = [(seq, marker) for seq, at, marker in _marked_posts(conn, swarm_id, member) if at >= started_at]
    if not of_run:
        return 0
    seq, marker = of_run[-1]
    row = conn.execute(
        "SELECT role FROM members WHERE swarm_id = ? AND name = ?", (swarm_id, member)
    ).fetchone()
    return 0 if row is None or _is_silent_answer(conn, swarm_id, member, row[0], marker) else seq


# --- the start of a turn ---------------------------------------------------------------------

_PLUGIN_LINE = "This is an automatic line of the plugin, not a message from the operator."
# The one open Run that has both runtime ids, of a Member at work that the same subagent had before.
_CONTINUED_RUN_SQL = (
    "SELECT r.swarm_id, r.member, m.role, r.started_at FROM member_runs AS r "
    "JOIN swarms AS s ON s.id = r.swarm_id AND s.state = 'active' "
    "JOIN members AS m ON m.swarm_id = r.swarm_id AND m.name = r.member AND m.run_state = 'running' "
    "AND m.subagent_id = r.subagent_id "
    "WHERE r.ended_at IS NULL AND r.subagent_id = ? AND r.child_session_id = ? "
    "AND EXISTS (SELECT 1 FROM member_runs AS e WHERE e.swarm_id = r.swarm_id AND e.member = r.member "
    "AND e.subagent_id = r.subagent_id AND e.id < r.id)"
)


def turn_line(board: SwarmBoard, task: str, session: str) -> str | None:
    """What a continued Member reads at the start of its turn, or None. It writes nothing.

    Only posts from before the Run count: those from during it belong to the line in the middle of a turn.
    """

    def find(conn: sqlite3.Connection) -> tuple[int, ...]:
        runs = conn.execute(_CONTINUED_RUN_SQL, (task, session)).fetchall()
        if len(runs) != 1:
            return ()
        swarm_id, member, role, started_at = runs[0]
        if _on_first_pass(conn, swarm_id, member, role):
            return ()
        return _still_open(conn, swarm_id, member, lambda _, at: bool(at < started_at))

    seqs = board.db.read(find)
    if not seqs:
        return None
    them = "it" if len(seqs) == 1 else "them"
    read = f"Read {them} with {_read_call(seqs)} before you deliver."
    return f"[swarm-board] {_unread(seqs)} {read} {_PLUGIN_LINE}"


# --- a request after a delivery --------------------------------------------------------------

_STATUS_CALL = 'swarm_admin(action="status")'
_AGAIN = "- Called again after its delivery"


@dataclass(frozen=True, slots=True)
class LaterRequest:
    """A stopped Member that delivered, and the posts that called it by name since then."""

    name: str
    subagent_id: str | None
    seqs: tuple[int, ...]

    @property
    def text(self) -> str:
        label = f"@{self.name} {_named(self.seqs)}"
        return f"{label}: {continue_call(self.subagent_id, self.seqs)}" if self.subagent_id else label


def continue_call(subagent_id: str, seqs: Sequence[int]) -> str:
    cited = ", ".join(f"#{seq}" for seq in seqs[:MAX_NAMED])
    asks = "it asks" if len(seqs) == 1 else "they ask"
    message = f"{_read_call(seqs)}; do what {asks} and cite {cited} in your next [done]."
    return f'delegate_task(action="continue", subagent_id="{subagent_id}", message="{message}")'


def later_requests(snapshot: SwarmSnapshot) -> list[LaterRequest]:
    """A failed Member is not among them: the line about its failure has the call for it.

    Nor is one that the host may still refuse to continue.
    """
    left_out = {item.name for item in snapshot.failed_members} | snapshot.held
    return [
        LaterRequest(member.name, member.subagent_id, found.seqs)
        for member in snapshot.members
        if member.name not in left_out and (found := snapshot.facts[member.name].later_requests) is not None
    ]


def later_texts(later: Sequence[LaterRequest]) -> list[str]:
    """What the summary can say, longest first. The last is empty: status has the numbers and the calls."""
    texts: list[str] = []
    for count in range(min(len(later), MAX_NAMED), 0, -1):
        shown = "; ".join(item.text for item in later[:count])
        hidden = len(later) - count
        rest = f"; (+{hidden} more, with their calls in {_STATUS_CALL})" if hidden else ""
        texts.append(f"{_AGAIN}; if the post asks for work: {shown}{rest}")
    if later:
        others = f" (+{len(later) - 1} more)" if len(later) > 1 else ""
        texts.append(f"{_AGAIN}: @{later[0].name}{others}; the calls are in {_STATUS_CALL}.")
    return [*texts, ""]


# --- posts that open with [blocked] ---------------------------------------------------------


def blocked_texts(blocked: Sequence[tuple[str, int]]) -> list[str]:
    """What the summary can say, longest first. The last always fits, so none is ever left out."""
    texts: list[str] = []
    for count in range(min(len(blocked), MAX_NAMED), 0, -1):
        shown = ", ".join(f"@{name} #{seq}" for name, seq in blocked[:count])
        rest = f" (+{len(blocked) - count} more)" if len(blocked) > count else ""
        them = "it" if len(blocked) == 1 else "them"
        texts.append(f"- Blocked: {shown}{rest}. Read {them} with {_read_call([seq for _, seq in blocked])}.")
    return [*texts, f"- {len(blocked)} post(s) with [blocked]."] if blocked else [""]


# --- a Stall without a proved cause ----------------------------------------------------------


def stall_candidate(snapshot: SwarmSnapshot, stall: StallInfo) -> StallCandidate | None:
    """Only when nothing else explains the Stall: a failed Member does."""
    return snapshot.stall_candidate if stall.reason == "unknown" and not snapshot.failed_members else None


def candidate_text(candidate: StallCandidate) -> str:
    if candidate.kind == "unread_delivery":
        post = f"the delivery #{candidate.seq} of @{candidate.member}, which you have not read"
    else:
        reader = "you have" if candidate.member == COORDINATOR_NAME else f"@{candidate.member} has"
        post = f"the question #{candidate.seq}, which {reader} read and not answered"
    return f"cause not proven; a candidate: {post}"


# --- a turn of the Lead ----------------------------------------------------------------------

_MAX_LEADS = 256
_MAX_SAID = 256


@dataclass(frozen=True, slots=True)
class _Said:
    """The calls that a Lead knows in this turn: all up to one post, and the numbers in `beyond` after it."""

    up_to: int
    beyond: frozenset[int] = frozenset()

    def knows(self, seq: int) -> bool:
        return seq <= self.up_to or seq in self.beyond

    def plus(self, seqs: Collection[int], calls: Sequence[int], head: int) -> _Said:
        """Also `seqs`. `calls` has every unread call up to `head`, so what it leaves out is settled."""
        known = self.beyond.union(seqs)
        first_unsaid = next((seq for seq in calls if seq > self.up_to and seq not in known), head + 1)
        up_to = max(self.up_to, first_unsaid - 1)
        return _Said(up_to, frozenset(sorted(seq for seq in known if seq > up_to)[-_MAX_SAID:]))


def _keep(told: OrderedDict[tuple[str, str, str], T], key: tuple[str, str, str], value: T) -> None:
    told[key] = value
    told.move_to_end(key)
    while len(told) > _MAX_LEADS:
        told.popitem(last=False)


def _arrived(seqs: Sequence[int]) -> str:
    them = "it" if len(seqs) == 1 else "them"
    read = f"Read {them} with {_read_call(seqs)}."
    return f"{_calls(seqs)} arrived since this turn began: {_named(seqs)}. {read}"


class LeadTurns:
    """What each Lead was told: the calls of its turn, and the requests after a delivery in its summaries.

    In memory only. A Lead whose start was not seen, after a reload or in the turn that starts a Swarm, is
    taken to know everything up to its next Board call.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._told: OrderedDict[tuple[str, str, str], _Said] = OrderedDict()
        self._in_summary: OrderedDict[tuple[str, str, str], set[tuple[str, int]]] = OrderedDict()
        self._blocked: OrderedDict[tuple[str, str, str], int] = OrderedDict()
        self._heads: OrderedDict[tuple[str, str, str], int] = OrderedDict()
        self._progress: OrderedDict[tuple[str, str, str], int] = OrderedDict()

    def begin(self, scope: str, session: str, swarm_id: str, head: int) -> None:
        with self._lock:
            _keep(self._told, (scope, session, swarm_id), _Said(head))
            _keep(self._heads, (scope, session, swarm_id), head)

    def head_at_begin(self, scope: str, session: str, swarm_id: str) -> int:
        """The newest post when the last turn with a summary began. 0 in the turn that starts the Swarm."""
        return self._heads.get((scope, session, swarm_id), 0)

    def without_said(self, scope: str, session: str, snapshot: SwarmSnapshot) -> SwarmSnapshot:
        """The same state without the requests whose numbers were all in an earlier summary for this Lead."""
        said = self._in_summary.get((scope, session, snapshot.swarm.id), set())
        known = {
            item.name for item in later_requests(snapshot) if all((item.name, n) in said for n in item.seqs)
        }
        if not known:
            return snapshot
        facts = {
            name: replace(fact, later_requests=None) if name in known else fact
            for name, fact in snapshot.facts.items()
        }
        return replace(snapshot, facts=facts)

    def new_blocked(
        self, scope: str, session: str, swarm_id: str, blocked: Sequence[tuple[str, int]]
    ) -> tuple[tuple[str, int], ...]:
        """Those that no summary for this Lead had. The one that is made now has them all."""
        key = (scope, session, swarm_id)
        with self._lock:
            up_to = self._blocked.get(key, 0)
            found = tuple(post for post in blocked if post[1] > up_to)
            if found:
                _keep(self._blocked, key, found[-1][1])
        return found

    def progress(
        self, scope: str, session: str, swarm_id: str, news: Callable[[int], tuple[str, int]]
    ) -> str | None:
        """The news of the Lanes since the last text of this kind for this Lead. `news` gets the number of the
        newest post in that one, and returns the new text with its own number."""
        key = (scope, session, swarm_id)
        text, newest = news(self._progress.get(key, 0))
        with self._lock:
            _keep(self._progress, key, newest)
        return text or None

    def said(self, scope: str, session: str, snapshot: SwarmSnapshot, summary: str) -> None:
        if _AGAIN not in summary:
            return
        key = (scope, session, snapshot.swarm.id)
        numbers = {(item.name, seq) for item in later_requests(snapshot) for seq in item.seqs}
        with self._lock:
            _keep(self._in_summary, key, self._in_summary.get(key, set()) | numbers)

    def new_calls(
        self,
        board: SwarmBoard,
        scope: str,
        session: str,
        in_answer: Collection[int],
        fits: Callable[[str], bool],
    ) -> str | None:
        """The calls to the Lead that no answer of this turn returned or named yet, or None.

        `in_answer` has the posts that this answer returns or names by itself.
        """
        swarm = board.get_active_swarm_for_lead(session)
        if swarm is None:
            return None
        key = (scope, session, swarm.id)
        before = self._told.get(key)
        if before is None:
            with self._lock:
                _keep(self._told, key, _Said(swarm.head_seq))
            return None

        def find(conn: sqlite3.Connection) -> list[int]:
            unread = unread_seqs(conn, swarm.id, COORDINATOR_NAME)
            return calls_among(
                conn, swarm.id, COORDINATOR_NAME, [seq for seq in unread if not before.knows(seq)]
            )

        calls = board.db.read(find)
        with self._lock:
            told = self._told.get(key, before)
            new = [seq for seq in calls if not told.knows(seq) and seq not in in_answer]
            note = _arrived(new) if new else None
            if note is not None and not fits(note):
                note = None
            said = {seq for seq in calls if seq in in_answer} | set(
                new[:MAX_NAMED] if note is not None else ()
            )
            _keep(self._told, key, told.plus(said, calls, swarm.head_seq))
        return note
