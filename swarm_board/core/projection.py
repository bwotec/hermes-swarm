"""Deterministic Overview projection and on-demand Stall detection (pure stdlib, read-only)."""

from __future__ import annotations

import json
import re
import sqlite3
from collections import Counter
from collections.abc import Callable, Collection, Iterable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from functools import lru_cache, partial
from itertools import pairwise
from pathlib import Path
from typing import Any, Literal, NamedTuple, cast

from .actions import ActionKind
from .advice import AskedAdvice, asked_advice
from .board import (
    LEAD_TURN_ACTION,
    MEMBER_DISPATCH_ACTION,
    SILENT_FLOOR_SECONDS,
    MemberDispatch,
    StallCause,
    _dones_in,
    _latest_member_dispatches,
    _latest_member_dispatches_from_events,
    _lead_told,
    _parse_lead_turn,
    _parse_member,
    _parse_message,
    _parse_plan_key_row,
    _parse_run,
    _parse_swarm,
    _run_times,
    has_run_to_wait_for,
    load_run_starters,
    waiting_managers,
)
from .db import SwarmDB
from .decisions import (
    DISCARD_CHOICE,
    OPTIONS_WISH,
    QUESTION_WISH,
    count_open_decisions,
    load_answers_after,
    load_waiting_decisions,
)
from .failures import FailureKind, RunFailure, stored_failure
from .kept_reads import KeptReads, KeptSwarm, KeptSwarms
from .lead_activity import LeadRecord, parse_lead_record
from .live_file import read_live
from .member_groups import MemberGroup, member_groups
from .mentions import _JS_WHITESPACE, _LEADING_MENTION_RE, parse_references
from .models import (
    CALL_NOTICE_ACTION,
    COORDINATOR_NAME,
    LEAD_ACTIVITY_ACTION,
    MAX_SEQ,
    TASK_COUNT_ACTION,
    AuditEventRecord,
    CursorRecord,
    MemberRecord,
    MemberRole,
    MemberRunRecord,
    MessageRecord,
    RunState,
    SwarmRecord,
    SwarmState,
    ThreadEventRecord,
)
from .open_requests import OpenRequests, asked_in, later_requests
from .plan_state import PlanKeyRow, owner_state
from .post_pictures import PostPicture, load_pictures
from .swarm_rows import SwarmRows, SwarmTexts, have_marks, read_texts
from .task_counts import read_counts
from .unread import (
    Slot,
    calls_in,
    load_calls,
    load_returned,
    load_slots,
    member_slots,
    parse_names,
    returned_in,
    unread_of,
)
from .verdicts import (
    Delivery,
    DeliveryFacts,
    RunTimes,
    VerdictKind,
    is_verdict,
    opens_with_done,
    parse_accepts,
    parse_rejects,
    standing_rejects,
)

DispatchState = Literal["reserved", "sent", "bound", "missing"]
OverviewStatus = Literal["done", "review", "working", "needs_attention", "idle", "queued"]
MemberState = Literal[
    "working",
    "waiting",
    "awaiting_verdict",
    "accepted",
    "done",
    "must_act",
    "queued",
    "retired",
    "lead",
    "interrupted",
]
StateReason = Literal["rejected", "stopped_without_done", "silent_run", "interrupted"]
StallReason = Literal[
    "unanswered_question",
    "ended_with_unread",
    "stopped_with_handoff",
    "run_unconfirmed",
    "no_activity",
    "unknown",
    "not_dispatched",
    "awaiting_decision",
]
OPERATOR_ACTOR = "operator"
OVERVIEW_STATUSES: tuple[OverviewStatus, ...] = (
    "done",
    "review",
    "working",
    "needs_attention",
    "idle",
    "queued",
)
DEFAULT_STALL_MINUTES = 10
LAST_POST_PREVIEW_CHARS = 120
BRIEF_TITLE_CHARS = 200
_LINE_BREAK_RE = re.compile(r"\r\n|\r|\n")
DONE_MARKER = "[done]"
CHECKPOINT_MARKER = "[checkpoint]"
_MARKER_TOKENS = "|".join(re.escape(m) for m in (DONE_MARKER, CHECKPOINT_MARKER))
BLOCKED_MARKER = "[blocked]"


def _opening_re(tokens: str) -> re.Pattern[str]:
    return re.compile(
        rf"[{_JS_WHITESPACE}]*"
        rf"(?P<wrap>\*\*|[*_`]|)(?P<marker>{tokens})(?P=wrap)"
        rf"(?![A-Za-z0-9*_`(\[])",
        re.IGNORECASE | re.ASCII,
    )


_OPENING_MARKER_RE = _opening_re(_MARKER_TOKENS)
_OPENING_BLOCKED_RE = _opening_re(re.escape(BLOCKED_MARKER))


@dataclass(frozen=True, slots=True)
class VerdictEvent:
    seq: int
    by: str
    producer: str
    kind: VerdictKind
    # The newest `[done]` of the producer that it decides about, 0 for none. Replay reads it.
    delivery: int = 0


@dataclass(frozen=True, slots=True)
class VerdictFact:
    kind: Literal["none", "accepted", "rejected"]
    seq: int | None
    by: tuple[str, ...]
    pending: tuple[str, ...]


class _Judged(NamedTuple):
    event: VerdictEvent
    post: MessageRecord


@dataclass(frozen=True, slots=True)
class MemberFacts:
    """Per-Member facts read from one snapshot; the inputs of the Overview rules."""

    latest_post: MessageRecord | None
    # Its `ended_with_unread` is the stored one without the posts that a continue answered.
    latest_finished_run: MemberRunRecord | None
    unread_mentions: int
    mentioned_after_latest_post: bool
    latest_run_started_at: int | None = None
    # The first unread post that can call for a continue; None when a continue answered all of them.
    first_unread_mention_seq: int | None = None
    dispatch: DispatchState | None = None
    unread_reject_seq: int | None = None
    verdict: VerdictFact | None = None
    # What calls a stopped Member by name after its `[done]` and is unread; the delivery stands. Filled
    # only with `include_requests`.
    later_requests: OpenRequests | None = None
    # The newest post of the Board when a continued Run ended that counts as a delivery without a `[done]`,
    # or when it began, if it only had the older `[done]` checked.
    result_seq: int | None = None
    had_checks: bool = False
    # Then the end of an earlier Run after the `[done]` that started none, as in `Delivery.renewed`.
    silent_end: tuple[int, int] | None = None

    @property
    def delivered_seq(self) -> int | None:
        """Where on the Board the delivery that stands was made; what is above it is about it."""
        if self.result_seq is not None:
            return self.result_seq
        post = self.latest_post
        return post.seq if post is not None and _current_marker(self, DONE_MARKER) else None

    @property
    def delivery(self) -> Delivery | None:
        """The delivery that stands. After a continued Run without a post, its latest post is the `[done]`."""
        post, run = self.latest_post, self.latest_finished_run
        if post is None or self.delivered_seq is None:
            return None
        renewed = None
        if self.had_checks:
            renewed = self.silent_end
        elif self.result_seq is not None and run is not None:
            renewed = (self.result_seq, max(run.started_at, run.ended_at or 0))
        return Delivery(post.author, post.seq, post.created_at, renewed)

    @property
    def done(self) -> bool:
        return self.unread_reject_seq is None and self.delivered_seq is not None

    @property
    def handoff_seq(self) -> int | None:
        return self.unread_reject_seq or self.first_unread_mention_seq


@dataclass(frozen=True, slots=True)
class FailedMember:
    """A stopped Member whose latest Run failed. A new Run, a retirement or the close ends this."""

    name: str
    subagent_id: str | None
    failure: RunFailure
    # The Member's own brief and its first unread post: what it needs to go on.
    assignment_seqs: tuple[int, ...]
    # The same and its own latest post: what a replacement needs.
    handover_seqs: tuple[int, ...]


@dataclass(frozen=True, slots=True)
class StallCandidate:
    """The one post that may explain a Stall without a proved cause. It proves nothing.

    `member` wrote the delivery, or has read the question.
    """

    kind: Literal["unread_delivery", "unanswered_question"]
    seq: int
    member: str


@dataclass(frozen=True, slots=True)
class SwarmSnapshot:
    """Everything the Overview and Stall rules read, taken from a single read snapshot."""

    swarm: SwarmRecord
    members: tuple[MemberRecord, ...]
    runs: tuple[MemberRunRecord, ...]
    cursors: tuple[CursorRecord, ...]
    messages: tuple[MessageRecord, ...]
    has_more: bool
    facts: Mapping[str, MemberFacts]
    last_activity_at: int
    audit_events: tuple[AuditEventRecord, ...] = ()
    # The newest count of each Plan task by its stable key; read together with the audit events.
    task_counts: Mapping[str, Mapping[str, Any]] = field(default_factory=dict)
    plan_keys: tuple[PlanKeyRow, ...] = ()
    thread_events: tuple[ThreadEventRecord, ...] = ()
    # Newest `lead_turn` row: the Lead was shown the Stall while Needs you was on.
    lead_turn_at: int | None = None
    lead_turn_cause: StallCause | None = None
    verdicts: tuple[VerdictEvent, ...] = ()
    # Open Decisions that wait for the operator. One that waits for the Lead, for its context or for its
    # check, is not among them.
    open_decisions: int = 0
    # Decisions whose answer post lies past the coordinator Cursor.
    unread_answers: tuple[int, ...] = ()
    # Those of them that the operator discarded.
    unread_discards: tuple[int, ...] = ()
    # Open Decisions whose request for context the Lead has neither read nor answered with a revision.
    unread_requests: tuple[int, ...] = ()
    # The same for a request for other options and for one with a question, which are not among those.
    unread_option_requests: tuple[int, ...] = ()
    unread_questions: tuple[int, ...] = ()
    # Open Decisions whose request for a check the Lead has neither read nor ended.
    unread_checks: tuple[int, ...] = ()
    # The first line of each Member's brief, by the seq of the brief post.
    brief_titles: Mapping[int, str] = field(default_factory=dict)
    # The pieces of work, from the briefs and the Plan. Filled only with `include_briefs`.
    groups: tuple[MemberGroup, ...] = ()
    failed_members: tuple[FailedMember, ...] = ()
    # Stopped Members that the Lead is not told to continue yet. Filled only by `hold_calls`.
    held: frozenset[str] = frozenset()
    # Author and number of each `[blocked]` post that this turn of the Lead tells. Filled only by the hook.
    blocked: tuple[tuple[str, int], ...] = ()
    # Only for a Stall whose reason is `unknown`; None while a Member runs, and without `include_requests`.
    stall_candidate: StallCandidate | None = None
    # How many posts each author wrote, briefs and system entries left out. Who never wrote may be missing.
    post_counts: Mapping[str, int] = field(default_factory=dict)
    # Of each Member that asked for advice. Filled only with `include_audit`.
    advice: Mapping[str, AskedAdvice] = field(default_factory=dict)
    # The newest dispatch of each Member that had one.
    dispatches: Mapping[str, MemberDispatch] = field(default_factory=dict)
    # When the host that runs the Members last started; None when unknown.
    host_started_at: int | None = None
    # Every picture that a post of this Swarm had, also one that is no longer kept.
    pictures: tuple[PostPicture, ...] = ()
    # What the Lead of an active Swarm did when it was last heard; None before its first turn.
    lead_record: LeadRecord | None = None
    # By Run, the Run of the manager that started it. Empty in a Swarm without a manager.
    run_starters: Mapping[int, int] = field(default_factory=dict)
    # The Members with a manager that are blocked and wait for the Lead, each with the number of its post.
    ask_lead: Mapping[str, int] = field(default_factory=dict)

    @property
    def waiting_managers(self) -> frozenset[str]:
        return waiting_managers(self.runs, self.run_starters)


@dataclass(frozen=True, slots=True)
class MemberOverview:
    """Derived status of one Member plus the rule that produced it."""

    name: str
    role: MemberRole
    run_state: RunState
    status: OverviewStatus
    rule: str
    unread_mentions: int
    last_post_seq: int | None
    # Live targets for a question, checkpoint or outstanding verdict.
    waiting_on: tuple[str, ...]
    # The first LAST_POST_PREVIEW_CHARS characters of this Member's latest Board post.
    last_post_preview: str | None
    # Start timestamp of the open Run; filled only under `run_unconfirmed`.
    run_open_since: int | None = None
    reason: StallReason | None = None
    evidence_seq: int | None = None
    next_actor: str | None = None
    state: MemberState = "queued"
    state_reason: StateReason | None = None
    verdict: VerdictFact | None = None
    # Whether its `[done]` ends "running" although the Run is open: in a lane, except for a manager that
    # acts now. No answer of the API has it.
    done_ends_running: bool = False
    # Who acts when this Member needs something: its manager while it is free to, otherwise the Lead. A Member
    # that is blocked asks the Lead.
    acting: str = COORDINATOR_NAME


@dataclass(frozen=True, slots=True)
class StallInfo:
    """On-demand Stall verdict for one Swarm at one instant."""

    stalled: bool
    reason: StallReason | None
    idle_seconds: int
    threshold_seconds: int
    last_activity_at: int
    evidence_seq: int | None = None
    next_actor: str | None = None
    needs_you: bool = False
    lead_turn_at: int | None = None
    lead_told: bool = False


@dataclass(frozen=True, slots=True)
class LastAction:
    """What a working Member last did and when; both None before the first step of its Run."""

    kind: ActionKind | None
    at: int | None


def confirmed_running(row: MemberOverview) -> bool:
    """Whether the row is a confirmed active Run: running, not `run_unconfirmed` and not interrupted.

    In a lane a `[done]` ends that too: an open Run after it waits for its siblings and shows no work. A
    manager that acts on its Members after its `[done]` is at work, until it is silent.
    """
    if row.done_ends_running and row.rule == "latest_post_done":
        return False
    return row.run_state == "running" and row.rule not in ("run_unconfirmed", "run_interrupted")


@contextmanager
def _read_transaction(conn: sqlite3.Connection) -> Iterator[None]:
    """Pin every query inside to one snapshot; always end the read transaction that was begun here."""
    joined = conn.in_transaction
    if not joined:
        conn.execute("BEGIN")
    try:
        yield
    finally:
        if not joined and conn.in_transaction:
            conn.execute("ROLLBACK")


def _select_messages(
    conn: sqlite3.Connection,
    swarm_id: str,
    *,
    tail: int | None,
    since: int | None,
) -> tuple[tuple[MessageRecord, ...], bool]:
    if tail is None:
        rows = conn.execute(
            "SELECT * FROM messages WHERE swarm_id = ? ORDER BY seq ASC", (swarm_id,)
        ).fetchall()
        return tuple(_parse_message(r) for r in rows), False
    if tail <= 0:
        return (), False
    if since is not None:
        rows = conn.execute(
            "SELECT * FROM messages WHERE swarm_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
            (swarm_id, since, tail + 1),
        ).fetchall()
        return tuple(_parse_message(r) for r in rows[:tail]), len(rows) > tail
    rows = conn.execute(
        "SELECT * FROM messages WHERE swarm_id = ? ORDER BY seq DESC LIMIT ?",
        (swarm_id, tail + 1),
    ).fetchall()
    return tuple(_parse_message(r) for r in reversed(rows[:tail])), len(rows) > tail


def _member_dispatch_state(
    member: MemberRecord,
    dispatch: MemberDispatch | None,
) -> DispatchState | None:
    if member.name == COORDINATOR_NAME:
        return None
    if member.subagent_id is not None:
        return "bound"
    if dispatch is None:
        return "reserved"
    return "sent" if dispatch.subagent_id is not None else "missing"


def _load_mention_facts(
    conn: sqlite3.Connection,
    swarm_id: str,
    slots: Mapping[str, Slot],
    inputs: _MemberFactInputs,
) -> tuple[dict[str, tuple[int, ...]], set[str]]:
    """The unread posts of every Member of `slots`, and those of them that a post calls after their own
    latest one, read or not. One pass over the posts gives both, because every poll of the pane asks for
    them."""
    cursors = {name: inputs.cursor_by_member.get(name, 0) for name in slots}
    latest = {name: inputs.latest_posts[name].seq for name in slots if name in inputs.latest_posts}
    after = min([*cursors.values(), *latest.values()], default=0)
    rows = inputs.rows
    if rows is None:
        calls, returned = tuple(load_calls(conn, swarm_id, slots, after)), load_returned(conn, swarm_id)
    else:
        calls = tuple(calls_in((post for post in rows.of("messages") if post["seq"] > after), slots))
        returned = returned_in(rows.of("read_receipts"))
    unread = unread_of(calls, cursors, returned)
    return (
        {name: tuple(post.seq for post in posts) for name, posts in unread.items()},
        {name for row, name, _ in calls if row["seq"] > latest.get(name, MAX_SEQ)},
    )


def _only_these(deliveries: Iterable[Delivery]) -> dict[str, list[tuple[int, int]]]:
    """The `[done]` of each delivery, which is all that the rule needs to judge that one."""
    return {d.producer: [(d.done_seq, d.done_at)] for d in deliveries}


def _load_decisive_posts(
    conn: sqlite3.Connection, swarm: SwarmRecord, after: int, known: SwarmRows | None
) -> list[tuple[MessageRecord, bool]]:
    """The posts above `after` with a REJECT, and those of the Lead with an ACCEPT, oldest first. Beside each,
    whether a verifier wrote it. From `known` when all rows of the Swarm were read already."""
    if known is not None:
        verifiers = {member["name"] for member in known.of("members") if member["role"] == "verifier"}

        def is_decisive(post: Mapping[str, Any]) -> bool:
            return after < post["seq"] <= swarm.head_seq and (
                "REJECT @" in post["text"]
                or (post["author"] == COORDINATOR_NAME and "ACCEPT @" in post["text"])
            )

        return [(post, post.author in verifiers) for post in known.records("messages", is_decisive)]
    rows = conn.execute(
        "SELECT *, author IN (SELECT name FROM members WHERE swarm_id = :sid AND role = 'verifier') "
        "AS by_verifier FROM messages WHERE swarm_id = :sid AND seq > :after AND seq <= :head "
        "AND (instr(text, 'REJECT @') > 0 OR (author = :lead AND instr(text, 'ACCEPT @') > 0)) ORDER BY seq",
        {"sid": swarm.id, "after": after, "head": swarm.head_seq, "lead": COORDINATOR_NAME},
    )
    return [(_parse_message(row), bool(row["by_verifier"])) for row in rows]


def _load_standing_rejects(  # noqa: PLR0913 - one loader for the row, the rules and the result of a continue
    conn: sqlite3.Connection,
    swarm: SwarmRecord,
    deliveries: Mapping[str, Delivery],
    *,
    until: Mapping[str, int] | None = None,
    unread: Mapping[str, Collection[int]] | None = None,
    inputs: _MemberFactInputs | None = None,
) -> dict[str, list[int]]:
    """The REJECTs of each delivery, oldest first, without those that the Lead settled or that judged another
    delivery.

    With `until`, only up to that seq, but settled by any later ACCEPT. With `unread`, only those among it,
    and also the REJECT line of somebody whose verdict does not count: it calls a stopped Member like one.
    `inputs` spares the reads that the caller has done.
    """
    if not deliveries:
        return {}
    known, run_times = (inputs.rows, inputs.run_times) if inputs is not None else (None, None)
    posts = _load_decisive_posts(conn, swarm, min(d.seq for d in deliveries.values()), known)
    if run_times is None:
        run_times = _run_times(conn, swarm.id) if any(by_verifier for _, by_verifier in posts) else {}
    facts = DeliveryFacts(_only_these(deliveries.values()), run_times)
    accepts: dict[str, list[int]] = {}
    rejects: dict[str, list[int]] = {}
    for post, by_verifier in posts:
        by_lead = post.author == COORDINATOR_NAME and post.kind == "post"
        is_judge = by_lead or is_verdict(post, {post.author: "verifier"} if by_verifier else {})
        targets = [
            n for n in post.mentions if n != post.author and n in deliveries and post.seq > deliveries[n].seq
        ]
        if by_lead:
            for name in parse_accepts(post.text, roster=targets):
                accepts.setdefault(name, []).append(post.seq)
        for name in dict.fromkeys(producer for producer, _ in parse_rejects(post.text, roster=targets)):
            if unread is not None and post.seq not in unread[name]:
                continue
            if until is not None and post.seq > until[name]:
                continue
            if facts.counts("rejected", post, deliveries[name]) if is_judge else unread is not None:
                rejects.setdefault(name, []).append(post.seq)
    standing = {name: standing_rejects(seqs, accepts.get(name, ())) for name, seqs in rejects.items()}
    return {name: seqs for name, seqs in standing.items() if seqs}


def _load_review_posts(conn: sqlite3.Connection, swarm: SwarmRecord) -> list[MessageRecord]:
    """The posts that `_fold_review_data` takes, oldest first."""
    rows = conn.execute(
        "SELECT * FROM messages WHERE swarm_id = :sid AND seq > 0 AND seq <= :head AND "
        "(kind = 'brief' OR author IN (SELECT name FROM members WHERE swarm_id = :sid AND role = 'verifier') "
        "OR (author = :lead AND (instr(text, 'ACCEPT @') OR instr(text, 'REJECT @')))) ORDER BY seq ASC",
        {"sid": swarm.id, "head": swarm.head_seq, "lead": COORDINATOR_NAME},
    )
    return [_parse_message(row) for row in rows]


def _review_posts(
    rows: SwarmRows, swarm: SwarmRecord, roles: Mapping[str, MemberRole]
) -> list[MessageRecord]:
    """The same posts from rows that were read already."""

    def is_review(post: Mapping[str, Any]) -> bool:
        return 0 < post["seq"] <= swarm.head_seq and (
            post["kind"] == "brief"
            or roles.get(post["author"]) == "verifier"
            or (
                post["author"] == COORDINATOR_NAME
                and ("ACCEPT @" in post["text"] or "REJECT @" in post["text"])
            )
        )

    return rows.records("messages", is_review)


@lru_cache(maxsize=2048)
def _verdicts_in(text: str, targets: tuple[str, ...]) -> tuple[frozenset[str], frozenset[str]]:
    """Whom of `targets` a post accepts and rejects. Kept, because a poll asks it for every review so far."""
    rejects = parse_rejects(text, roster=targets)
    return frozenset(parse_accepts(text, roster=targets)), frozenset(producer for producer, _ in rejects)


def _fold_review_data(
    posts: Iterable[MessageRecord], members: tuple[MemberRecord, ...], roles: Mapping[str, MemberRole]
) -> tuple[dict[str, set[str]], dict[str, list[_Judged]]]:
    """Fold the review history of a Swarm into verifier links and verdict events per Member."""
    brief_by_member = {m.name: m.brief_seq for m in members if m.name != COORDINATOR_NAME}
    links_by_member: dict[str, set[str]] = {name: set() for name in brief_by_member}
    events_by_member: dict[str, list[_Judged]] = {name: [] for name in brief_by_member}

    # A producer's own brief is not unread mail, but its co-recipients still link.
    for post in posts:
        targets = tuple(
            dict.fromkeys(
                name
                for name in post.mentions
                if name in brief_by_member and (post.seq == brief_by_member[name] or post.author != name)
            )
        )
        if not targets:
            continue
        if post.kind == "brief":
            for name in targets:
                links_by_member[name].update(post.mentions)
            continue
        if roles.get(post.author) == "verifier":
            for name in targets:
                links_by_member[name].add(post.author)
        if post.kind != "post" or not (post.author == COORDINATOR_NAME or is_verdict(post, roles)):
            continue
        accepted, rejected = _verdicts_in(post.text, targets)
        kinds: tuple[tuple[VerdictKind, frozenset[str]], ...] = (
            ("accepted", accepted),
            ("rejected", rejected),
        )
        for name in targets:
            events_by_member[name] += [
                _Judged(VerdictEvent(post.seq, post.author, name, kind), post)
                for kind, named in kinds
                if name in named
            ]

    for name, links in links_by_member.items():
        links.discard(name)
    return links_by_member, events_by_member


def _by_name(members: Iterable[MemberRecord]) -> dict[str, tuple[int, MemberRecord]]:
    """Each Member with its place in the roster."""
    return {m.name: (place, m) for place, m in enumerate(members)}


def _verdict_fact(
    roster: Mapping[str, tuple[int, MemberRecord]],
    links: set[str],
    judged: list[_Judged],
    facts: DeliveryFacts,
    delivery: Delivery,
) -> VerdictFact:
    current = [event for event, post in judged if facts.counts(event.kind, post, delivery)]
    authors = {event.by for event in current}
    # In the order of the roster, without a walk over all of it for each delivery.
    named = [m for _, m in sorted((roster[n] for n in authors | links if n in roster), key=lambda at: at[0])]
    by = tuple(m.name for m in named if m.name in authors)
    pending = tuple(
        m.name for m in named if m.role == "verifier" and m.run_state != "killed" and m.name not in authors
    )
    standing = standing_rejects(
        [event.seq for event in current if event.kind == "rejected"],
        [event.seq for event in current if event.kind == "accepted" and event.by == COORDINATOR_NAME],
    )
    if standing:
        return VerdictFact("rejected", standing[-1], by, pending)
    if current and not pending:
        return VerdictFact("accepted", current[-1].seq, by, pending)
    return VerdictFact("none", None, by, pending)


def _verifier_posts(conn: sqlite3.Connection, swarm_id: str, seqs: Iterable[int]) -> set[int]:
    rows = conn.execute(
        "SELECT seq FROM messages WHERE swarm_id = ? AND seq IN (SELECT value FROM json_each(?)) "
        "AND author IN (SELECT name FROM members WHERE swarm_id = ? AND role = 'verifier')",
        (swarm_id, json.dumps(sorted(seqs)), swarm_id),
    )
    return {int(row["seq"]) for row in rows}


def _advisories(verifier_posts: Iterable[int], verdict: VerdictFact | None) -> set[int]:
    """The posts of verifiers on one delivery that ask for nothing, because its verdicts accept it.

    One that came after the last verdict can still ask.
    """
    if verdict is None or verdict.kind != "accepted" or verdict.seq is None:
        return set()
    return {seq for seq in verifier_posts if seq <= verdict.seq}


def load_advisories(conn: sqlite3.Connection, swarm_id: str, member: str, seqs: Iterable[int]) -> set[int]:
    """Which of `seqs` are advisories on a delivery of `member`, each judged as the Board stood right before
    the next delivery."""
    posts = _verifier_posts(conn, swarm_id, seqs)
    if not posts:
        return posts
    swarm = _parse_swarm(conn.execute("SELECT * FROM swarms WHERE id = ?", (swarm_id,)).fetchone())
    members = tuple(
        _parse_member(row) for row in conn.execute("SELECT * FROM members WHERE swarm_id = ?", (swarm_id,))
    )
    roles = {m.name: m.role for m in members}
    rows = conn.execute(
        "SELECT seq, created_at, text FROM messages WHERE swarm_id = ? AND author = ? AND kind = 'post' "
        "AND text LIKE '%[done]%' ORDER BY seq",
        (swarm_id, member),
    )
    times = {
        int(row["seq"]): int(row["created_at"])
        for row in rows
        if opening_marker(str(row["text"])) == DONE_MARKER
    }
    facts = DeliveryFacts({member: tuple(times.items())}, _run_times(conn, swarm_id))
    roster = _by_name(members)
    found: set[int] = set()
    # Before the first delivery there is nothing to accept, so a post from there is never one.
    for delivery, following in pairwise([*times, swarm.head_seq + 1]):
        on_this = {seq for seq in posts if delivery < seq < following}
        if on_this:
            then = replace(swarm, head_seq=following - 1)
            links, events = _fold_review_data(_load_review_posts(conn, then), members, roles)
            done = Delivery(member, delivery, times[delivery])
            found |= _advisories(on_this, _verdict_fact(roster, links[member], events[member], facts, done))
    return found


def _drop_advisories(conn: sqlite3.Connection, swarm_id: str, facts: dict[str, MemberFacts]) -> None:
    """Take the advisories out of the requests after the latest delivery of each Member."""
    asked = {name: fact.later_requests for name, fact in facts.items() if fact.later_requests is not None}
    if not asked:
        return
    posts = _verifier_posts(conn, swarm_id, {seq for requests in asked.values() for seq in requests.seqs})
    for name, requests in asked.items():
        left = requests.without(_advisories(posts, facts[name].verdict))
        facts[name] = replace(facts[name], later_requests=left if left.by_name else None)


def _continued(runs: Sequence[MemberRunRecord]) -> set[str]:
    """Whose newest Run has ended and is not the first one."""
    count = Counter(run.member for run in runs)
    newest = {run.member: run for run in sorted(runs, key=lambda run: run.id)}
    return {name for name, run in newest.items() if count[name] > 1 and run.ended_at is not None}


# The newest post of the Board before each Run of `:times` and at its end, from the first post that is later,
# and whether that Run started a verifier. The History of the start says it, so it stays true when the Lead
# takes the verifier over, and one that the Lead continues does not count. A Swarm without a division has no
# such row, and the first two questions, which are asked once, spare it the search.
_AROUND_RUNS_SQL = (
    "SELECT key, coalesce((SELECT seq FROM messages WHERE swarm_id = :sid AND seq >= :first "
    "AND created_at >= json_extract(value, '$[0]') ORDER BY seq LIMIT 1), :head + 1) - 1, "
    "coalesce((SELECT seq FROM messages WHERE swarm_id = :sid AND seq >= :first "
    "AND created_at > json_extract(value, '$[1]') ORDER BY seq LIMIT 1), :head + 1) - 1, "
    "(EXISTS (SELECT 1 FROM members WHERE swarm_id = :sid AND manager IS NOT NULL) "
    "OR EXISTS (SELECT 1 FROM audit_events WHERE swarm_id = :sid AND action = 'swarm_start' "
    "AND at = (SELECT created_at FROM swarms WHERE id = :sid) "
    "AND json_extract(detail_redacted_json, '$.division') IS NOT NULL)) "
    "AND EXISTS (SELECT 1 FROM audit_events e JOIN members m ON m.swarm_id = e.swarm_id AND m.name = e.actor "
    "AND m.role = 'verifier' WHERE e.swarm_id = :sid AND e.action = 'run_start' "
    "AND e.at BETWEEN json_extract(value, '$[0]') AND json_extract(value, '$[1]') "
    "AND json_extract(e.detail_redacted_json, '$.manager_run') = json_extract(value, '$[2]')) "
    "FROM json_each(:times)"
)


def load_silent_end(
    conn: sqlite3.Connection, swarm_id: str, producer: str, done_at: int
) -> tuple[int, int] | None:
    """The end of the last Run after this `[done]` that completed and started no verifier: the newest post
    of the Board then, and the time. It may have changed the work, so an older ACCEPT is not about it."""
    row = conn.execute(
        "WITH silent AS (SELECT max(r.started_at, r.ended_at) AS at FROM member_runs r "
        "WHERE r.swarm_id = ?1 AND r.member = ?2 AND r.started_at > ?3 AND r.end_status = 'completed' "
        "AND NOT EXISTS (SELECT 1 FROM audit_events e JOIN members m ON m.swarm_id = e.swarm_id "
        "AND m.name = e.actor AND m.role = 'verifier' WHERE e.swarm_id = r.swarm_id "
        "AND e.action = 'run_start' AND e.at BETWEEN r.started_at AND max(r.started_at, r.ended_at) "
        "AND json_extract(e.detail_redacted_json, '$.manager_run') = r.id) ORDER BY r.id DESC LIMIT 1) "
        "SELECT (SELECT coalesce(max(seq), 0) FROM messages WHERE swarm_id = ?1 AND created_at <= at), at "
        "FROM silent",
        (swarm_id, producer, done_at),
    ).fetchone()
    return None if row is None else (int(row[0]), int(row[1]))


def _after_continues(  # noqa: PLR0913
    conn: sqlite3.Connection,
    swarm: SwarmRecord,
    members: Iterable[MemberRecord],
    facts: Mapping[str, MemberFacts],
    unread: Mapping[str, Sequence[int]],
    *,
    inputs: _MemberFactInputs,
) -> dict[str, MemberFacts]:
    """The facts of each of these continued Members that had delivered and whose newest Run completed.

    The call that continued it answered every older post, so only one from during the Run or later can still
    call. Without such a post, and when the Member wrote nothing after its `[done]`, the result that went to
    the Lead counts as a delivery. When that Run started checkers, the older `[done]`
    stands as if that Run had posted it: their verdicts are about it, and mail is mail after a delivery.
    A REJECT that stands keeps the facts as they are, and so does a Run that did not complete. The store
    keeps whole seconds: a post of the second of the start counts as later.
    """
    runs: dict[str, MemberRunRecord] = {}
    first = MAX_SEQ  # no delivery that counts here is older
    for m in members:
        fact = facts[m.name]
        run, post = fact.latest_finished_run, fact.latest_post
        if m.run_state not in ("stopped", "killed") or fact.delivered_seq is not None or post is None:
            continue
        if run is None or run.end_status != "completed":
            continue
        is_done = _has_marker(post, DONE_MARKER)
        if is_done or (unread[m.name] and m.run_state == "stopped"):
            runs[m.name] = run
            first = min(first, post.seq if is_done else 0)
    if not runs:
        return {}
    sid_from = {"sid": swarm.id, "first": first}
    times = {name: (run.started_at, max(run.started_at, run.ended_at or 0)) for name, run in runs.items()}
    done: dict[str, Delivery] = {}
    for row in conn.execute(
        "SELECT seq, author, text, created_at FROM messages WHERE swarm_id = :sid AND seq >= :first "
        "AND kind = 'post' AND author IN (SELECT value FROM json_each(:names)) AND text LIKE '%[done]%' "
        "ORDER BY seq",
        {**sid_from, "names": json.dumps(list(runs))},
    ):
        name, at = str(row["author"]), int(row["created_at"])
        if at < times[name][0] and opening_marker(row["text"]) == DONE_MARKER:
            done[name] = Delivery(name, int(row["seq"]), at)
    spans = json.dumps({name: (*times[name], runs[name].id) for name in done})
    around = {
        str(row[0]): (int(row[1]), int(row[2]), bool(row[3]))
        for row in conn.execute(_AROUND_RUNS_SQL, {**sid_from, "head": swarm.head_seq, "times": spans})
    }
    ends = {name: end for name, (_, end, _) in around.items()}
    rejected = _load_standing_rejects(conn, swarm, done, until=ends, inputs=inputs).keys()
    found: dict[str, MemberFacts] = {}
    for name in done.keys() - rejected:
        fact, run, (before, end, had_checks) = facts[name], runs[name], around[name]
        calls = [seq for seq in unread[name] if seq > before]
        left_unread = run.ended_with_unread and not had_checks and any(seq <= end for seq in calls)
        wrote_later = fact.latest_post is None or fact.latest_post.seq != done[name].done_seq
        found[name] = replace(
            fact,
            latest_finished_run=replace(run, ended_with_unread=left_unread),
            first_unread_mention_seq=calls[0] if calls else None,
            result_seq=None if left_unread or wrote_later else before if had_checks else end,
            had_checks=had_checks,
            silent_end=load_silent_end(conn, swarm.id, name, done[name].done_at) if had_checks else None,
        )
    return found


@dataclass(frozen=True, slots=True)
class _MemberFactInputs:
    cursor_by_member: Mapping[str, int]
    latest_posts: Mapping[str, MessageRecord]
    latest_finished: Mapping[str, MemberRunRecord]
    latest_start: Mapping[str, int]
    continued: Collection[str]  # see `_continued`
    dispatches: Mapping[str, MemberDispatch]
    run_times: RunTimes | None  # of every Member, or None when only some Runs were read
    include_verdicts: bool
    include_requests: bool
    rows: SwarmRows | None = None  # all rows of the Swarm, when they were read already


@dataclass(frozen=True, slots=True)
class _RuleFacts:
    """What the Overview rules read of some Members, before the verdicts."""

    facts: dict[str, MemberFacts]
    unread: Mapping[str, tuple[int, ...]]
    done_members: set[str]
    reject_after: Mapping[str, int]
    unread_rejects: Mapping[str, int]


def _load_rule_facts(
    conn: sqlite3.Connection,
    swarm: SwarmRecord,
    members: Sequence[MemberRecord],
    slots: Mapping[str, Slot],
    inputs: _MemberFactInputs,
) -> _RuleFacts:
    """The facts of `members`; `slots` has those of them whose mail counts."""
    unread, called_later = _load_mention_facts(conn, swarm.id, slots, inputs) if slots else ({}, set())
    unread = {m.name: unread.get(m.name, ()) for m in members}
    facts: dict[str, MemberFacts] = {}
    done_members: set[str] = set()
    reject_after: dict[str, int] = {}
    for m in members:
        facts[m.name] = MemberFacts(
            latest_post=inputs.latest_posts.get(m.name),
            latest_finished_run=inputs.latest_finished.get(m.name),
            unread_mentions=len(unread[m.name]),
            mentioned_after_latest_post=m.name in called_later,
            latest_run_started_at=inputs.latest_start.get(m.name),
            first_unread_mention_seq=unread[m.name][0] if unread[m.name] else None,
            dispatch=_member_dispatch_state(m, inputs.dispatches.get(m.name)),
        )
    continued = [m for m in members if m.name in inputs.continued]
    facts |= _after_continues(conn, swarm, continued, facts, unread, inputs=inputs)
    for m in members:
        delivered = facts[m.name].delivered_seq
        if delivered is not None:
            done_members.add(m.name)
            if m.run_state == "stopped" and unread[m.name]:
                reject_after[m.name] = max(unread[m.name][0], delivered + 1) - 1

    deliveries = {name: d for name in reject_after if (d := facts[name].delivery) is not None}
    standing = _load_standing_rejects(conn, swarm, deliveries, unread=unread, inputs=inputs)
    unread_rejects = {name: seqs[0] for name, seqs in standing.items()}
    for name, reject_seq in unread_rejects.items():
        facts[name] = replace(facts[name], unread_reject_seq=reject_seq)
    return _RuleFacts(facts, unread, done_members, reject_after, unread_rejects)


def _build_member_facts(
    conn: sqlite3.Connection,
    swarm: SwarmRecord,
    members: tuple[MemberRecord, ...],
    inputs: _MemberFactInputs,
    rows: SwarmRows,
) -> tuple[dict[str, MemberFacts], list[VerdictEvent]]:
    """Compute per-Member facts and Replay verdict events from the rows of the Swarm."""
    roles = {m.name: m.role for m in members}
    slots = member_slots([(m.name, m.brief_seq, m.created_at, m.killed_at) for m in members])
    read = _load_rule_facts(conn, swarm, members, slots, inputs)
    facts, unread, done_members = read.facts, read.unread, read.done_members
    if inputs.include_requests:
        after_delivery = {
            name: [seq for seq in unread[name] if seq > after]
            for name, after in read.reject_after.items()
            if name not in read.unread_rejects
        }
        for name, later in later_requests(conn, swarm.id, after_delivery, tuple(roles)).items():
            facts[name] = replace(facts[name], later_requests=later)

    links_by_member, events_by_member = _fold_review_data(_review_posts(rows, swarm, roles), members, roles)
    # Replay asks about every delivery, the rules only about the one that stands.
    if inputs.include_verdicts and any(events_by_member.values()):
        dones = _dones_in(post for post in rows.of("messages") if post["seq"] <= swarm.head_seq)
    else:
        dones = _only_these(d for fact in facts.values() if (d := fact.delivery) is not None)
    judged_by = DeliveryFacts(dones, inputs.run_times or {})
    roster = _by_name(members)
    verdicts: list[VerdictEvent] = []
    for m in members:
        if m.name == COORDINATOR_NAME:
            continue
        done = m.name in done_members
        if not (done or inputs.include_verdicts):
            continue
        links = links_by_member[m.name]
        judged = events_by_member[m.name]
        if inputs.include_verdicts:
            verdicts += [
                replace(event, delivery=judged_by.counted_for(event.kind, m.name, post))
                for event, post in judged
            ]
        delivery = facts[m.name].delivery
        if done and delivery is not None:
            unread_events = [e for e, _ in judged if e.seq in unread[m.name]]
            accepts = {e.seq for e in unread_events if e.kind == "accepted"}
            rejects = {e.seq for e in unread_events if e.kind == "rejected"}
            facts[m.name] = replace(
                facts[m.name],
                unread_mentions=facts[m.name].unread_mentions - len(accepts - rejects),
                verdict=_verdict_fact(roster, links, judged, judged_by, delivery),
            )
    _drop_advisories(conn, swarm.id, facts)
    return facts, verdicts


def _brief_title(text: str) -> str:
    """The first line of a brief that is not blank, cut at BRIEF_TITLE_CHARS and otherwise unchanged."""
    line = next((line for line in _LINE_BREAK_RE.split(text) if line.strip()), "")
    return line[:BRIEF_TITLE_CHARS]


def _briefs(rows: SwarmRows) -> dict[int, str]:
    brief_seqs = {member["brief_seq"] for member in rows.of("members")}
    return {post["seq"]: post["text"] for post in rows.of("messages") if post["seq"] in brief_seqs}


def _failed_members(
    rows: SwarmRows,
    swarm: SwarmRecord,
    members: tuple[MemberRecord, ...],
    facts: Mapping[str, MemberFacts],
) -> tuple[FailedMember, ...]:
    if swarm.state != "active":
        return ()
    failed = [
        (member, run)
        for member in members
        if member.run_state == "stopped"
        and (run := facts[member.name].latest_finished_run) is not None
        and run.ended_at is not None
        and run.end_status in ("failed", "stale")
    ]
    if not failed:
        return ()
    by_run: dict[int, RunFailure] = {}
    since = min(run.ended_at or 0 for _, run in failed)
    for row in rows.of("audit_events"):
        if row["action"] == "run_stop" and row["at"] >= since:
            detail = json.loads(row["detail_redacted_json"])
            by_run[detail.get("run_id")] = stored_failure(detail)
    found: list[FailedMember] = []
    for member, run in failed:
        fact = facts[member.name]
        assignment = {seq for seq in (member.brief_seq, fact.handoff_seq) if seq is not None}
        own_post = {fact.latest_post.seq} if fact.latest_post is not None else set()
        found.append(
            FailedMember(
                name=member.name,
                subagent_id=member.subagent_id,
                failure=by_run.get(run.id, RunFailure()),
                assignment_seqs=tuple(sorted(assignment)),
                handover_seqs=tuple(sorted(assignment | own_post)),
            )
        )
    return tuple(found)


def _load_stall_candidate(
    conn: sqlite3.Connection,
    swarm: SwarmRecord,
    members: tuple[MemberRecord, ...],
    inputs: _MemberFactInputs,
) -> StallCandidate | None:
    """The newest delivery that the Lead has not read, else the newest question read and not answered.

    A name that stands only in a verdict line of the question is not asked.
    """
    live, roster = [m.name for m in members if m.run_state != "killed"], [m.name for m in members]
    workers = [m for m in members if m.name != COORDINATOR_NAME]
    if swarm.state != "active" or any(m.run_state == "running" for m in workers):
        return None
    returned = load_returned(conn, swarm.id)

    def has_read(name: str, seq: int) -> bool:
        return seq <= inputs.cursor_by_member.get(name, 0) or returned.get((name, seq), 0) is None

    for row in conn.execute(
        "SELECT seq, author, text FROM messages WHERE swarm_id = ? AND kind = 'post' AND seq > ? "
        "AND (text LIKE '%[done]%' OR text LIKE '%[checkpoint]%') ORDER BY seq DESC",
        (swarm.id, inputs.cursor_by_member.get(COORDINATOR_NAME, 0)),
    ):
        seq, author = int(row["seq"]), str(row["author"])
        if author == COORDINATOR_NAME or author not in live or has_read(COORDINATOR_NAME, seq):
            continue
        if opening_marker(str(row["text"])) is not None:
            return StallCandidate("unread_delivery", seq, author)
    last_post = {name: post.seq for name, post in inputs.latest_posts.items()}
    for row in conn.execute(
        "SELECT seq, author, text, mentions_json, mention_all FROM messages "
        "WHERE swarm_id = ? AND kind = 'post' "
        "AND mentions_json != '[]' AND rtrim(text, char(9, 10, 13, 32)) LIKE '%?' ORDER BY seq DESC",
        (swarm.id,),
    ):
        seq = int(row["seq"])
        for name in asked_in(row, roster)[0]:
            is_asked = name in live and name != row["author"]
            if is_asked and has_read(name, seq) and last_post.get(name, 0) < seq:
                return StallCandidate("unanswered_question", seq, name)
    return None


def _authors(rows: SwarmRows) -> tuple[dict[str, MessageRecord], dict[str, int]]:
    """Each author's latest message of any kind and how many posts it wrote."""
    latest = {post["author"]: post["seq"] for post in rows.of("messages")}
    counts = dict.fromkeys(latest, 0)
    for post in rows.of("messages"):
        counts[post["author"]] += post["kind"] == "post"
    newest = set(latest.values())
    return {
        post.author: post for post in rows.records("messages", lambda post: post["seq"] in newest)
    }, counts


def _run_starters(rows: SwarmRows, members: Iterable[MemberRecord]) -> dict[int, int]:
    """`load_run_starters`, from the rows of the Swarm."""
    if all(member.manager is None for member in members):
        return {}
    started = (
        json.loads(row["detail_redacted_json"])
        for row in rows.of("audit_events")
        if row["action"] == "run_start"
    )
    return {int(run["run_id"]): int(by) for run in started if (by := run.get("manager_run")) is not None}


def _ask_lead(rows: SwarmRows, members: Iterable[MemberRecord], runs: RunTimes) -> dict[str, int]:
    """By Member that waits for the Lead, its question: `load_questions` from the rows of the Swarm."""
    led = [member for member in members if member.manager is not None]
    asked = questions_to_lead(rows.of("messages"), led, runs) if led else {}
    return {name: question.seq for name, question in asked.items() if question.is_open}


def _load_swarm_snapshot(  # noqa: PLR0913 - optional snapshot expansions keep the read API stable
    conn: sqlite3.Connection,
    swarm: SwarmRecord,
    rows: SwarmRows,
    *,
    tail: int | None,
    since: int | None,
    include_audit: bool = False,
    include_thread_times: bool = False,
    include_verdicts: bool = False,
    include_briefs: bool = False,
    include_requests: bool = False,
    include_pictures: bool = False,
) -> SwarmSnapshot:
    sid = swarm.id
    members: tuple[MemberRecord, ...] = tuple(
        sorted(rows.records("members"), key=lambda member: (member.created_at, member.name))
    )
    runs: tuple[MemberRunRecord, ...] = tuple(
        sorted(rows.records("member_runs"), key=lambda run: (run.started_at, run.id))
    )
    cursors: tuple[CursorRecord, ...] = tuple(rows.records("cursors"))
    latest_posts, post_counts = _authors(rows)
    latest_finished: dict[str, MemberRunRecord] = {}
    latest_start: dict[str, int] = {}
    run_times: dict[str, list[tuple[int, int | None]]] = {}
    for run in runs:
        run_times.setdefault(run.member, []).append((run.started_at, run.ended_at))
        latest_start[run.member] = max(run.started_at, latest_start.get(run.member, run.started_at))
        if run.ended_at is not None:
            prev = latest_finished.get(run.member)
            if prev is None or run.id > prev.id:
                latest_finished[run.member] = run
    history = rows.of("audit_events")
    audit_events: tuple[AuditEventRecord, ...] = ()
    task_counts: Mapping[str, Mapping[str, Any]] = {}
    if include_audit:
        hidden = (CALL_NOTICE_ACTION, LEAD_ACTIVITY_ACTION, TASK_COUNT_ACTION)
        audit_events = tuple(rows.records("audit_events", lambda row: row["action"] not in hidden))
        task_counts = read_counts(row for row in history if row["action"] == TASK_COUNT_ACTION)
    dispatches = _latest_member_dispatches_from_events(
        rows.records("audit_events", lambda row: row["action"] == MEMBER_DISPATCH_ACTION)
    )
    inputs = _MemberFactInputs(
        cursor_by_member={c.member: c.last_read_seq for c in cursors},
        latest_posts=latest_posts,
        latest_finished=latest_finished,
        latest_start=latest_start,
        continued=_continued(runs),
        dispatches=dispatches,
        run_times=run_times,
        include_verdicts=include_verdicts,
        include_requests=include_requests,
        rows=rows,
    )
    facts, verdicts = _build_member_facts(conn, swarm, members, inputs, rows)
    activity = [
        swarm.created_at,
        *(post["created_at"] for post in rows.of("messages")),
        *(run.ended_at for run in runs if run.ended_at is not None),
    ]
    lead_detail = next(
        (
            str(row["detail_redacted_json"])
            for row in history
            if row["action"] == LEAD_ACTIVITY_ACTION and row["at"] == swarm.created_at
        ),
        None,
    )
    lead_turns = [row for row in history if row["action"] == LEAD_TURN_ACTION]
    lead_turn_at, lead_turn_cause = _parse_lead_turn(
        max(lead_turns, key=lambda row: (row["at"], row["id"]), default=None)
    )
    messages, has_more = _select_messages(conn, sid, tail=tail, since=since)
    plan_keys: tuple[PlanKeyRow, ...] = ()
    thread_events: tuple[ThreadEventRecord, ...] = ()
    if include_thread_times:
        plan_keys = tuple(
            sorted((_parse_plan_key_row(row) for row in rows.of("plan_keys")), key=lambda key: key.position)
        )
        thread_events = tuple(rows.records("thread_events"))
    lead_cursor = next((c.last_read_seq for c in cursors if c.member == COORDINATOR_NAME), 0)
    # The Cursor alone decides here: an answer read by number above it still waits for the Lead.
    unread_answers = load_answers_after(conn, sid, lead_cursor)
    waiting = load_waiting_decisions(conn, sid)
    briefs = _briefs(rows) if include_briefs else {}
    unread_requests = [
        (d.n, d.context.wants) for d in waiting if d.context is not None and d.context.seq > lead_cursor
    ]
    return SwarmSnapshot(
        swarm=swarm,
        members=members,
        runs=runs,
        cursors=cursors,
        messages=messages,
        has_more=has_more,
        facts=facts,
        verdicts=tuple(sorted(verdicts, key=lambda event: event.seq)),
        last_activity_at=max(activity),
        audit_events=audit_events,
        dispatches=dispatches,
        task_counts=task_counts,
        plan_keys=plan_keys,
        thread_events=thread_events,
        lead_turn_at=lead_turn_at,
        lead_turn_cause=lead_turn_cause,
        open_decisions=count_open_decisions(conn, sid) - len(waiting),
        unread_answers=tuple(n for n, _ in unread_answers),
        unread_discards=tuple(n for n, choice in unread_answers if choice == DISCARD_CHOICE),
        unread_requests=tuple(
            n for n, wants in unread_requests if OPTIONS_WISH not in wants and QUESTION_WISH not in wants
        ),
        unread_option_requests=tuple(n for n, wants in unread_requests if OPTIONS_WISH in wants),
        unread_questions=tuple(n for n, wants in unread_requests if QUESTION_WISH in wants),
        unread_checks=tuple(d.n for d in waiting if d.check is not None and d.check.seq > lead_cursor),
        brief_titles={seq: _brief_title(text) for seq, text in briefs.items()},
        groups=(
            member_groups(members, {m.name: briefs.get(m.brief_seq or 0, "") for m in members}, swarm.plan)
            if include_briefs
            else ()
        ),
        post_counts=post_counts,
        advice=asked_advice(audit_events),
        failed_members=_failed_members(rows, swarm, members, facts),
        stall_candidate=_load_stall_candidate(conn, swarm, members, inputs) if include_requests else None,
        pictures=load_pictures(conn, sid) if include_pictures else (),
        lead_record=(
            parse_lead_record(lead_detail) if lead_detail is not None and swarm.state == "active" else None
        ),
        run_starters=_run_starters(rows, members),
        ask_lead=_ask_lead(rows, members, run_times),
    )


def load_snapshot(  # noqa: PLR0913 - optional snapshot expansions keep the read API stable
    conn: sqlite3.Connection,
    swarm_id: str,
    *,
    tail: int | None = 0,
    since: int | None = None,
    include_audit: bool = False,
    include_thread_times: bool = False,
    include_verdicts: bool = False,
    include_briefs: bool = False,
    include_requests: bool = False,
    include_pictures: bool = False,
) -> SwarmSnapshot | None:
    """Read one Swarm inside a single deferred read transaction (one consistent snapshot).

    `tail` is the newest-N message window (`None` = every message); `since` switches it to the
    oldest-N messages after that seq. `include_audit` adds the Swarm's History events;
    `include_thread_times` adds the Plan key store and the append-only transition events.
    `include_verdicts` adds Replay history across all rounds, independent of the message window.
    `include_briefs` adds the first line of every Member's brief and the Groups, independent of the message
    window.
    `include_requests` adds the requests after a delivery and the candidate of a Stall, which the pane
    does not show. `include_pictures` adds what the posts had for pictures, without their bytes.
    """
    is_short = not (include_audit or include_thread_times)
    with _read_transaction(conn):
        row = conn.execute("SELECT * FROM swarms WHERE id = ?", (swarm_id,)).fetchone()
        if row is None:
            return None
        return _load_swarm_snapshot(
            conn,
            _parse_swarm(row),
            SwarmRows(read_texts(conn, [swarm_id], is_short=is_short)[swarm_id]),
            tail=tail,
            since=since,
            include_audit=include_audit,
            include_thread_times=include_thread_times,
            include_verdicts=include_verdicts,
            include_briefs=include_briefs,
            include_requests=include_requests,
            include_pictures=include_pictures,
        )


def _select_swarms(conn: sqlite3.Connection, state: SwarmState | None, limit: int) -> list[sqlite3.Row]:
    """Newest first. The limit drops closed Swarms before active ones: one that still waits for the operator
    stays."""
    where, params = ("WHERE state = ?", [state]) if state is not None else ("", [])
    return conn.execute(
        f"SELECT * FROM (SELECT * FROM swarms {where}"
        " ORDER BY state = 'active' DESC, updated_at DESC, created_at DESC LIMIT ?)"
        " ORDER BY updated_at DESC, created_at DESC",
        [*params, limit],
    ).fetchall()


def read_snapshot(  # noqa: PLR0913 - optional snapshot expansions keep the read API stable
    db: SwarmDB,
    swarm_id: str,
    *,
    tail: int | None = 0,
    since: int | None = None,
    include_audit: bool = False,
    include_thread_times: bool = False,
    include_verdicts: bool = False,
    include_briefs: bool = False,
    include_requests: bool = False,
    include_pictures: bool = False,
) -> SwarmSnapshot | None:
    """Read one Swarm snapshot through the database's read-only connection."""
    snapshot = db.read(
        partial(
            load_snapshot,
            swarm_id=swarm_id,
            tail=tail,
            since=since,
            include_audit=include_audit,
            include_thread_times=include_thread_times,
            include_verdicts=include_verdicts,
            include_briefs=include_briefs,
            include_requests=include_requests,
            include_pictures=include_pictures,
        )
    )
    return None if snapshot is None else replace(snapshot, host_started_at=db.host_started_at())


# All that a pane shows of the Swarm that it has open.
_OPEN_SWARM = {
    "include_audit": True,
    "include_thread_times": True,
    "include_verdicts": True,
    "include_briefs": True,
    "include_pictures": True,
}


@dataclass(slots=True)
class _KeptLook:
    """One look at the store that derives only the Swarms whose rows are not those that `kept` has."""

    db: SwarmDB
    kept: KeptSwarms
    round_id: str | None  # the poll of a pane that asks; its other request may have compared the rows already
    is_open: bool = False  # for a pane that has this Swarm open, else for the list
    is_sure: bool = True  # False once a Swarm was taken as its round found it, without a new comparison

    def snapshots(self, conn: sqlite3.Connection, stored: Sequence[sqlite3.Row]) -> list[SwarmSnapshot]:
        """The snapshots of these rows of `swarms`, without the posts."""
        self.is_sure = True  # the look can begin again when the store is busy
        known = {row["id"]: self.kept.find(self.db, row["id"]) for row in stored}
        seen = {row["id"] for row in stored if self._is_of_round(known[row["id"]], row)}
        self.is_sure = not seen
        texts = read_texts(conn, [row["id"] for row in stored if row["id"] not in seen])
        return [self._derive(conn, row, known[row["id"]], texts.get(row["id"])) for row in stored]

    def _is_of_round(self, entry: KeptSwarm | None, row: sqlite3.Row) -> bool:
        return (
            entry is not None
            and self.round_id is not None
            and entry.round_id == self.round_id
            and self._serves(entry, row)
        )

    def _serves(self, entry: KeptSwarm, row: sqlite3.Row) -> bool:
        return entry.own_row == tuple(row) and (entry.rows is not None or not self.is_open)

    def _derive(
        self, conn: sqlite3.Connection, row: sqlite3.Row, entry: KeptSwarm | None, texts: SwarmTexts | None
    ) -> SwarmSnapshot:
        if entry is not None and (
            texts is None or (self._serves(entry, row) and have_marks(entry.marks, texts))
        ):
            found = replace(entry, round_id=self.round_id)
        else:
            assert texts is not None
            rows = SwarmRows(texts, entry.rows if entry is not None else None)
            is_open = self.is_open or (entry is not None and entry.rows is not None)
            asked = _OPEN_SWARM if is_open else {}
            snapshot = _load_swarm_snapshot(conn, _parse_swarm(row), rows, tail=0, since=None, **asked)
            found = KeptSwarm(tuple(row), rows.marks, snapshot, rows if is_open else None, self.round_id)
        self.kept.keep(self.db, row["id"], found, is_opened=self.is_open)
        return cast(SwarmSnapshot, found.snapshot)


def read_open_swarm(  # noqa: PLR0913 - one parameter for each of the query
    db: SwarmDB,
    swarm_id: str,
    kept: KeptReads,
    *,
    tail: int,
    since: int | None,
    include_pictures: bool,
    round_id: str | None = None,
) -> SwarmSnapshot | None:
    """The snapshot for a pane that polls this Swarm, with the posts of `tail` and `since`.

    With no write since the last read and no post newer than `since`, the store is not read at all.
    """
    name = partial(load_snapshot, swarm_id=swarm_id)
    look = _KeptLook(db, kept.swarms, round_id, is_open=True)

    def load(conn: sqlite3.Connection) -> SwarmSnapshot | None:
        with _read_transaction(conn):
            row = conn.execute("SELECT * FROM swarms WHERE id = ?", (swarm_id,)).fetchone()
            if row is None:
                return None
            messages, has_more = _select_messages(conn, swarm_id, tail=tail, since=since)
            return replace(look.snapshots(conn, [row])[0], messages=messages, has_more=has_more)

    snapshot = kept.find(db, name)
    if snapshot is None or since is None or since < snapshot.swarm.head_seq:
        snapshot, stamp = db.read_stamped(load)
        if snapshot is None:
            return None
        if look.is_sure:
            kept.keep(db, name, stamp, replace(snapshot, messages=(), has_more=False))
    pictures = snapshot.pictures if include_pictures else ()
    return replace(snapshot, pictures=pictures, host_started_at=db.host_started_at())


@dataclass(frozen=True, slots=True)
class MessagePage:
    """One backward page of Board posts plus the head/rev it was read against."""

    swarm: SwarmRecord
    messages: tuple[MessageRecord, ...]
    has_more: bool
    pictures: tuple[PostPicture, ...] = ()


def load_message_page(
    conn: sqlite3.Connection,
    swarm_id: str,
    *,
    before_seq: int | None,
    limit: int,
) -> MessagePage | None:
    """Read the `limit` posts before `before_seq` (newest page when None), oldest first, in one snapshot."""
    with _read_transaction(conn):
        row = conn.execute("SELECT * FROM swarms WHERE id = ?", (swarm_id,)).fetchone()
        if row is None:
            return None
        swarm = _parse_swarm(row)
        upper = before_seq if before_seq is not None else swarm.head_seq + 1
        rows = conn.execute(
            "SELECT * FROM messages WHERE swarm_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?",
            (swarm_id, upper, limit + 1),
        ).fetchall()
        return MessagePage(
            swarm=swarm,
            messages=tuple(_parse_message(r) for r in reversed(rows[:limit])),
            has_more=len(rows) > limit,
            pictures=load_pictures(conn, swarm_id),
        )


def read_message_page(
    db: SwarmDB,
    swarm_id: str,
    *,
    before_seq: int | None,
    limit: int,
) -> MessagePage | None:
    """Read one backward message page through the database's read-only connection."""
    return db.read(lambda conn: load_message_page(conn, swarm_id, before_seq=before_seq, limit=limit))


def read_snapshots(
    db: SwarmDB,
    *,
    state: SwarmState | None = None,
    limit: int = 100,
    kept: KeptReads | None = None,
    round_id: str | None = None,
) -> tuple[SwarmSnapshot, ...]:
    """Read many Swarms, newest first and without their posts; with `kept`, derive only those that changed."""
    kept = kept or KeptReads(limit=0)
    name = partial(read_snapshots, state=state, limit=limit)
    look = _KeptLook(db, kept.swarms, round_id)

    def load(conn: sqlite3.Connection) -> tuple[SwarmSnapshot, ...]:
        with _read_transaction(conn):
            return tuple(look.snapshots(conn, _select_swarms(conn, state, limit)))

    snapshots = kept.find(db, name)
    if snapshots is None:
        new, stamp = db.read_stamped(load)
        if look.is_sure:
            kept.keep(db, name, stamp, new)
        snapshots = new
    started = db.host_started_at()
    return tuple(replace(snapshot, host_started_at=started) for snapshot in snapshots)


def match_opening_marker(text: str) -> re.Match[str] | None:
    """The opening `[done]` or `[checkpoint]` of `text`, after the names it calls, or None."""
    return _OPENING_MARKER_RE.match(text, _after_mentions(text))


def _after_mentions(text: str) -> int:
    pos = 0
    while (mention := _LEADING_MENTION_RE.match(text, pos)) is not None:
        pos = mention.end()
    return pos


def opens_blocked(text: str) -> bool:
    """Whether `text` opens with `[blocked]`, by the rule of the other two. It changes no state."""
    return _OPENING_BLOCKED_RE.match(text, _after_mentions(text)) is not None


@dataclass(frozen=True, slots=True)
class Question:
    """The `[blocked]` post with which a Member asks the Lead, when it is the last post of that Member."""

    seq: int
    at: int  # when it was asked, or when the Lead last answered it: a later Run can have the answer
    is_open: bool = True
    answer: int = 0  # his last post that answers it; 0 when a new Run did


def questions_to_lead(
    posts: Iterable[sqlite3.Row | Mapping[str, Any]], led: Iterable[MemberRecord], runs: RunTimes
) -> dict[str, Question]:
    """By Member of `led`, its question to the Lead, open or answered.

    A later post of the Lead that calls the Member or its manager is his answer. So is a later Run of one of
    them, because the manager starts nobody that is blocked. A new delivery of its producer ends the question
    of a verifier, which checks that one anew and can ask again; nobody would ask a scout again.
    `posts` are the rows of `messages`, oldest first; those of other authors change nothing.
    """
    managers = {m.name: str(m.manager) for m in led if m.manager is not None}
    verifiers = {m.name for m in led if m.role == "verifier"}
    asked: dict[str, Question] = {}
    for post in posts:
        author, is_post = post["author"], post["kind"] == "post"
        if author in managers:
            asked.pop(author, None)
            if is_post and opens_blocked(post["text"]):
                asked[author] = Question(int(post["seq"]), int(post["created_at"]))
        if not asked or not is_post:
            continue
        if author == COORDINATOR_NAME:
            for name in _answered(
                post, asked, managers
            ):  # each time: the first can say that he looks into it
                asked[name] = Question(asked[name].seq, int(post["created_at"]), False, int(post["seq"]))
        elif any(managers[name] == author for name in asked) and opens_with_done(post["text"]):
            asked = {n: q for n, q in asked.items() if managers[n] != author or n not in verifiers}
    return {
        name: replace(question, is_open=False)
        if question.is_open
        and any(start > question.at for who in (name, managers[name]) for start, _ in runs.get(who, ()))
        else question
        for name, question in asked.items()
    }


def _answered(
    post: sqlite3.Row | Mapping[str, Any], asked: Iterable[str], managers: Mapping[str, str]
) -> list[str]:
    """Whom of `asked` this post of the Lead answers: who is called by its text and also by the Board. The
    Board alone calls the sub-coordinator too when the Lead writes to one of its Members. The text alone, read
    without the rest of the roster, takes the name of another Member for the beginning of these."""
    if post["mention_all"]:
        return list(asked)
    called = {*parse_references(post["text"], roster=(*managers, *managers.values())).members}
    called &= {*parse_names(post["mentions_json"])}
    return [name for name in asked if {name, managers[name]} & called]


def load_questions(
    conn: sqlite3.Connection, swarm_id: str, led: Collection[MemberRecord], runs: RunTimes
) -> dict[str, Question]:
    """The same from the store. One statement when nobody of `led` ever was blocked."""
    names = json.dumps([m.name for m in led])
    first = conn.execute(
        "SELECT MIN(seq) FROM messages WHERE swarm_id = ? AND kind = 'post' AND text LIKE '%[blocked]%' "
        "AND author IN (SELECT value FROM json_each(?))",
        (swarm_id, names),
    ).fetchone()[0]
    if first is None:
        return {}
    posts = conn.execute(
        "SELECT seq, author, kind, text, mentions_json, mention_all, created_at FROM messages "
        "WHERE swarm_id = ? AND seq >= ? ORDER BY seq",
        (swarm_id, first),
    )
    return questions_to_lead(posts, led, runs)


def load_blocked_posts(conn: sqlite3.Connection, swarm_id: str) -> tuple[tuple[str, int], ...]:
    """Author and number of each `[blocked]` post above the Cursor of the Lead, without those that call it."""
    rows = conn.execute(
        "SELECT author, seq, text, mentions_json FROM messages WHERE swarm_id = ?1 AND kind = 'post' "
        "AND author != ?2 AND mention_all = 0 AND text LIKE '%[blocked]%' AND seq > "
        "coalesce((SELECT last_read_seq FROM cursors WHERE swarm_id = ?1 AND member = ?2), 0) ORDER BY seq",
        (swarm_id, COORDINATOR_NAME),
    )
    return tuple(
        (str(row["author"]), int(row["seq"]))
        for row in rows
        if opens_blocked(str(row["text"])) and COORDINATOR_NAME not in parse_names(str(row["mentions_json"]))
    )


def opening_marker(text: str) -> str | None:
    """Return the lowercased opening `[done]` or `[checkpoint]` marker of `text`, or None."""
    match = match_opening_marker(text)
    return match.group("marker").lower() if match is not None else None


def _has_marker(post: MessageRecord | None, marker: str) -> bool:
    return post is not None and opening_marker(post.text) == marker


def _current_marker(facts: MemberFacts, marker: str) -> bool:
    """The latest post opens with `marker` and no Run of this Member started after it was posted.

    A marker belongs to the Run it was posted in: a `continue` that starts a newer Run makes it
    stale. Equal timestamps count as posted during that Run. A `brief` is an assignment written
    for another Member, so it never carries a marker of its author.
    """
    post = facts.latest_post
    if post is None or post.kind == "brief" or not _has_marker(post, marker):
        return False
    started = facts.latest_run_started_at
    return started is None or started <= post.created_at


@dataclass(frozen=True, slots=True)
class _RuleInput:
    member: MemberRecord
    facts: MemberFacts
    now: int
    question_threshold_s: int
    swarm_state: SwarmState
    open_run_started_at: int | None = None
    last_activity_at: int | None = None
    host_started_at: int | None = None
    lane_sign_at: int | None = None  # the newest sign of life of what this Run of a manager started


@dataclass(frozen=True, slots=True)
class _Clock:
    """The times by which the rules judge an open Run."""

    now: int
    stall_seconds: int
    host_started_at: int | None


def _known_start(started: int | None, now: int) -> int | None:
    """The host's start, unless it lies in the future: then a clock moved and it proves nothing."""
    return started if started is not None and started <= now else None


def _known_host_start(snapshot: SwarmSnapshot, now: int) -> int | None:
    return _known_start(snapshot.host_started_at, now)


def _run_cut(r: _RuleInput) -> bool:
    """Whether the host started after the last sign of life of this open Run.

    The times are whole seconds, so a sign in the second of the start is not before it. A Lead on the command
    line has its Members in its own process: a start of the gateway cuts none of them, and their next sign of
    life says so.
    """
    if (
        r.swarm_state != "active"
        or r.member.run_state != "running"
        or r.open_run_started_at is None
        or r.host_started_at is None
    ):
        return False
    post = r.facts.latest_post
    signs = (r.open_run_started_at, r.last_activity_at, post.created_at if post is not None else None)
    return all(at < r.host_started_at for at in signs if at is not None)


def _run_interrupted(r: _RuleInput) -> bool:
    return _run_cut(r) and r.now - (r.host_started_at or 0) < r.question_threshold_s


def silent_after_seconds(stall_seconds: int) -> int:
    """How long a Member with an open Run may give no sign of life before it is marked Stuck."""
    return max(SILENT_FLOOR_SECONDS, stall_seconds * 3 // 2)


def _run_unconfirmed(r: _RuleInput) -> bool:
    if r.member.run_state != "running" or r.open_run_started_at is None:
        return False
    if _run_cut(r):
        return True
    cutoff = r.now - silent_after_seconds(r.question_threshold_s)
    if r.open_run_started_at > cutoff:
        return False
    post = r.facts.latest_post
    signs = (post.created_at if post else None, r.last_activity_at, r.lane_sign_at)
    latest = max((at for at in signs if at is not None), default=None)
    return latest is None or latest < cutoff


def _unanswered_question(r: _RuleInput) -> bool:
    post = r.facts.latest_post
    return (
        post is not None
        and post.text.rstrip().endswith("?")
        and not r.facts.mentioned_after_latest_post
        and r.now - max(post.created_at, r.host_started_at or 0) >= r.question_threshold_s
    )


def _ended_with_unread(r: _RuleInput) -> bool:
    run = r.facts.latest_finished_run
    return r.facts.unread_reject_seq is not None or (run is not None and run.ended_with_unread)


# Evaluated top to bottom; the first match wins. `queued` / `awaiting_start` is the fallback.
OVERVIEW_RULES: tuple[tuple[OverviewStatus, str, Callable[[_RuleInput], bool]], ...] = (
    # The engine stores the Lead `running` for good; a closed or abandoned Swarm's Lead coordinates nothing.
    (
        "idle",
        "swarm_closed",
        lambda r: r.member.name == COORDINATOR_NAME and r.swarm_state != "active",
    ),
    ("done", "member_killed", lambda r: r.member.run_state == "killed"),
    ("done", "latest_post_done", lambda r: r.facts.done),
    (
        "review",
        "checkpoint_awaiting_review",
        lambda r: _current_marker(r.facts, CHECKPOINT_MARKER) and r.member.run_state == "stopped",
    ),
    # Calm for one Stall threshold after the start of the host; then the next rule asks for a check.
    ("idle", "run_interrupted", _run_interrupted),
    ("needs_attention", "run_unconfirmed", _run_unconfirmed),
    ("working", "run_active", lambda r: r.member.run_state == "running"),
    ("needs_attention", "ended_with_unread", _ended_with_unread),
    (
        "needs_attention",
        "stopped_with_unread_mentions",
        lambda r: r.member.run_state == "stopped" and r.facts.first_unread_mention_seq is not None,
    ),
    ("needs_attention", "unanswered_question", _unanswered_question),
    # Ran at least once and stopped without `[done]`: not the same as never having started.
    (
        "idle",
        "run_ended",
        lambda r: r.member.run_state == "stopped" and r.facts.latest_run_started_at is not None,
    ),
    ("needs_attention", "not_dispatched", lambda r: r.facts.dispatch == "missing"),
)
FALLBACK_RULE: tuple[OverviewStatus, str] = ("queued", "awaiting_start")


def _member_status(rule_input: _RuleInput) -> tuple[OverviewStatus, str]:
    for status, rule, matches in OVERVIEW_RULES:
        if matches(rule_input):
            return status, rule
    return FALLBACK_RULE


_RULE_STATES: dict[str, MemberState] = {
    "member_killed": "retired",
    "latest_post_done": "done",
    "checkpoint_awaiting_review": "waiting",
    "run_interrupted": "interrupted",
    "run_unconfirmed": "must_act",
    "run_active": "working",
    "ended_with_unread": "must_act",
    "stopped_with_unread_mentions": "must_act",
    "unanswered_question": "waiting",
    "run_ended": "must_act",
    "not_dispatched": "must_act",
    "awaiting_start": "queued",
}
# What a `must_act` state adds for the reader. No rule, Stall or count reads it.
_RULE_REASONS: dict[str, StateReason] = {
    "run_ended": "stopped_without_done",
    "run_unconfirmed": "silent_run",
}


def _member_state(
    member: MemberRecord, rule: str, facts: MemberFacts
) -> tuple[MemberState, StateReason | None]:
    if member.name == COORDINATOR_NAME:
        return "lead", None
    verdict = facts.verdict
    # A stopped producer's unread REJECT keeps its Stall rule; the state names the verdict.
    unread_reject = rule == "ended_with_unread" and facts.unread_reject_seq is not None
    if unread_reject and verdict is not None and verdict.kind == "rejected":
        return "must_act", "rejected"
    if rule == "latest_post_done" and verdict is not None:
        if verdict.kind == "rejected":
            return "must_act", "rejected"
        if member.role == "worker":
            return ("accepted" if verdict.kind == "accepted" else "awaiting_verdict"), None
    return _RULE_STATES[rule], _RULE_REASONS.get(rule)


def _waiting_on(
    state: MemberState,
    asker: str,
    facts: MemberFacts,
    killed: frozenset[str],
    acting: str,
) -> tuple[str, ...]:
    if state == "awaiting_verdict" and facts.verdict is not None:
        # A manager starts repairs but judges nothing, so without a verifier the Lead has the verdict.
        return facts.verdict.pending or (COORDINATOR_NAME,)
    if state != "waiting" or facts.latest_post is None:
        return ()
    targets = tuple(name for name in facts.latest_post.mentions if name != asker and name not in killed)
    return targets or (acting,)


def _attention_fields(
    status: OverviewStatus,
    rule: str,
    facts: MemberFacts,
    waiting_on: tuple[str, ...],
    acting: str,
) -> tuple[StallReason | None, int | None, str | None]:
    """Derive (reason, evidence_seq, next_actor) for a MemberOverview row."""
    if status != "needs_attention":
        return None, None, None
    if rule == "unanswered_question":
        post = facts.latest_post
        next_actor = waiting_on[0] if waiting_on else acting
        return "unanswered_question", post.seq if post is not None else None, next_actor
    by_rule: dict[str, tuple[StallReason, int | None]] = {
        "run_unconfirmed": ("run_unconfirmed", None),
        "ended_with_unread": ("ended_with_unread", facts.handoff_seq),
        "stopped_with_unread_mentions": ("stopped_with_handoff", facts.first_unread_mention_seq),
        "not_dispatched": ("not_dispatched", None),
    }
    reason, evidence_seq = by_rule.get(rule, ("unknown", None))
    return reason, evidence_seq, acting


_STALL_REASON_TIERS: tuple[tuple[StallReason, ...], ...] = (
    ("run_unconfirmed",),
    ("ended_with_unread", "stopped_with_handoff"),
    ("unanswered_question",),
    ("not_dispatched",),
)


def _stall_cause(
    workers: list[MemberOverview], open_decisions: int
) -> tuple[StallReason, int | None, str | None]:
    """Pick the Stall's (reason, evidence_seq, next_actor) from worker rows in tier then roster order."""
    for tier in _STALL_REASON_TIERS:
        for row in workers:
            if row.reason is not None and row.reason in tier:
                return row.reason, row.evidence_seq, row.next_actor
    # No row explains the Stall, so an open Decision does.
    if open_decisions:
        return "awaiting_decision", None, OPERATOR_ACTOR
    if all(row.status == "queued" for row in workers if row.status != "done"):
        return "no_activity", None, COORDINATOR_NAME
    return "unknown", None, COORDINATOR_NAME


def _newest_open_runs(runs: tuple[MemberRunRecord, ...]) -> dict[str, MemberRunRecord]:
    """Map each Member to its newest open Run (`ended_at is None`, highest `id`)."""
    newest: dict[str, MemberRunRecord] = {}
    for run in runs:
        if run.ended_at is None:
            prev = newest.get(run.member)
            if prev is None or run.id > prev.id:
                newest[run.member] = run
    return newest


def _lane_signs(
    runs: Iterable[MemberRunRecord], starters: Mapping[int, int], facts: Mapping[str, MemberFacts]
) -> dict[int, int]:
    """By Run of a manager, the newest sign of life of the Runs that it started, at every level below it: a
    start, a tool, a post or an end. A Run that the Lead started is no sign: no manager waits for it."""
    if not starters:
        return {}
    signs: dict[int, int] = {}
    seen: set[str] = set()
    # A Run starts after the one that started it, so from the newest back each level is whole before the next.
    for run in sorted(runs, key=lambda run: run.id, reverse=True):
        post = facts[run.member].latest_post if run.member not in seen else None
        seen.add(run.member)
        if (by := starters.get(run.id)) is None:
            continue
        own = (run.started_at, run.last_activity_at, run.ended_at, post.created_at if post else None)
        known = (*own, signs.get(run.id), signs.get(by))
        signs[by] = max(at for at in known if at is not None)
    return signs


def _rule_inputs(  # noqa: PLR0913 - the parts of one snapshot, which a write does not have as one
    state: SwarmState,
    members: Sequence[MemberRecord],
    runs: tuple[MemberRunRecord, ...],
    facts: Mapping[str, MemberFacts],
    starters: Mapping[int, int],
    *,
    at: _Clock,
) -> dict[str, _RuleInput]:
    open_runs = _newest_open_runs(runs)
    lane_signs = _lane_signs(runs, starters, facts)
    return {
        member.name: _RuleInput(
            member,
            facts[member.name],
            at.now,
            at.stall_seconds,
            state,
            run.started_at if (run := open_runs.get(member.name)) else None,
            run.last_activity_at if run else None,
            at.host_started_at,
            lane_signs.get(run.id) if run else None,
        )
        for member in members
    }


def _free_managers(inputs: Mapping[str, _RuleInput], runs: Iterable[MemberRunRecord]) -> frozenset[str]:
    """The managers that can act on their Members now: with an open Run, and with no open Run of a Member.

    One that posted its `[done]` still acts while its Run goes on. One that is silent or that a restart cut
    does not, also after its `[done]`: then the Lead acts, or a dead manager would hold its Members for good.
    """
    leads = {name: r.member.manager for name, r in inputs.items() if r.member.manager is not None}
    waits = {leads.get(run.member) for run in runs if run.ended_at is None}
    return frozenset(
        name for name in set(leads.values()) - waits if name in inputs and _run_active(inputs[name])
    )


def _run_active(r: _RuleInput) -> bool:
    return r.member.run_state == "running" and r.open_run_started_at is not None and not _run_unconfirmed(r)


def load_free_managers(
    conn: sqlite3.Connection, swarm: SwarmRecord, *, now: int, stall_minutes: int, host_started_at: int | None
) -> frozenset[str]:
    """`_free_managers` for a write, inside its lock, by the rules and the times of the Overview."""
    members = tuple(map(_parse_member, conn.execute("SELECT * FROM members WHERE swarm_id = ?", (swarm.id,))))
    if all(member.manager is None for member in members):
        return frozenset()
    runs = tuple(
        map(_parse_run, conn.execute("SELECT * FROM member_runs WHERE swarm_id = ? ORDER BY id", (swarm.id,)))
    )
    posts = {
        str(row["author"]): _parse_message(row)
        for row in conn.execute(
            "SELECT * FROM messages WHERE swarm_id = ?1 AND seq IN "
            "(SELECT MAX(seq) FROM messages WHERE swarm_id = ?1 GROUP BY author)",
            (swarm.id,),
        )
    }
    facts = {member.name: MemberFacts(posts.get(member.name), None, 0, False) for member in members}
    at = _Clock(now, stall_minutes * 60, _known_start(host_started_at, now))
    return _free_managers(
        _rule_inputs(swarm.state, members, runs, facts, load_run_starters(conn, swarm.id, members), at=at),
        runs,
    )


def derive_overview(
    snapshot: SwarmSnapshot,
    *,
    now: int,
    stall_minutes: int = DEFAULT_STALL_MINUTES,
) -> tuple[MemberOverview, ...]:
    """Derive each Member's status with its rule label (questions use the Stall threshold)."""
    at = _Clock(now, stall_minutes * 60, _known_host_start(snapshot, now))
    killed = frozenset(m.name for m in snapshot.members if m.run_state == "killed")
    managers = {m.manager for m in snapshot.members}
    inputs = _rule_inputs(
        snapshot.swarm.state, snapshot.members, snapshot.runs, snapshot.facts, snapshot.run_starters, at=at
    )
    free = _free_managers(inputs, snapshot.runs)
    rows: list[MemberOverview] = []
    for member in snapshot.members:
        rule_input = inputs[member.name]
        status, rule = _member_status(rule_input)
        facts, boss = rule_input.facts, member.manager
        is_led = boss is not None and boss in free and member.name not in snapshot.ask_lead
        acting = boss if boss is not None and is_led else COORDINATOR_NAME
        post = facts.latest_post
        state, state_reason = _member_state(member, rule, facts)
        if rule == "run_unconfirmed" and _run_cut(rule_input):
            state_reason = "interrupted"
        waiting_on = _waiting_on(state, member.name, facts, killed, acting)
        if waiting_on and state == "waiting" and member.name in snapshot.ask_lead:
            waiting_on = (COORDINATOR_NAME,)  # whoever else its text calls
        reason, evidence_seq, next_actor = _attention_fields(status, rule, facts, waiting_on, acting)
        rows.append(
            MemberOverview(
                name=member.name,
                role=member.role,
                run_state=member.run_state,
                status=status,
                rule=rule,
                unread_mentions=facts.unread_mentions,
                last_post_seq=post.seq if post is not None else None,
                waiting_on=waiting_on,
                state=state,
                state_reason=state_reason,
                verdict=facts.verdict,
                # `str` slices on code points, so a multibyte character is never split.
                last_post_preview=post.text[:LAST_POST_PREVIEW_CHARS] if post is not None else None,
                run_open_since=rule_input.open_run_started_at if rule == "run_unconfirmed" else None,
                reason=reason,
                evidence_seq=evidence_seq,
                next_actor=next_actor,
                done_ends_running=(boss is not None or member.name in managers) and member.name not in free,
                acting=acting,
            )
        )
    return tuple(rows)


def load_member_statuses(
    conn: sqlite3.Connection, swarm: SwarmRecord, names: Collection[str], *, now: int
) -> dict[str, OverviewStatus]:
    """The `derive_overview` status of each Member of `names` that is on the roster, from its own rows alone.

    A write calls this inside its lock, so it reads nothing of the other Members and only what the rules
    ask of these. The start of the host is unknown here.
    """
    return _load_own_statuses(conn, swarm, names, now)[0]


def load_owner_states(
    conn: sqlite3.Connection, swarm: SwarmRecord, names: Collection[str], *, now: int
) -> dict[str, str]:
    """The `owner_state` of each Member of `names` that is on the roster, read like `load_member_statuses`."""
    statuses, retired = _load_own_statuses(conn, swarm, names, now)
    states: dict[str, str] = dict(statuses)
    rejected = _load_standing_rejects(conn, swarm, {n: d for n, d in retired.items() if d is not None})
    for name, delivery in retired.items():
        verdict = None if delivery is None else "rejected" if name in rejected else "none"
        states[name] = owner_state(statuses[name], "retired", verdict)
    return states


def _load_own_statuses(
    conn: sqlite3.Connection, swarm: SwarmRecord, names: Collection[str], now: int
) -> tuple[dict[str, OverviewStatus], dict[str, Delivery | None]]:
    """The status of each Member, and for each retired one its delivery when that stands."""
    if not names:
        return {}, {}
    mine = {"sid": swarm.id, "names": json.dumps(sorted(names))}
    among = "IN (SELECT value FROM json_each(:names))"
    members = tuple(
        _parse_member(row)
        for row in conn.execute(f"SELECT * FROM members WHERE swarm_id = :sid AND name {among}", mine)
    )
    runs = tuple(
        _parse_run(row)
        for row in conn.execute(
            f"SELECT * FROM member_runs WHERE swarm_id = :sid AND member {among} ORDER BY id ASC", mine
        )
    )
    latest_posts = {
        str(row["author"]): _parse_message(row)
        for row in conn.execute(
            "SELECT * FROM messages WHERE swarm_id = :sid AND seq IN "
            f"(SELECT MAX(seq) FROM messages WHERE swarm_id = :sid AND author {among} GROUP BY author)",
            mine,
        )
    }
    latest_finished = {run.member: run for run in runs if run.ended_at is not None}
    # Mail and a dispatch decide nothing for a Member that runs, or that was retired with nothing left unread.
    left_unread = {name for name, run in latest_finished.items() if run.ended_with_unread}
    waiting = {
        m.name
        for m in members
        if m.run_state != "running" and (m.run_state != "killed" or m.name in left_unread)
    }
    slots: dict[str, Slot] = {}
    cursors: dict[str, int] = {}
    if waiting:
        slots = {name: slot for name, slot in load_slots(conn, swarm.id).items() if name in waiting}
        cursors = {
            str(row["member"]): int(row["last_read_seq"])
            for row in conn.execute(
                f"SELECT member, last_read_seq FROM cursors WHERE swarm_id = :sid AND member {among}", mine
            )
        }
    unbound = any(m.name in waiting and m.subagent_id is None for m in members)
    inputs = _MemberFactInputs(
        cursor_by_member=cursors,
        latest_posts=latest_posts,
        latest_finished=latest_finished,
        latest_start={run.member: run.started_at for run in sorted(runs, key=lambda run: run.started_at)},
        continued=_continued(runs),
        dispatches=_latest_member_dispatches(conn, swarm.id) if unbound else {},
        run_times=None,
        include_verdicts=False,
        include_requests=False,
    )
    facts = _load_rule_facts(conn, swarm, members, slots, inputs).facts
    open_runs = _newest_open_runs(runs)
    statuses: dict[str, OverviewStatus] = {}
    for member in members:
        run = open_runs.get(member.name)
        statuses[member.name], _ = _member_status(
            _RuleInput(
                member,
                facts[member.name],
                now,
                DEFAULT_STALL_MINUTES * 60,
                swarm.state,
                run.started_at if run else None,
                run.last_activity_at if run else None,
            )
        )
    retired: dict[str, Delivery | None] = {}
    for member in members:
        if member.run_state == "killed":
            retired[member.name] = facts[member.name].delivery
    return statuses, retired


def interrupted_members(rows: Sequence[MemberOverview]) -> tuple[str, ...]:
    """The Members whose open Run a restart of the host cut and that gave no sign of life since."""
    return tuple(row.name for row in rows if "interrupted" in (row.state, row.state_reason))


def undelivered_failures(snapshot: SwarmSnapshot) -> dict[str, FailureKind]:
    """Why the latest Run of a Member failed. A Run that posted its `[done]` first is left out: it stands."""
    return {
        item.name: item.failure.kind
        for item in snapshot.failed_members
        if not _current_marker(snapshot.facts[item.name], DONE_MARKER)
    }


def hold_calls(snapshot: SwarmSnapshot, *, now: int, stall_minutes: int) -> SwarmSnapshot:
    """The state for a text that tells the Lead to continue a Member, without those the host may still refuse.

    A Member that ended by itself can be continued once the host has cleaned up after it, and the stop is
    the first event that proves it. A stop that was lost holds nothing back after a later start of the host,
    in a Stall, or after the time that makes an open Run silent.
    """
    newest = {run.member: run for run in sorted(snapshot.runs, key=lambda run: run.id)}
    lost_before = max(
        now - silent_after_seconds(stall_minutes * 60) + 1, _known_host_start(snapshot, now) or 0
    )
    held = frozenset(
        member.name
        for member in snapshot.members
        if member.run_state == "stopped"
        and (run := newest.get(member.name)) is not None
        and run.awaits_stop
        and run.ended_at is not None
        and run.ended_at >= lost_before
    )
    if not held or detect_stall(snapshot, now=now, stall_minutes=stall_minutes).stalled:
        return snapshot
    failed = tuple(item for item in snapshot.failed_members if item.name not in held)
    return replace(snapshot, held=held, failed_members=failed)


def leave_to_managers(snapshot: SwarmSnapshot, *, now: int, stall_minutes: int) -> SwarmSnapshot:
    """The state for a text that asks the Lead to continue Members, without those that a free manager has."""
    if all(member.manager is None for member in snapshot.members):
        return snapshot
    rows = derive_overview(snapshot, now=now, stall_minutes=stall_minutes)
    left = frozenset(row.name for row in rows if row.acting != COORDINATOR_NAME)
    failed = tuple(item for item in snapshot.failed_members if item.name not in left)
    return replace(snapshot, held=snapshot.held | left, failed_members=failed)


def interrupted_for_lead(snapshot: SwarmSnapshot, rows: Sequence[MemberOverview]) -> tuple[str, ...]:
    """Whom the Lead continues after a restart. One that was cut with a manager above it is for that manager,
    also when the one between them had delivered and only waited for its checks."""
    cut = interrupted_members(rows)
    managers = {member.name: member.manager for member in snapshot.members}

    def is_below_a_cut_one(name: str) -> bool:
        above = managers.get(name)
        seen: set[str] = set()
        while above is not None and above not in seen:
            if above in cut:
                return True
            seen.add(above)
            above = managers.get(above)
        return False

    return tuple(name for name in cut if not is_below_a_cut_one(name))


def last_actions(snapshot: SwarmSnapshot, rows: tuple[MemberOverview, ...]) -> dict[str, LastAction]:
    """The last action of each row that is `working`, from its open Run. No other row has one."""
    open_runs = _newest_open_runs(snapshot.runs)
    return {
        row.name: LastAction(run.last_action_kind, run.last_activity_at)
        for row in rows
        if row.state == "working" and (run := open_runs.get(row.name)) is not None
    }


def live_actions(
    snapshot: SwarmSnapshot, rows: tuple[MemberOverview, ...], folder: Path, *, now: int
) -> dict[str, dict[str, dict[str, str | int]]]:
    """What the small files say of the open Runs, by Member. No state, Stall or count reads it.

    A silent Run names only a tool that still runs, because its last result is what it is silent since.
    """
    open_runs = _newest_open_runs(snapshot.runs)
    shown = {
        row.name: (open_runs[row.name], row.state == "working")
        for row in rows
        if row.name in open_runs and (row.state == "working" or row.state_reason == "silent_run")
    }
    if not shown:
        return {}
    ids = {run.id for run, _ in shown.values()}
    found = read_live(folder, snapshot.swarm.id, ids, now=now, host_started_at=snapshot.host_started_at)
    actions = {}
    for name, (run, is_working) in shown.items():
        live = found.get(run.id)
        if live is None:
            continue
        said: dict[str, dict[str, str | int]] = {}
        if is_working and live.done is not None and live.done.at >= (run.last_activity_at or 0):
            said["done"] = {"kind": live.done.kind, "at": live.done.at}
        if live.running is not None:
            said["running"] = {"kind": live.running.kind, "since": live.running.at}
        if said:
            actions[name] = said
    return actions


def detect_stall(
    snapshot: SwarmSnapshot,
    *,
    now: int,
    stall_minutes: int = DEFAULT_STALL_MINUTES,
    overview: tuple[MemberOverview, ...] | None = None,
) -> StallInfo:
    """Compute Stall on demand: active, unfinished work, nothing running, idle >= threshold."""
    rows = (
        overview if overview is not None else derive_overview(snapshot, now=now, stall_minutes=stall_minutes)
    )
    workers = [row for row in rows if row.name != COORDINATOR_NAME]
    threshold = stall_minutes * 60
    # Nobody could act while the host was off, so the wait counts from its start.
    idle = max(0, now - max(snapshot.last_activity_at, _known_host_start(snapshot, now) or 0))
    stalled = (
        snapshot.swarm.state == "active"
        and any(row.status != "done" for row in workers)
        and not any(confirmed_running(row) for row in workers)
        and idle >= threshold
    )
    reason: StallReason | None = None
    evidence_seq: int | None = None
    next_actor: str | None = None
    needs_you = False
    told = False
    if stalled:
        reason, evidence_seq, next_actor = _stall_cause(workers, snapshot.open_decisions)
        has_open_run = has_run_to_wait_for(snapshot.runs, snapshot.members)
        told = _lead_told(
            (snapshot.lead_turn_at, snapshot.lead_turn_cause),
            (reason, evidence_seq, next_actor),
            snapshot.last_activity_at,
            now,
            threshold,
        )
        needs_you = (not has_open_run and next_actor == COORDINATOR_NAME and reason != "unknown") and not told
    return StallInfo(
        stalled=stalled,
        reason=reason,
        idle_seconds=idle,
        threshold_seconds=threshold,
        last_activity_at=snapshot.last_activity_at,
        evidence_seq=evidence_seq,
        next_actor=next_actor,
        needs_you=needs_you,
        lead_told=told,
        lead_turn_at=snapshot.lead_turn_at,
    )


__all__ = [
    "DEFAULT_STALL_MINUTES",
    "OVERVIEW_STATUSES",
    "DispatchState",
    "FailedMember",
    "LastAction",
    "MemberFacts",
    "MemberOverview",
    "MessagePage",
    "OverviewStatus",
    "StallCandidate",
    "StallInfo",
    "StallReason",
    "SwarmSnapshot",
    "confirmed_running",
    "derive_overview",
    "detect_stall",
    "hold_calls",
    "interrupted_for_lead",
    "interrupted_members",
    "last_actions",
    "leave_to_managers",
    "live_actions",
    "load_blocked_posts",
    "load_free_managers",
    "load_member_statuses",
    "load_message_page",
    "load_owner_states",
    "load_snapshot",
    "opening_marker",
    "opens_blocked",
    "read_message_page",
    "read_open_swarm",
    "read_snapshot",
    "read_snapshots",
    "silent_after_seconds",
    "undelivered_failures",
]
