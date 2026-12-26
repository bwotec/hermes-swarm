"""Where the Group of a producer stands: its delivery, who judged it, and what is left to check.

`load_pieces` says the same of each producer of a Lane, for the sub-coordinator that leads them.

Everything comes from the store, so the answer is the same after a compaction, a stop or a restart. One
statement tells that a Member leads nobody; only a manager pays for the rest.
"""

from __future__ import annotations

import json
import sqlite3
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, replace
from functools import partial
from typing import Literal

from .board import _parse_member, _parse_message, _run_times
from .failures import RunFailure, stored_failure
from .models import COORDINATOR_NAME, MemberRecord, MessageRecord
from .projection import Question, load_questions, load_silent_end, opens_blocked
from .verdicts import (
    Delivery,
    DeliveryFacts,
    VerdictKind,
    opens_with_done,
    parse_accepts,
    parse_rejects,
    standing_rejects,
    tally_rejects,
)

CheckState = Literal[
    "later",  # a verifier before the first delivery
    "due",  # its manager can send it now
    "at_work",
    "blocked",  # it asked the Lead, and he did not answer yet
    "silent",  # it used its Runs without a verdict or findings
    "accepted",
    "rejected",
    "settled",  # a REJECT that the Lead accepted over
    "found",  # a scout that posted its findings
    "stopped",  # a scout that somebody stopped on purpose
    "ended",  # a scout that ended by itself without a `[done]`
]
_TRIES = 2  # Runs of one checker without a verdict or findings
# The seconds that a manager can outlive a Run that was cut with it. Hermes gives a task that it interrupts
# 120 to end, and looks every 30: `_STALL_GRACE_SECONDS` and `_STALE_CHECK_INTERVAL` in its background.py.
_CUT_WITHIN = 120 + 30


@dataclass(frozen=True, slots=True)
class Check:
    """Where one verifier or scout of a Group stands. Who is open, and who acts, is read from here only."""

    member: MemberRecord
    state: CheckState
    seq: int = 0  # the post that put it there: a verdict, findings, a question, or the ACCEPT of the Lead
    runs: int = 0  # of a verifier, those that began since the delivery


@dataclass(frozen=True, slots=True)
class LaneState:
    swarm_id: str
    manager: str
    led: tuple[MemberRecord, ...]  # without the retired ones
    checks: tuple[Check, ...] = ()  # one for each verifier and scout of `led`
    delivery: int | None = None  # its newest `[done]`
    delivered_at: int = 0
    changed: int = 0  # the newest post that changed something above
    answered_at: int = 0  # when the Lead last answered a checker that still has to go on
    capped: tuple[str, ...] = ()  # the criteria whose Reject cap this Run of the producer reached
    is_renewed: bool = False  # a later Run ended without a check: the older verdicts may be about other work
    works_again: bool = False  # so may the Run that is open now, which started no check yet

    def verifiers(self, *states: CheckState) -> list[Check]:
        return self._of("verifier", states)

    def scouts(self, *states: CheckState) -> list[Check]:
        return self._of("scout", states)

    def blocked(self) -> list[Check]:
        return [check for check in self.checks if check.state == "blocked"]

    def _of(self, role: str, states: tuple[CheckState, ...]) -> list[Check]:
        return [c for c in self.checks if c.member.role == role and (not states or c.state in states)]


def _judged(
    about: Delivery,
    *,
    verdicts: Sequence[MessageRecord],
    accepts: Sequence[int],
    facts: DeliveryFacts,
    led: Sequence[MemberRecord],
) -> dict[str, tuple[CheckState, int]]:
    """By verifier, its verdict that decides about this delivery, and the post that says so."""
    checkers = {m.name for m in led if m.role == "verifier"}
    judged: dict[str, tuple[CheckState, int]] = {}
    for verdict in verdicts:
        is_reject = bool(parse_rejects(verdict.text, roster=(about.producer,)))
        if not is_reject and not parse_accepts(verdict.text, roster=(about.producer,)):
            continue
        kind: VerdictKind = "rejected" if is_reject else "accepted"
        if verdict.author not in checkers or not facts.counts(kind, verdict, about):
            continue
        if not is_reject:
            judged.setdefault(verdict.author, ("accepted", verdict.seq))
        elif standing_rejects([verdict.seq], accepts):
            judged[verdict.author] = ("rejected", verdict.seq)
        else:
            judged[verdict.author] = ("settled", min(seq for seq in accepts if seq > verdict.seq))
    return judged


def load_lane(conn: sqlite3.Connection, swarm_id: str, manager: str) -> LaneState | None:
    """The Group of `manager`, or None when it leads nobody."""
    rows = conn.execute(
        "SELECT * FROM members WHERE swarm_id = ? AND manager = ? AND run_state != 'killed' ORDER BY rowid",
        (swarm_id, manager),
    ).fetchall()
    if not rows:
        return None
    led = tuple(map(_parse_member, rows))
    dones = [
        (int(row["seq"]), int(row["created_at"]))
        for row in conn.execute(
            "SELECT seq, created_at, text FROM messages WHERE swarm_id = ? AND author = ? AND kind = 'post' "
            "AND text LIKE '%[done]%' ORDER BY seq",
            (swarm_id, manager),
        )
        if opens_with_done(str(row["text"]))
    ]
    runs = _run_times(conn, swarm_id)
    questions = load_questions(conn, swarm_id, [m for m in led if m.role != "worker"], runs)
    ran = _scout_runs(conn, swarm_id, led)
    if not dones:
        checks = _checks(led, ran, questions, {}, {})
        return _lane(LaneState(swarm_id, manager, led, checks), questions)
    verdicts = [
        _parse_message(row)
        for row in conn.execute(
            "SELECT * FROM messages WHERE swarm_id = ?1 AND kind = 'post' "
            "AND (instr(text, 'ACCEPT @') OR instr(text, 'REJECT @')) AND author IN "
            "(SELECT name FROM members WHERE swarm_id = ?1 AND role = 'verifier') ORDER BY seq",
            (swarm_id,),
        )
        if manager in str(row["text"]) and opens_with_done(str(row["text"]))
    ]
    facts = DeliveryFacts({manager: dones}, runs)
    delivery, delivered_at = dones[-1]
    standing = Delivery(manager, delivery, delivered_at)
    accepts = [
        int(row["seq"])
        for row in conn.execute(
            "SELECT seq, text FROM messages WHERE swarm_id = ? AND kind = 'post' AND author = ? AND seq > ? "
            "AND instr(text, 'ACCEPT @')",
            (swarm_id, COORDINATOR_NAME, delivery),
        )
        if parse_accepts(str(row["text"]), roster=(manager,))
    ]
    judge = partial(_judged, verdicts=verdicts, accepts=accepts, facts=facts, led=led)
    judged = judge(standing)
    settled = max((seq for state, seq in judged.values() if state == "settled"), default=0)
    later = [run for run in runs.get(manager, ()) if run[0] > delivered_at]
    begun = _begun_now(conn, swarm_id, manager) if any(end is None for _, end in later) else None
    works_again = begun is not None and "verifier" not in begun
    if later and "rejected" not in {state for state, _ in judged.values()}:  # that one asks for a repair
        renewed = load_silent_end(conn, swarm_id, manager, delivered_at)
        if works_again and begun is not None and "scout" in begun:  # what it finds can change the work too
            renewed = begun["scout"]
        standing = replace(standing, renewed=renewed)
        judged = judge(standing)
    began = max((start for start, _ in runs.get(manager, ())), default=0)
    posted_at = {verdict.seq: verdict.created_at for verdict in verdicts}
    rounds = tally_rejects(verdicts, dict.fromkeys((v.author for v in verdicts), "verifier"), facts)
    since = {m.name: [start for start, _ in runs.get(m.name, ()) if start >= standing.at] for m in led}
    lane = LaneState(
        swarm_id,
        manager,
        led,
        _checks(led, ran, questions, judged, since),
        delivery,
        delivered_at,
        changed=settled,  # also when a later Run opened the checks again: until then it was rejected
        capped=tuple(
            r.key for r in rounds if r.producer == manager and r.capped and posted_at[r.seqs[-1]] >= began
        ),
        is_renewed=standing.renewed is not None,
        works_again=works_again,
    )
    return _lane(lane, questions)


def _lane(lane: LaneState, questions: Mapping[str, Question]) -> LaneState:
    """With what the checks and the answers of the Lead say about the whole."""
    answers = [question for question in questions.values() if not question.is_open]
    return replace(
        lane,
        changed=max(
            lane.changed, lane.delivery or 0, *(c.seq for c in lane.checks), *(q.answer for q in answers)
        ),
        answered_at=max((question.at for question in answers), default=0),
    )


def _checks(
    led: Sequence[MemberRecord],
    ran: Mapping[str, Sequence[_Run]],
    questions: Mapping[str, Question],
    judged: Mapping[str, tuple[CheckState, int]],
    since: Mapping[str, Sequence[int]],  # by Member, when its Runs since the delivery began; empty before it
) -> tuple[Check, ...]:
    def check(m: MemberRecord) -> Check:
        question = questions.get(m.name)
        runs = since.get(m.name, ())
        if m.name in judged:
            return Check(m, *judged[m.name], len(runs))
        if question is not None and question.is_open:
            return Check(m, "blocked", question.seq, len(runs))
        if m.role == "verifier" and not since:
            return Check(m, "later")
        if m.run_state == "running":
            return Check(m, "at_work", 0, len(runs))
        answered = question.at if question is not None else -1  # what it did before counts no more
        if m.role == "verifier":
            tries = sum(start >= answered for start in runs) if question and question.answer else len(runs)
            return Check(m, "due" if tries < _TRIES else "silent", 0, len(runs))
        return Check(m, *_scout_state(ran.get(m.name, ()), answered))

    return tuple(check(m) for m in led if m.role != "worker")


@dataclass(frozen=True, slots=True)
class _Run:
    start: int
    end_status: str | None
    was_stopped: bool  # on purpose, and not cut together with its manager
    findings: int = 0  # of a scout, the last `[done]` since it began


def _tries(runs: Iterable[_Run], since: int) -> int:
    """The Runs that began after `since`. An interrupted one is no try: somebody else ended it."""
    return sum(run.start > since and run.end_status != "interrupted" for run in runs)


def _scout_state(runs: Sequence[_Run], answered: int) -> tuple[CheckState, int]:
    """Of one that is not at work and waits for nobody. What it did before the last answer of the Lead
    counts no more, but that answer does not end a stop: only a new Run does."""
    last = runs[-1] if runs else None
    is_recent = last is not None and last.start > answered
    if last is not None and is_recent and last.findings:
        return "found", last.findings
    if last is not None and last.was_stopped:
        return "stopped", 0
    if last is not None and is_recent and last.end_status == "completed":
        return "ended", 0
    return ("due" if _tries(runs, answered) < _TRIES else "silent"), 0


def _scout_runs(
    conn: sqlite3.Connection, swarm_id: str, led: Sequence[MemberRecord]
) -> dict[str, list[_Run]]:
    """Of the scouts that are not at work. A verifier needs none of it: its missing verdict says enough."""
    names = [m.name for m in led if m.role == "scout" and m.run_state == "stopped"]
    if not names:
        return {}
    posts = [
        (str(row["author"]), int(row["seq"]), int(row["created_at"]))
        for row in conn.execute(
            "SELECT author, seq, created_at, text FROM messages WHERE swarm_id = ? AND kind = 'post' "
            "AND author IN (SELECT value FROM json_each(?)) AND text LIKE '%[done]%' ORDER BY seq",
            (swarm_id, json.dumps(names)),
        )
        if opens_with_done(str(row["text"]))
    ]

    def findings(name: str, start: int) -> int:
        return max((seq for author, seq, at in posts if author == name and at >= start), default=0)

    return {
        name: [replace(run, findings=findings(name, run.start)) for run in runs]
        for name, runs in _load_runs(conn, swarm_id, names).items()
    }


def _load_runs(conn: sqlite3.Connection, swarm_id: str, names: Sequence[str]) -> dict[str, list[_Run]]:
    """The Runs of these Members, oldest first, and which of them somebody stopped on purpose.

    That is each interrupted one that was not cut with the Run of the manager that started it. It was cut
    when the Board ended it for that, or when Hermes reported that this Run broke off too, soon enough.
    What the store cannot tell is a stop: the Lead then reads the name and decides.
    """
    runs: dict[str, list[_Run]] = {}
    for name, start, end_status, was_stopped in conn.execute(
        "SELECT r.member, r.started_at, r.end_status, r.end_status = 'interrupted' "
        "AND NOT EXISTS (SELECT 1 FROM audit_events e WHERE e.swarm_id = r.swarm_id AND e.at = r.ended_at "
        "AND e.action = 'run_stop' AND json_extract(e.detail_redacted_json, '$.run_id') = r.id "
        "AND json_extract(e.detail_redacted_json, '$.cut_with') IS NOT NULL) "
        "AND NOT EXISTS (SELECT 1 FROM audit_events s JOIN member_runs m "
        "ON m.id = json_extract(s.detail_redacted_json, '$.manager_run') WHERE s.swarm_id = r.swarm_id "
        "AND s.at = r.started_at AND s.action = 'run_start' "
        "AND json_extract(s.detail_redacted_json, '$.run_id') = r.id "
        "AND m.end_status IN ('interrupted', 'failed', 'stale') AND m.ended_at <= r.ended_at + ?) "
        "FROM member_runs r WHERE r.swarm_id = ? AND r.member IN (SELECT value FROM json_each(?)) "
        "ORDER BY r.id",
        (_CUT_WITHIN, swarm_id, json.dumps(names)),
    ):
        runs.setdefault(str(name), []).append(_Run(int(start), end_status, bool(was_stopped)))
    return runs


def _begun_now(conn: sqlite3.Connection, swarm_id: str, manager: str) -> dict[str, tuple[int, int]]:
    """By role, the last start that the open Run of `manager` made: the newest post then, and the time."""
    rows = conn.execute(
        "SELECT m.role, max(e.at), (SELECT coalesce(max(seq), 0) FROM messages WHERE swarm_id = ?1 "
        "AND created_at <= max(e.at)) FROM member_runs r JOIN audit_events e ON e.swarm_id = r.swarm_id "
        "AND e.at >= r.started_at AND e.action = 'run_start' "
        "AND json_extract(e.detail_redacted_json, '$.manager_run') = r.id "
        "JOIN members m ON m.swarm_id = r.swarm_id AND m.name = e.actor "
        "WHERE r.swarm_id = ?1 AND r.member = ?2 AND r.ended_at IS NULL GROUP BY m.role",
        (swarm_id, manager),
    )
    return {str(role): (int(seq), int(at)) for role, at, seq in rows}


@dataclass(frozen=True, slots=True)
class Piece:
    """One producer of a Lane, as its sub-coordinator sees it."""

    member: MemberRecord
    group: LaneState | None  # with its checkers; None when it leads nobody
    delivery: int | None  # its newest `[done]`
    changed: int  # the newest post that changed where it or its Group stands
    ended_at: int  # when its last Run ended, which can change that without a post
    blocked: int | None  # the post by which it or a checker asks the Lead, still without an answer
    question: Question | None  # its own, when that is its last post
    tries: int  # its Runs since its last delivery, question or answer, or all before the first
    failure: RunFailure | None  # why its last Run failed
    was_stopped: bool  # its last Run was stopped on purpose


def leads_a_lane(conn: sqlite3.Connection, swarm_id: str, manager: str) -> bool:
    """Whether a Member that leads a worker is a sub-coordinator, by the rule of `lane_leads`."""
    role = conn.execute(
        "SELECT role FROM members WHERE swarm_id = ? AND name = ?", (swarm_id, manager)
    ).fetchone()
    return role is not None and role[0] == "scout"


def load_pieces(conn: sqlite3.Connection, swarm_id: str, producers: Sequence[MemberRecord]) -> list[Piece]:
    names = json.dumps([m.name for m in producers])
    runs = _run_times(conn, swarm_id)
    marked: dict[str, int] = {}  # when it posted its last `[done]` or `[blocked]`
    dones: dict[str, int] = {}
    for row in conn.execute(
        "SELECT author, seq, created_at, text FROM messages WHERE swarm_id = ? AND kind = 'post' "
        "AND author IN (SELECT value FROM json_each(?)) ORDER BY seq",
        (swarm_id, names),
    ):
        author, text = str(row["author"]), str(row["text"])
        if is_done := opens_with_done(text):
            dones[author] = int(row["seq"])
        if is_done or opens_blocked(text):
            marked[author] = int(row["created_at"])
    failures = {
        str(row["actor"]): stored_failure(json.loads(row["detail_redacted_json"]))
        for row in conn.execute(
            "SELECT e.actor, e.detail_redacted_json FROM audit_events e JOIN member_runs r "
            "ON r.id = json_extract(e.detail_redacted_json, '$.run_id') AND r.end_status IN "
            "('failed', 'timeout') AND r.id = (SELECT MAX(id) FROM member_runs WHERE swarm_id = r.swarm_id "
            "AND member = r.member) WHERE e.swarm_id = ? AND e.action = 'run_stop' "
            "AND e.actor IN (SELECT value FROM json_each(?))",
            (swarm_id, names),
        )
    }
    ran = _load_runs(conn, swarm_id, [m.name for m in producers])
    questions = load_questions(conn, swarm_id, producers, runs)
    pieces: list[Piece] = []
    for member in producers:
        name = member.name
        group, question = load_lane(conn, swarm_id, name), questions.get(name)
        asking = [check.seq for check in group.blocked()] if group is not None else []
        if question is not None and question.is_open:
            asking = [question.seq]
        since = max(
            marked.get(name, -1),
            question.at if question is not None else -1,
            group.answered_at if group is not None else -1,
        )
        pieces.append(
            Piece(
                member,
                group,
                dones.get(name),
                max(
                    dones.get(name, 0),
                    group.changed if group is not None else 0,
                    max(question.seq, question.answer) if question is not None else 0,
                ),
                max((end or 0 for _, end in runs.get(name, ())), default=0),
                min(asking, default=None),
                question,
                _tries(ran.get(name, ()), since),
                failures.get(name),
                any(run.was_stopped for run in ran.get(name, ())[-1:]),
            )
        )
    return pieces


__all__ = ["Check", "CheckState", "LaneState", "Piece", "leads_a_lane", "load_lane", "load_pieces"]
