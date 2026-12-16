"""Deterministic Overview projection and on-demand Stall detection (pure stdlib, read-only)."""

from __future__ import annotations

import re
import sqlite3
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Literal

from .board import (
    MemberDispatch,
    _latest_member_dispatches,
    _latest_member_dispatches_from_events,
    _parse_audit,
    _parse_cursor,
    _parse_member,
    _parse_message,
    _parse_run,
    _parse_swarm,
)
from .db import SwarmDB
from .mentions import _JS_WHITESPACE, _LEADING_MENTION_RE
from .models import (
    COORDINATOR_NAME,
    AuditEventRecord,
    CursorRecord,
    MemberRecord,
    MemberRole,
    MemberRunRecord,
    MessageRecord,
    RunState,
    SwarmRecord,
    SwarmState,
)

DispatchState = Literal["reserved", "sent", "bound", "missing"]
OverviewStatus = Literal["done", "review", "working", "needs_attention", "idle", "queued"]
StallReason = Literal[
    "unanswered_question",
    "ended_with_unread",
    "stopped_with_handoff",
    "run_unconfirmed",
    "no_activity",
    "unknown",
    "not_dispatched",
]
OVERVIEW_STATUSES: tuple[OverviewStatus, ...] = (
    "done",
    "review",
    "working",
    "needs_attention",
    "idle",
    "queued",
)
DEFAULT_STALL_MINUTES = 10
_RUN_UNCONFIRMED_MULTIPLIER = 3
LAST_POST_PREVIEW_CHARS = 120
DONE_MARKER = "[done]"
CHECKPOINT_MARKER = "[checkpoint]"
_MARKER_TOKENS = "|".join(re.escape(m) for m in (DONE_MARKER, CHECKPOINT_MARKER))
_OPENING_MARKER_RE = re.compile(
    rf"[{_JS_WHITESPACE}]*"
    rf"(?P<wrap>\*\*|[*_`]|)(?P<marker>{_MARKER_TOKENS})(?P=wrap)"
    rf"(?![A-Za-z0-9*_`(\[])",
    re.IGNORECASE | re.ASCII,
)


@dataclass(frozen=True, slots=True)
class MemberFacts:
    """Per-Member facts read from one snapshot; the inputs of the Overview rules."""

    latest_post: MessageRecord | None
    latest_finished_run: MemberRunRecord | None
    unread_mentions: int
    mentioned_after_latest_post: bool
    latest_run_started_at: int | None = None
    first_unread_mention_seq: int | None = None
    dispatch: DispatchState | None = None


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
    # Who this Member waits on; filled only under `unanswered_question`.
    waiting_on: tuple[str, ...]
    # The first LAST_POST_PREVIEW_CHARS characters of this Member's latest Board post.
    last_post_preview: str | None
    # Start timestamp of the open Run; filled only under `run_unconfirmed`.
    run_open_since: int | None = None
    reason: StallReason | None = None
    evidence_seq: int | None = None
    next_actor: str | None = None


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


_MENTIONS_MEMBER_SQL = (
    "(mention_all = 1 OR EXISTS (SELECT 1 FROM json_each(messages.mentions_json) WHERE value = ?))"
)


def _mentions_after(
    conn: sqlite3.Connection, swarm_id: str, member: str, after_seq: int
) -> tuple[int, int | None]:
    """Count posts by others after `after_seq` mentioning `member` (direct or @all) and their first seq."""
    row = conn.execute(
        "SELECT COUNT(*), MIN(seq) FROM messages WHERE swarm_id = ? AND seq > ? AND author != ? AND "
        + _MENTIONS_MEMBER_SQL,
        (swarm_id, after_seq, member, member),
    ).fetchone()
    if row is None:
        return 0, None
    first_seq = int(row[1]) if row[1] is not None else None
    return int(row[0]), first_seq


@contextmanager
def _read_transaction(conn: sqlite3.Connection) -> Iterator[None]:
    """Pin every query inside to one snapshot; always end the read transaction."""
    conn.execute("BEGIN")
    try:
        yield
    finally:
        if conn.in_transaction:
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


def _load_swarm_snapshot(
    conn: sqlite3.Connection,
    swarm: SwarmRecord,
    *,
    tail: int | None,
    since: int | None,
    include_audit: bool = False,
) -> SwarmSnapshot:
    sid = swarm.id
    members = tuple(
        _parse_member(r)
        for r in conn.execute(
            "SELECT * FROM members WHERE swarm_id = ? ORDER BY created_at ASC, name ASC", (sid,)
        ).fetchall()
    )
    runs = tuple(
        _parse_run(r)
        for r in conn.execute(
            "SELECT * FROM member_runs WHERE swarm_id = ? ORDER BY started_at ASC, id ASC", (sid,)
        ).fetchall()
    )
    cursors = tuple(
        _parse_cursor(r)
        for r in conn.execute(
            "SELECT * FROM cursors WHERE swarm_id = ? ORDER BY member ASC", (sid,)
        ).fetchall()
    )
    latest_posts = {
        m.author: m
        for m in (
            _parse_message(r)
            for r in conn.execute(
                "SELECT * FROM messages WHERE swarm_id = ? AND seq IN "
                "(SELECT MAX(seq) FROM messages WHERE swarm_id = ? GROUP BY author)",
                (sid, sid),
            ).fetchall()
        )
    }
    latest_finished: dict[str, MemberRunRecord] = {}
    latest_start: dict[str, int] = {}
    for run in runs:
        latest_start[run.member] = max(run.started_at, latest_start.get(run.member, run.started_at))
        if run.ended_at is not None:
            prev = latest_finished.get(run.member)
            if prev is None or run.id > prev.id:
                latest_finished[run.member] = run
    audit_events: tuple[AuditEventRecord, ...] = ()
    if include_audit:
        audit_events = tuple(
            _parse_audit(r)
            for r in conn.execute(
                "SELECT * FROM audit_events WHERE swarm_id = ? ORDER BY id ASC", (sid,)
            ).fetchall()
        )
        dispatches = _latest_member_dispatches_from_events(audit_events)
    else:
        dispatches = _latest_member_dispatches(conn, sid)
    cursor_by_member = {c.member: c.last_read_seq for c in cursors}
    facts: dict[str, MemberFacts] = {}
    for m in members:
        post = latest_posts.get(m.name)
        unread_mentions, first_unread_seq = _mentions_after(
            conn, sid, m.name, cursor_by_member.get(m.name, 0)
        )
        mentioned_after = post is not None and _mentions_after(conn, sid, m.name, post.seq)[0] > 0
        facts[m.name] = MemberFacts(
            latest_post=post,
            latest_finished_run=latest_finished.get(m.name),
            unread_mentions=unread_mentions,
            mentioned_after_latest_post=mentioned_after,
            latest_run_started_at=latest_start.get(m.name),
            first_unread_mention_seq=first_unread_seq,
            dispatch=_member_dispatch_state(m, dispatches.get(m.name)),
        )
    activity_row = conn.execute(
        "SELECT (SELECT MAX(created_at) FROM messages WHERE swarm_id = ?), "
        "(SELECT MAX(ended_at) FROM member_runs WHERE swarm_id = ?)",
        (sid, sid),
    ).fetchone()
    activity = [swarm.created_at]
    if activity_row is not None:
        activity.extend(int(v) for v in activity_row if v is not None)
    messages, has_more = _select_messages(conn, sid, tail=tail, since=since)
    return SwarmSnapshot(
        swarm=swarm,
        members=members,
        runs=runs,
        cursors=cursors,
        messages=messages,
        has_more=has_more,
        facts=facts,
        last_activity_at=max(activity),
        audit_events=audit_events,
    )


def load_snapshot(
    conn: sqlite3.Connection,
    swarm_id: str,
    *,
    tail: int | None = 0,
    since: int | None = None,
    include_audit: bool = False,
) -> SwarmSnapshot | None:
    """Read one Swarm inside a single deferred read transaction (one consistent snapshot).

    `tail` is the newest-N message window (`None` = every message); `since` switches it to the
    oldest-N messages after that seq. `include_audit` adds the Swarm's History events.
    """
    with _read_transaction(conn):
        row = conn.execute("SELECT * FROM swarms WHERE id = ?", (swarm_id,)).fetchone()
        if row is None:
            return None
        return _load_swarm_snapshot(
            conn, _parse_swarm(row), tail=tail, since=since, include_audit=include_audit
        )


def load_snapshots(
    conn: sqlite3.Connection,
    *,
    state: SwarmState | None = None,
    limit: int = 100,
) -> tuple[SwarmSnapshot, ...]:
    """Read many Swarms (newest first, no messages) inside one deferred read transaction."""
    where, params = ("WHERE state = ?", [state]) if state is not None else ("", [])
    with _read_transaction(conn):
        rows = conn.execute(
            f"SELECT * FROM swarms {where} ORDER BY updated_at DESC, created_at DESC LIMIT ?",
            [*params, limit],
        ).fetchall()
        return tuple(_load_swarm_snapshot(conn, _parse_swarm(r), tail=0, since=None) for r in rows)


def read_snapshot(
    db: SwarmDB,
    swarm_id: str,
    *,
    tail: int | None = 0,
    since: int | None = None,
    include_audit: bool = False,
) -> SwarmSnapshot | None:
    """Read one Swarm snapshot through the database's read-only connection."""
    return db.read(
        lambda conn: load_snapshot(conn, swarm_id, tail=tail, since=since, include_audit=include_audit)
    )


@dataclass(frozen=True, slots=True)
class MessagePage:
    """One backward page of Board posts plus the head/rev it was read against."""

    swarm: SwarmRecord
    messages: tuple[MessageRecord, ...]
    has_more: bool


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
) -> tuple[SwarmSnapshot, ...]:
    """Read many Swarm snapshots through the database's read-only connection."""
    return db.read(lambda conn: load_snapshots(conn, state=state, limit=limit))


def opening_marker(text: str) -> str | None:
    """Return the lowercased opening `[done]` or `[checkpoint]` marker of `text`, or None."""
    pos = 0
    while (mention := _LEADING_MENTION_RE.match(text, pos)) is not None:
        pos = mention.end()
    match = _OPENING_MARKER_RE.match(text, pos)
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


def _run_unconfirmed(r: _RuleInput) -> bool:
    if r.member.run_state != "running" or r.open_run_started_at is None:
        return False
    cutoff = r.now - _RUN_UNCONFIRMED_MULTIPLIER * r.question_threshold_s
    if r.open_run_started_at > cutoff:
        return False
    post = r.facts.latest_post
    return post is None or post.created_at < cutoff


def _unanswered_question(r: _RuleInput) -> bool:
    post = r.facts.latest_post
    return (
        post is not None
        and post.text.rstrip().endswith("?")
        and not r.facts.mentioned_after_latest_post
        and r.now - post.created_at >= r.question_threshold_s
    )


def _ended_with_unread(r: _RuleInput) -> bool:
    run = r.facts.latest_finished_run
    return run is not None and run.ended_with_unread


# Evaluated top to bottom; the first match wins. `queued` / `awaiting_start` is the fallback.
OVERVIEW_RULES: tuple[tuple[OverviewStatus, str, Callable[[_RuleInput], bool]], ...] = (
    # The engine stores the Lead `running` for good; a closed or abandoned Swarm's Lead coordinates nothing.
    (
        "idle",
        "swarm_closed",
        lambda r: r.member.name == COORDINATOR_NAME and r.swarm_state != "active",
    ),
    ("done", "member_killed", lambda r: r.member.run_state == "killed"),
    ("done", "latest_post_done", lambda r: _current_marker(r.facts, DONE_MARKER)),
    (
        "review",
        "checkpoint_awaiting_review",
        lambda r: _current_marker(r.facts, CHECKPOINT_MARKER) and r.member.run_state == "stopped",
    ),
    ("needs_attention", "run_unconfirmed", _run_unconfirmed),
    ("working", "run_active", lambda r: r.member.run_state == "running"),
    ("needs_attention", "ended_with_unread", _ended_with_unread),
    (
        "needs_attention",
        "stopped_with_unread_mentions",
        lambda r: r.member.run_state == "stopped" and r.facts.unread_mentions > 0,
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


def _waiting_on(
    rule: str,
    asker: str,
    facts: MemberFacts,
    killed: frozenset[str],
) -> tuple[str, ...]:
    """The question's live non-asker Mentions in Mention order; the Lead when none remain."""
    if rule != "unanswered_question" or facts.latest_post is None:
        return ()
    targets = tuple(name for name in facts.latest_post.mentions if name != asker and name not in killed)
    return targets or (COORDINATOR_NAME,)


def _attention_fields(
    status: OverviewStatus,
    rule: str,
    facts: MemberFacts,
    waiting_on: tuple[str, ...],
) -> tuple[StallReason | None, int | None, str | None]:
    """Derive (reason, evidence_seq, next_actor) for a MemberOverview row."""
    if status != "needs_attention":
        return None, None, None
    if rule == "unanswered_question":
        post = facts.latest_post
        next_actor = waiting_on[0] if waiting_on else COORDINATOR_NAME
        return "unanswered_question", post.seq if post is not None else None, next_actor
    by_rule: dict[str, tuple[StallReason, int | None]] = {
        "run_unconfirmed": ("run_unconfirmed", None),
        "ended_with_unread": ("ended_with_unread", facts.first_unread_mention_seq),
        "stopped_with_unread_mentions": ("stopped_with_handoff", facts.first_unread_mention_seq),
        "not_dispatched": ("not_dispatched", None),
    }
    reason, evidence_seq = by_rule.get(rule, ("unknown", None))
    return reason, evidence_seq, COORDINATOR_NAME


_STALL_REASON_TIERS: tuple[tuple[StallReason, ...], ...] = (
    ("run_unconfirmed",),
    ("ended_with_unread", "stopped_with_handoff"),
    ("unanswered_question",),
    ("not_dispatched",),
)


def _stall_cause(workers: list[MemberOverview]) -> tuple[StallReason, int | None, str | None]:
    """Pick the Stall's (reason, evidence_seq, next_actor) from worker rows in tier then roster order."""
    for tier in _STALL_REASON_TIERS:
        for row in workers:
            if row.reason is not None and row.reason in tier:
                return row.reason, row.evidence_seq, row.next_actor
    if all(row.status == "queued" for row in workers if row.status != "done"):
        return "no_activity", None, COORDINATOR_NAME
    return "unknown", None, COORDINATOR_NAME


def _newest_open_run_starts(runs: tuple[MemberRunRecord, ...]) -> dict[str, int]:
    """Map each Member to the `started_at` of its newest open Run (`ended_at is None`, highest `id`)."""
    newest: dict[str, MemberRunRecord] = {}
    for run in runs:
        if run.ended_at is None:
            prev = newest.get(run.member)
            if prev is None or run.id > prev.id:
                newest[run.member] = run
    return {member: run.started_at for member, run in newest.items()}


def derive_overview(
    snapshot: SwarmSnapshot,
    *,
    now: int,
    stall_minutes: int = DEFAULT_STALL_MINUTES,
) -> tuple[MemberOverview, ...]:
    """Derive each Member's status with its rule label (questions use the Stall threshold)."""
    threshold = stall_minutes * 60
    open_run_starts = _newest_open_run_starts(snapshot.runs)
    killed = frozenset(m.name for m in snapshot.members if m.run_state == "killed")
    rows: list[MemberOverview] = []
    for member in snapshot.members:
        facts = snapshot.facts[member.name]
        open_run_started_at = open_run_starts.get(member.name)
        status, rule = _member_status(
            _RuleInput(member, facts, now, threshold, snapshot.swarm.state, open_run_started_at)
        )
        post = facts.latest_post
        waiting_on = _waiting_on(rule, member.name, facts, killed)
        reason, evidence_seq, next_actor = _attention_fields(status, rule, facts, waiting_on)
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
                # `str` slices on code points, so a multibyte character is never split.
                last_post_preview=post.text[:LAST_POST_PREVIEW_CHARS] if post is not None else None,
                run_open_since=open_run_started_at if rule == "run_unconfirmed" else None,
                reason=reason,
                evidence_seq=evidence_seq,
                next_actor=next_actor,
            )
        )
    return tuple(rows)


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
    idle = max(0, now - snapshot.last_activity_at)
    stalled = (
        snapshot.swarm.state == "active"
        and any(row.status != "done" for row in workers)
        and not any(row.run_state == "running" and row.rule != "run_unconfirmed" for row in workers)
        and idle >= threshold
    )
    if not stalled:
        return StallInfo(
            stalled=False,
            reason=None,
            idle_seconds=idle,
            threshold_seconds=threshold,
            last_activity_at=snapshot.last_activity_at,
            evidence_seq=None,
            next_actor=None,
            needs_you=False,
        )
    reason, evidence_seq, next_actor = _stall_cause(workers)
    has_open_run = any(run.ended_at is None for run in snapshot.runs)
    needs_you = not has_open_run and next_actor == COORDINATOR_NAME and reason != "unknown"
    return StallInfo(
        stalled=True,
        reason=reason,
        idle_seconds=idle,
        threshold_seconds=threshold,
        last_activity_at=snapshot.last_activity_at,
        evidence_seq=evidence_seq,
        next_actor=next_actor,
        needs_you=needs_you,
    )


__all__ = [
    "DEFAULT_STALL_MINUTES",
    "OVERVIEW_STATUSES",
    "DispatchState",
    "MemberFacts",
    "MemberOverview",
    "MessagePage",
    "OverviewStatus",
    "StallInfo",
    "StallReason",
    "SwarmSnapshot",
    "derive_overview",
    "detect_stall",
    "load_message_page",
    "load_snapshot",
    "load_snapshots",
    "opening_marker",
    "read_message_page",
    "read_snapshot",
    "read_snapshots",
]
