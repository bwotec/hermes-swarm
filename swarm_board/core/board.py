"""Durable Swarm Board domain operations over SQLite."""

from __future__ import annotations

import json
import re
import secrets
import sqlite3
import time
from collections import Counter
from collections.abc import Callable, Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any, Literal, NoReturn, TypeVar, cast

from .actions import ActionKind, stored_action_kind
from .db import JoinedDB, SwarmDB
from .decisions import (
    MAX_OPEN_DECISIONS,
    SWARM_CLOSED_REASON,
    AnswerBatch,
    AnswerItem,
    AnswerOutcome,
    AnswerResult,
    CheckItem,
    ContextItem,
    ContextRequest,
    DecisionAnswer,
    DecisionBody,
    DecisionCheck,
    DecisionRecord,
    ImageFile,
    answer_text,
    ask_text,
    check_text,
    context_text,
    count_open_decisions,
    dump_answer,
    dump_body,
    dump_requests,
    is_being_checked,
    is_classification,
    is_stored_check,
    is_stored_request,
    load_body,
    load_decision,
    load_decisions,
    load_replay,
    load_requests,
    make_answer,
    match_answer,
    match_check,
    merge_decision,
    past_request,
    require_number,
    store_images,
    validate_answers,
    validate_check_note,
    validate_checks,
    validate_context,
    validate_decision,
    validate_withdraw_reason,
)
from .division import CanLead, Division, LaneLead, at_work, divide, form_lanes, to_hand_back
from .failures import RunFailure
from .jobs import free_member_name, job_slug, member_job, next_member_name
from .member_groups import lane_leads
from .member_models import normalize_route_name
from .mentions import MAX_HANDLE_CHARS, ParsedReferences, parse_references
from .models import (
    CALL_NOTICE_ACTION,
    COORDINATOR_NAME,
    DEFAULT_MAX_LIVE_MEMBERS,
    DEFAULT_RETENTION_DAYS,
    LEAD_ACTIVITY_ACTION,
    MAX_POST_BYTES,
    MAX_READ_LIMIT,
    MAX_SEQ,
    SYSTEM_AUTHOR,
    TASK_COUNT_ACTION,
    VALID_END_STATUSES,
    VALID_MEMBER_ROLES,
    VALID_MESSAGE_KINDS,
    VALID_WORKSPACE_POLICIES,
    AuditEventRecord,
    AuthorizationError,
    CheckinRequest,
    ConflictError,
    CursorRecord,
    DBHealth,
    EndStatus,
    MemberRecord,
    MemberRole,
    MemberRunRecord,
    MemberSpec,
    MessageDraft,
    MessageKind,
    MessageRecord,
    NoSuchPostError,
    NotFoundError,
    PostResult,
    PostTooLongError,
    PruneResult,
    ReadQuery,
    ReadResult,
    RunBinding,
    RunState,
    SwarmRecord,
    SwarmSpec,
    SwarmState,
    UnknownNames,
    UnknownNamesError,
    ValidationError,
    WorkspacePolicy,
    first_of,
    post_label,
    validate_member_name,
    validate_plan,
    validate_post_text,
    validate_written_plan,
)
from .plan_state import (
    KeyedPlan,
    PlanKeyRow,
    match_plan_rows,
    plan_key_states,
    plan_transition_events,
    recorded_state,
    touched_threads,
)
from .plan_threads import place_in_threads
from .post_limit import refuse_flood
from .post_pictures import remove_pictures, store_picture
from .post_repeats import copy_warning, first_answer, keep_answer, validate_post_key
from .redact import _TRUNCATED_JSON, plan_audit_summary, serialize_audit_detail
from .run_worktree import RUN_WORKTREE_ACTION, RunWorktree
from .task_counts import keyed_tasks, store_count
from .unread import UnreadPost, load_calls, load_slots, load_unread
from .verdicts import (
    DeliveryFacts,
    RejectRound,
    cap_notice,
    is_verdict,
    opens_with_done,
    parse_accepts,
    parse_rejects,
    tally_rejects,
)
from .write_sets import check_disjoint, validate_write_set

T = TypeVar("T")


def _parse_swarm(row: sqlite3.Row) -> SwarmRecord:
    plan_raw = json.loads(str(row["plan_json"]))
    plan = plan_raw if isinstance(plan_raw, dict) else {}
    return SwarmRecord(
        id=str(row["id"]),
        title=str(row["title"]),
        goal=str(row["goal"]) if row["goal"] is not None else None,
        plan=plan,
        state=cast(SwarmState, str(row["state"])),
        lead_session_id=str(row["lead_session_id"]),
        lead_conversation_id=str(row["lead_conversation_id"]),
        surface=str(row["surface"]) if row["surface"] is not None else None,
        profile=str(row["profile"]),
        head_seq=int(row["head_seq"]),
        rev=int(row["rev"]),
        created_at=int(row["created_at"]),
        updated_at=int(row["updated_at"]),
        closed_at=int(row["closed_at"]) if row["closed_at"] is not None else None,
    )


def _parse_member(row: sqlite3.Row) -> MemberRecord:
    paths_raw = json.loads(str(row["owned_paths_json"]))
    owned_paths = tuple(str(p) for p in paths_raw) if isinstance(paths_raw, list) else ()
    return MemberRecord(
        swarm_id=str(row["swarm_id"]),
        name=str(row["name"]),
        role=cast(MemberRole, str(row["role"])),
        option_hint=str(row["option_hint"]) if row["option_hint"] is not None else None,
        workspace_policy=cast(WorkspacePolicy, str(row["workspace_policy"])),
        owned_paths=owned_paths,
        brief_seq=int(row["brief_seq"]) if row["brief_seq"] is not None else None,
        run_state=cast(RunState, str(row["run_state"])),
        subagent_id=str(row["subagent_id"]) if row["subagent_id"] is not None else None,
        child_session_id=str(row["child_session_id"]) if row["child_session_id"] is not None else None,
        killed_at=int(row["killed_at"]) if row["killed_at"] is not None else None,
        created_at=int(row["created_at"]),
        updated_at=int(row["updated_at"]),
        manager=str(row["manager"]) if row["manager"] is not None else None,
    )


# What an ended Run has in `summary_redacted` until the host's stop confirms it (ADR 0009).
_AWAITS_STOP = "awaits_stop"
# The least time without a sign of life that means something: above the 600 s that Hermes gives one command.
SILENT_FLOOR_SECONDS = 15 * 60


def _parse_run(row: sqlite3.Row) -> MemberRunRecord:
    return MemberRunRecord(
        id=int(row["id"]),
        swarm_id=str(row["swarm_id"]),
        member=str(row["member"]),
        subagent_id=str(row["subagent_id"]) if row["subagent_id"] is not None else None,
        child_session_id=str(row["child_session_id"]) if row["child_session_id"] is not None else None,
        delegation_id=str(row["delegation_id"]) if row["delegation_id"] is not None else None,
        started_at=int(row["started_at"]),
        ended_at=int(row["ended_at"]) if row["ended_at"] is not None else None,
        end_status=cast(EndStatus, str(row["end_status"])) if row["end_status"] is not None else None,
        ended_with_unread=bool(int(row["ended_with_unread"])),
        # The column never held a summary: an open Run has the kind of its last action there (ADR 0011).
        summary_redacted=None,
        requested_option=(str(row["requested_option"]) if row["requested_option"] is not None else None),
        last_activity_at=row["last_activity_at"],
        last_action_kind=stored_action_kind(row["summary_redacted"]),
        awaits_stop=row["ended_at"] is not None and row["summary_redacted"] == _AWAITS_STOP,
    )


def _parse_message(row: sqlite3.Row) -> MessageRecord:
    # One of them is empty in most posts, and the decoder costs more than the rest of the row.
    mentions_raw = [] if row["mentions_json"] == "[]" else json.loads(str(row["mentions_json"]))
    refs_raw = [] if row["refs_json"] == "[]" else json.loads(str(row["refs_json"]))
    mentions = tuple(str(m) for m in mentions_raw) if isinstance(mentions_raw, list) else ()
    refs = tuple(int(r) for r in refs_raw) if isinstance(refs_raw, list) else ()
    return MessageRecord(
        swarm_id=str(row["swarm_id"]),
        seq=int(row["seq"]),
        author=str(row["author"]),
        kind=cast(MessageKind, str(row["kind"])),
        text=str(row["text"]),
        mentions=mentions,
        mention_all=bool(int(row["mention_all"])),
        refs=refs,
        created_at=int(row["created_at"]),
    )


def _parse_cursor(row: sqlite3.Row) -> CursorRecord:
    return CursorRecord(
        swarm_id=str(row["swarm_id"]),
        member=str(row["member"]),
        last_read_seq=int(row["last_read_seq"]),
        updated_at=int(row["updated_at"]),
    )


# What only the match of a stop needs of a Check-in (ADR 0009). No reader of the History gets it.
_CHECKIN_FACTS = ("run_id", "process", "host_start")


def _parse_audit(row: sqlite3.Row) -> AuditEventRecord:
    detail_raw = json.loads(str(row["detail_redacted_json"]))
    action = str(row["action"])
    detail = detail_raw if isinstance(detail_raw, dict) else {}
    if action in (RUN_MODEL_ACTION, RUN_REQUEST_MODEL_ACTION, RUN_TURN_MODEL_ACTION):
        detail = _sanitize_model_audit_detail(detail)
    elif action == "checkin":
        detail = {key: value for key, value in detail.items() if key not in _CHECKIN_FACTS}
    return AuditEventRecord(
        id=int(row["id"]),
        swarm_id=str(row["swarm_id"]) if row["swarm_id"] is not None else None,
        at=int(row["at"]),
        actor=str(row["actor"]),
        action=action,
        detail=detail,
    )


def _require_non_empty(value: str, field: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValidationError(f"{field} must be a non-empty string")
    return value.strip()


class JobNamedMember(MemberSpec):
    """A request for a generated name, not an explicitly supplied handle."""


def name_wave(members: Sequence[MemberSpec], used: set[str]) -> tuple[MemberSpec, ...]:
    """Reserve explicit names first. Only the allocation inside the write is authoritative."""
    reserved = used | {m.name for m in members if not isinstance(m, JobNamedMember)}
    wave: list[MemberSpec] = []
    for member in members:
        if isinstance(member, JobNamedMember):
            slug = job_slug(member_job(member.role, option=member.option_hint))
            name = next_member_name(slug, reserved, role=member.role)
            reserved.add(name)
            wave.append(replace(member, name=name))
        else:
            wave.append(member)
    return tuple(wave)


_ROLE_STEP = "Use worker, verifier or scout."
_THREAD_STEP = "Give thread too, with the id or title of a Plan thread, or leave task out."


def _validate_member_names(members: Sequence[MemberSpec], roster: Mapping[str, MemberRecord]) -> None:
    """Refuse a name that a new Member cannot have, with one that it can have."""
    used = {*roster, *(m.name for m in members)}
    seen: set[str] = set()
    for spec in members:
        name = spec.name
        try:
            validate_member_name(name, allow_coordinator=False)
            if name in seen:
                raise ValidationError(f"Duplicate member name {name!r} in enlist request")
            if name in roster:
                if roster[name].run_state == "killed":
                    raise ConflictError(
                        f"Member name {name!r} was killed and cannot be recycled in this Swarm"
                    )
                raise ConflictError(f"Member {name!r} already exists in this Swarm")
        except (ValidationError, ConflictError) as exc:
            free = free_member_name(name, used, role=spec.role, option=spec.option_hint)
            exc.step = f"Use {free}, which is free."
            raise
        seen.add(name)


def _validate_member_specs(
    members: Sequence[MemberSpec], roster: Mapping[str, MemberRecord]
) -> list[MemberSpec]:
    _validate_member_names(members, roster)
    validated: list[MemberSpec] = []
    for spec in members:
        name = spec.name
        if spec.role not in VALID_MEMBER_ROLES or spec.role == "coordinator":
            raise ValidationError(f"Invalid enlisted member role {spec.role!r}", step=_ROLE_STEP)
        if spec.workspace_policy not in VALID_WORKSPACE_POLICIES:
            raise ValidationError(
                f"Invalid workspace_policy {spec.workspace_policy!r}", step="Use inherit, paths or worktree."
            )
        if spec.workspace_policy == "paths":
            validate_write_set(name, spec.owned_paths)
        if spec.brief is not None:
            try:
                validate_post_text(spec.brief)
            except PostTooLongError as exc:
                raise ValidationError(
                    f"The brief of @{name} has {exc.size} bytes, and a brief takes {MAX_POST_BYTES}",
                    step="Shorten it, and put the rest into the goal of its delegate_task or into posts.",
                ) from exc
            except ValidationError as exc:
                raise ValidationError(f"Invalid brief for member {name!r}: {exc}") from exc
        for field, value in (("thread", spec.thread), ("task", spec.task)):
            if value is not None and not value.strip():
                raise ValidationError(f"{field} for member {name!r} must be a non-empty string")
        if spec.task is not None and spec.thread is None:
            raise ValidationError(f"task for member {name!r} needs a thread", step=_THREAD_STEP)
        validated.append(spec)
    return validated


def _refuse_overlapping_write_sets(roster: Sequence[MemberRecord], new: Sequence[MemberSpec]) -> None:
    """ADR 0006: every Member not killed counts, since a stopped Member can be resumed."""
    kept = [m for m in roster if m.workspace_policy == "paths" and m.run_state != "killed"]
    added = [s for s in new if s.workspace_policy == "paths"]
    check_disjoint([*((m.name, m.owned_paths) for m in kept), *((s.name, s.owned_paths) for s in added)])


@dataclass(frozen=True, slots=True)
class _AuditEntry:
    swarm_id: str | None
    at: int
    actor: str
    action: str
    detail: Mapping[str, Any]


def _insert_audit(conn: sqlite3.Connection, entry: _AuditEntry) -> None:
    conn.execute(
        "INSERT INTO audit_events (swarm_id, at, actor, action, detail_redacted_json) VALUES (?, ?, ?, ?, ?)",
        (entry.swarm_id, entry.at, entry.actor, entry.action, serialize_audit_detail(entry.detail)),
    )


def _parse_plan_key_row(row: Any) -> PlanKeyRow:
    return PlanKeyRow(
        thread_key=str(row["thread_key"]),
        task_key=str(row["task_key"]),
        position=int(row["position"]),
        thread_identity=str(row["thread_identity"]),
        task_identity=str(row["task_identity"]),
        task_has_id=bool(row["task_has_id"]),
    )


def _load_plan_key_rows(conn: sqlite3.Connection, swarm_id: str) -> tuple[PlanKeyRow, ...]:
    rows = conn.execute(
        "SELECT thread_key, task_key, position, thread_identity, task_identity, task_has_id "
        "FROM plan_keys WHERE swarm_id = ? ORDER BY position ASC",
        (swarm_id,),
    ).fetchall()
    return tuple(_parse_plan_key_row(row) for row in rows)


def _write_plan_key_rows(
    conn: sqlite3.Connection, swarm_id: str, rows: Sequence[PlanKeyRow], stored: Sequence[PlanKeyRow] = ()
) -> None:
    """Replace the `stored` rows by `rows`; what is in both stays untouched."""
    kept = set(stored).intersection(rows)
    conn.executemany(
        "DELETE FROM plan_keys WHERE swarm_id = ? AND thread_key = ? AND task_key = ?",
        [(swarm_id, row.thread_key, row.task_key) for row in stored if row not in kept],
    )
    conn.executemany(
        "INSERT INTO plan_keys (swarm_id, thread_key, task_key, position, "
        "thread_identity, task_identity, task_has_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [
            (
                swarm_id,
                row.thread_key,
                row.task_key,
                row.position,
                row.thread_identity,
                row.task_identity,
                int(row.task_has_id),
            )
            for row in rows
            if row not in kept
        ],
    )


def _thread_times_enabled(conn: sqlite3.Connection, swarm_id: str) -> bool:
    row = conn.execute("SELECT thread_times_enabled FROM swarms WHERE id = ?", (swarm_id,)).fetchone()
    return row is not None and bool(row[0])


def _sync_plan_keys(
    conn: sqlite3.Connection,
    swarm_id: str,
    old_plan: Mapping[str, Any],
    new_plan: Mapping[str, Any],
) -> None:
    if not _thread_times_enabled(conn, swarm_id):
        return
    old_rows = _load_plan_key_rows(conn, swarm_id)
    new_rows = match_plan_rows(old_plan, old_rows, new_plan)
    _write_plan_key_rows(conn, swarm_id, new_rows, old_rows)


def _ensure_plan_keys(conn: sqlite3.Connection, swarm: SwarmRecord) -> None:
    existing = conn.execute("SELECT 1 FROM plan_keys WHERE swarm_id = ? LIMIT 1", (swarm.id,)).fetchone()
    if existing is not None:
        return
    rows = match_plan_rows({}, (), swarm.plan)
    if rows:
        _write_plan_key_rows(conn, swarm.id, rows)


@dataclass(frozen=True, slots=True)
class _PlanBefore:
    """What a write must know from before itself to record the transitions that it causes."""

    moved: frozenset[str]  # the Members whose state as an owner the write can change
    states: Mapping[str, str]  # of those that were on the roster
    plan: KeyedPlan | None = None  # None when the write leaves the Plan and its keys as they are


_NO_PLAN_BEFORE = _PlanBefore(frozenset(), {}, KeyedPlan({}, ()))


def _moved_by_post(author: str, text: str, called: Iterable[str]) -> set[str]:
    """Whom a post can move between queued, started and done: its author, whom it rejects by name, and whom
    the Lead accepts, because that settles a REJECT.

    Any other unread call changes only what a stopped Member waits for, and an ACCEPT of a verifier not even
    that.
    """
    called = tuple(called)
    accepted = parse_accepts(text, roster=called) if author == COORDINATOR_NAME else ()
    return {author, *accepted, *(producer for producer, _ in parse_rejects(text, roster=called))}


def _owner_states(
    conn: sqlite3.Connection, swarm: SwarmRecord, names: Collection[str], now: int
) -> Mapping[str, str]:
    # Local import avoids the board <-> projection import cycle at module load time.
    from .projection import load_owner_states  # noqa: PLC0415

    return load_owner_states(conn, swarm, names, now=now)


def _prepare_plan_states(
    conn: sqlite3.Connection,
    swarm: SwarmRecord,
    now: int,
    moved: Collection[str] = (),
    *,
    plan_changes: bool = False,
) -> _PlanBefore | None:
    """Read, before a write, the state of each Member that it can move; None when no times are kept."""
    if not _thread_times_enabled(conn, swarm.id):
        return None
    _ensure_plan_keys(conn, swarm)
    return _PlanBefore(
        frozenset(moved),
        _owner_states(conn, swarm, moved, now),
        KeyedPlan(swarm.plan, _load_plan_key_rows(conn, swarm.id)) if plan_changes else None,
    )


def _event_history(
    conn: sqlite3.Connection, swarm_id: str, threads: Collection[str]
) -> dict[tuple[str, str], tuple[bool, str | None]]:
    rows = conn.execute(
        "SELECT thread_key, task_key, kind FROM thread_events WHERE swarm_id = ? "
        "AND thread_key IN (SELECT value FROM json_each(?)) ORDER BY id ASC",
        (swarm_id, json.dumps(sorted(threads))),
    ).fetchall()
    history: dict[tuple[str, str], tuple[bool, str | None]] = {}
    for row in rows:
        key = (str(row["thread_key"]), str(row["task_key"]))
        has_start, _ = history.get(key, (False, None))
        kind = str(row["kind"])
        history[key] = (has_start or kind == "start", kind)
    return history


def _record_plan_events(
    conn: sqlite3.Connection, swarm_id: str, now: int, before: _PlanBefore | None
) -> None:
    """Append the transitions this write caused, inside the caller's write transaction.

    Both sides are derived at `now`, so a state that changed by time or by a read alone leaves no event.
    """
    if before is None:
        return
    swarm = _load_swarm_or_raise(conn, swarm_id)
    statuses = _owner_states(conn, swarm, before.moved, now)
    moved = {
        name
        for name, status in statuses.items()
        if name not in before.states or recorded_state(before.states[name]) != recorded_state(status)
    }
    if not moved and before.plan is None:
        return
    after = KeyedPlan(swarm.plan, _load_plan_key_rows(conn, swarm_id))
    earlier = before.plan or after
    touched = touched_threads(earlier, after, moved)
    others = _owner_states(conn, swarm, set().union(*touched.values()) - before.moved, now)
    prev_states = plan_key_states(earlier.plan, earlier.rows, {**others, **before.states}, threads=touched)
    post_states = plan_key_states(after.plan, after.rows, {**others, **statuses}, threads=touched)
    changed = {key: state for key, state in post_states.items() if prev_states.get(key) != state}
    if not changed:
        return
    history = _event_history(conn, swarm_id, {thread_key for thread_key, _ in changed})
    for key, post_state in changed.items():
        has_start, last_kind = history.get(key, (False, None))
        for kind in plan_transition_events(
            prev_states.get(key), post_state, has_start=has_start, last_kind=last_kind
        ):
            conn.execute(
                "INSERT INTO thread_events (swarm_id, thread_key, task_key, kind, at) VALUES (?, ?, ?, ?, ?)",
                (swarm_id, key[0], key[1], kind, now),
            )


def _place_enlisted_in_threads(
    conn: sqlite3.Connection, swarm: SwarmRecord, specs: Sequence[MemberSpec], revision: _AuditEntry
) -> dict[str, Any] | None:
    """Place each threaded Member by Plan identity and record it as a Plan revision, in the caller's tx."""
    member_names = tuple(
        str(row["name"])
        for row in conn.execute("SELECT name FROM members WHERE swarm_id = ?", (swarm.id,)).fetchall()
    )
    placements = [(s.name, s.thread, s.task or s.name) for s in specs if s.thread is not None]
    placed = place_in_threads(swarm.plan, placements, member_names=member_names)
    if placed is None:
        return None
    clean_plan = validate_plan(placed)
    conn.execute(
        "UPDATE swarms SET plan_json = ? WHERE id = ?",
        (json.dumps(clean_plan, ensure_ascii=False, separators=(",", ":")), swarm.id),
    )
    _insert_audit(conn, replace(revision, detail=plan_audit_summary(clean_plan)))
    return clean_plan


def _load_swarm_or_raise(
    conn: sqlite3.Connection,
    swarm_id: str,
    *,
    require_active: bool = False,
) -> SwarmRecord:
    row = conn.execute("SELECT * FROM swarms WHERE id = ?", (swarm_id,)).fetchone()
    if row is None:
        raise NotFoundError(f"Swarm {swarm_id!r} not found")
    swarm = _parse_swarm(row)
    if require_active and swarm.state != "active":
        raise ConflictError(f"Swarm {swarm_id!r} is {swarm.state}, not active")
    return swarm


# History action recording a subagent whose parent session is the Swarm's Lead (subagent_start).
# Check-in admits only these children and those of MANAGED_CHILD_ACTION; the records live in audit_events.
LEAD_CHILD_ACTION = "lead_child"


def _lead_child(conn: sqlite3.Connection, swarm_id: str, subagent_id: str) -> sqlite3.Row | None:
    """The record of a subagent that may hold a slot: the Lead or the manager of the slot started it."""
    row: sqlite3.Row | None = conn.execute(
        "SELECT json_extract(detail_redacted_json, '$.member') AS member, action FROM audit_events "
        "WHERE swarm_id = ? AND action IN (?, ?) AND json_extract(detail_redacted_json, '$.subagent_id') = ? "
        "LIMIT 1",
        (swarm_id, LEAD_CHILD_ACTION, MANAGED_CHILD_ACTION, subagent_id),
    ).fetchone()
    return row


class UnassignedSlotError(AuthorizationError):
    def __init__(self, swarm_id: str, assigned: str | None) -> None:
        self.hint = (
            f'swarm_read(action="checkin", swarm_id="{swarm_id}", member="{assigned}")' if assigned else None
        )
        if self.hint:
            super().__init__(
                "This is not your slot", step=f"Check in to your assigned slot with {self.hint}."
            )
        else:
            super().__init__(
                "Your task was dispatched without a marker. You hold no slot.",
                step="Say so in your final answer.",
            )


def seats_used(members: Iterable[MemberRecord], waiting: Collection[str] = ()) -> int:
    """Every Member holds a seat until it is retired, also after it stopped. The Lead holds none, and neither
    do the `waiting_managers` and the sub-coordinators, for whom nobody asked."""
    roster = tuple(members)
    free = lane_leads(roster).union(waiting)
    live = (m.name for m in roster if m.role != "coordinator" and m.run_state != "killed")
    return sum(1 for name in live if name not in free)


def waiting_managers(runs: Iterable[MemberRunRecord], starters: Mapping[int, int]) -> frozenset[str]:
    """Whose open Run waits for a Run that it started itself (`load_run_starters`). A Member that the Lead
    continued keeps no manager waiting."""
    at_work = {run.id: run.member for run in runs if run.ended_at is None}
    return frozenset(at_work[by] for run, by in starters.items() if run in at_work and by in at_work)


def _has_lane(conn: sqlite3.Connection, swarm_id: str) -> bool:
    found = conn.execute(
        "SELECT 1 FROM members WHERE swarm_id = ? AND manager IS NOT NULL LIMIT 1", (swarm_id,)
    ).fetchone()
    return found is not None


def load_run_starters(
    conn: sqlite3.Connection, swarm_id: str, members: Iterable[MemberRecord]
) -> dict[int, int]:
    """By Run, the Run of the manager that started it, from the History; one without that note is left out.

    A Swarm without a manager costs no statement."""
    if all(member.manager is None for member in members):
        return {}
    rows = conn.execute(
        "SELECT json_extract(detail_redacted_json, '$.run_id'), "
        "json_extract(detail_redacted_json, '$.manager_run') "
        "FROM audit_events WHERE swarm_id = ? AND action = 'run_start' "
        "AND json_extract(detail_redacted_json, '$.manager_run') IS NOT NULL",
        (swarm_id,),
    )
    return {int(run): int(by) for run, by in rows}


def _load_waiting_managers(
    conn: sqlite3.Connection, swarm_id: str, members: Iterable[MemberRecord]
) -> frozenset[str]:
    starters = load_run_starters(conn, swarm_id, members)
    if not starters:
        return frozenset()
    rows = conn.execute("SELECT * FROM member_runs WHERE swarm_id = ? AND ended_at IS NULL", (swarm_id,))
    return waiting_managers(map(_parse_run, rows), starters)


class SeatLimitError(ConflictError):
    """A Wave needs more seats than are free. Nobody of it was enlisted."""

    def __init__(self, *, wanted: int, limit: int, used: int) -> None:
        self.wanted, self.limit, self.used = wanted, limit, used
        self.free = max(0, limit - used)
        self.missing = used + wanted - limit  # to free for all of it, also above a limit that was lowered
        super().__init__(
            f"A Wave of {wanted} does not fit: it needs {self.missing} more than there are "
            f"(max_live_members {limit}, {used} in use)"
        )


# History action recording a subagent first started under a parent that is not the Lead (a Member
# or any of its descendants). The first parent seen decides: such a task never becomes a lead_child.
MEMBER_CHILD_ACTION = "member_child"
# History action recording a subagent that a Member started for the slot of a Member that it leads.
MANAGED_CHILD_ACTION = "managed_child"
_LANES = "lanes"  # the `division` of a Swarm with sub-coordinators
# History action recording that a Member got another manager.
MANAGER_ACTION = "manager"

# History action recording the dispatch outcome for a planned Member slot (newest row wins).
MEMBER_DISPATCH_ACTION = "member_dispatch"

# History action recording the child model metadata reported for a Run at delegate_task post_tool_call.
RUN_MODEL_ACTION = "run_model"
# History action recording the child model metadata observed on a mapped Run's first API request.
RUN_REQUEST_MODEL_ACTION = "run_request_model"
# History action recording the model that the host had active when the first turn of a Run began.
RUN_TURN_MODEL_ACTION = "run_turn_model"
# History action holding the names that came with the answers of a Run: one row per Run, updated in place.
RUN_MODEL_NAMES_ACTION = "run_model_names"
# History action recording which answers the Lead's Cursor passed, with the head of the Board at that read.
ANSWERS_READ_ACTION = "answers_read"
# History action counting the posts of one author that were refused for their size, without their text: one
# row for each author, updated in place.
POST_TOO_LONG_ACTION = "post_too_long"
# History action recording that the Lead started a turn while the Stall said Needs you.
LEAD_TURN_ACTION = "lead_turn"
StallCause = tuple[str | None, int | None, str | None]  # reason, evidence seq, next actor


def _latest_lead_turn(conn: sqlite3.Connection, swarm_id: str) -> tuple[int | None, StallCause | None]:
    row = conn.execute(
        "SELECT at, detail_redacted_json FROM audit_events WHERE swarm_id = ? AND action = ? "
        "ORDER BY at DESC, id DESC LIMIT 1",
        (swarm_id, LEAD_TURN_ACTION),
    ).fetchone()
    return _parse_lead_turn(row)


def _parse_lead_turn(row: Any) -> tuple[int | None, StallCause | None]:
    """When the Lead was shown a Stall, and its cause, from the History row of it or from none."""
    if row is None:
        return None, None
    detail = json.loads(row["detail_redacted_json"])
    if "reason" not in detail:
        return int(row["at"]), None
    return int(row["at"]), (detail["reason"], detail.get("evidence_seq"), detail.get("next_actor"))


def _lead_told(
    turn: tuple[int | None, StallCause | None],
    cause: StallCause | None,
    last_activity_at: int,
    now: int,
    threshold: int,
) -> bool:
    at, recorded = turn
    return (
        at is not None
        and at >= last_activity_at
        and now - at < threshold
        and (recorded is None or recorded == cause)
    )


def has_run_to_wait_for(runs: Iterable[MemberRunRecord], members: Iterable[MemberRecord]) -> bool:
    """Whether a Run is open whose Member is not retired.

    After a crash neither a stop nor a later start may ever end the Run of a retired one.
    """
    retired = {member.name for member in members if member.run_state == "killed"}
    return any(run.ended_at is None and run.member not in retired for run in runs)


MAX_MODEL_ID_LEN = 200
MAX_MODEL_META_LEN = 64
MAX_MODEL_EFFORT_LEN = 16
_SAFE_MODEL_RE = re.compile(r"\A[A-Za-z0-9][A-Za-z0-9._:/@+\[\]-]{0,199}\Z")
_SAFE_PROVIDER_RE = re.compile(r"\A[A-Za-z0-9][A-Za-z0-9._-]{0,63}\Z")
_SAFE_EFFORT_RE = re.compile(r"\A[a-z]{1,16}\Z")


@dataclass(frozen=True, slots=True)
class RunModelInfo:
    """Persisted model metadata for one Member Run."""

    model: str
    provider: str | None = None
    reasoning_effort: str | None = None


@dataclass(frozen=True, slots=True)
class MemberDispatch:
    """Latest dispatch accounting record for one planned Member slot."""

    member: str
    subagent_id: str | None = None
    delegation_id: str | None = None
    option: str | None = None


@dataclass(frozen=True, slots=True)
class SettledRoute:
    """Middleware-settled route (named route or explicit None) handed to bind_member_run.

    ``model`` is what the configuration had for that route at the dispatch: a plan, not a request.
    """

    option: str | None = None
    model: str | None = None


@dataclass(frozen=True, slots=True)
class OpenRun:
    """One open Member Run with its runtime binding."""

    session: str
    task: str
    swarm_id: str
    id: int
    started_at: int


@dataclass(frozen=True, slots=True)
class RunModelReport:
    """Reported child model metadata observed at delegate_task post_tool_call."""

    subagent_id: str
    model: str
    provider: str | None = None
    reasoning_effort: str | None = None


def _normalize_optional_id(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    stripped = value.strip()
    return stripped or None


def _encodable_route_name(value: object) -> str | None:
    """Return a UTF-8 encodable normalized route name, or None."""
    option = normalize_route_name(value)
    if option is None:
        return None
    try:
        option.encode("utf-8")
    except UnicodeEncodeError:
        return None
    return option


def _normalize_model_id(value: object) -> str | None:
    """Return a safe model identifier (1..200 chars, no URL/query/whitespace/control), or None."""
    if not isinstance(value, str):
        return None
    if "://" in value or not _SAFE_MODEL_RE.fullmatch(value):
        return None
    return value


def _normalize_provider_id(value: object) -> str | None:
    """Return a safe provider identifier (1..64 chars), or None."""
    if not isinstance(value, str):
        return None
    return value if _SAFE_PROVIDER_RE.fullmatch(value) else None


def _normalize_effort_id(value: object) -> str | None:
    """Return a safe lowercase reasoning-effort identifier (1..16 ASCII letters), or None."""
    if not isinstance(value, str):
        return None
    lowered = value.lower()
    return lowered if _SAFE_EFFORT_RE.fullmatch(lowered) else None


def _sanitize_model_audit_detail(detail: Mapping[str, Any]) -> dict[str, Any]:
    """Filter unsafe model/provider/effort fields from a run_model / run_request_model audit detail."""
    cleaned = {k: v for k, v in detail.items() if k not in ("model", "provider", "reasoning_effort")}
    model = _normalize_model_id(detail.get("model"))
    if model is None:
        return cleaned
    cleaned["model"] = model
    provider = _normalize_provider_id(detail.get("provider"))
    if provider is not None:
        cleaned["provider"] = provider
    effort = _normalize_effort_id(detail.get("reasoning_effort"))
    if effort is not None:
        cleaned["reasoning_effort"] = effort
    return cleaned


def _audit_detail_fits(detail: Mapping[str, Any]) -> bool:
    """Whether the detail serializes and stays inside the History byte budget."""
    try:
        return serialize_audit_detail(detail) != _TRUNCATED_JSON
    except UnicodeEncodeError:
        return False


def _add_if_it_fits(detail: dict[str, Any], key: str, fact: str | None) -> None:
    """Add a fact that gives way when the row is full, so that the others stay."""
    if fact and _audit_detail_fits({**detail, key: fact}):
        detail[key] = fact


def _run_model_from_detail(detail: Mapping[str, Any]) -> tuple[int, RunModelInfo] | None:
    run_id = detail.get("run_id")
    if not isinstance(run_id, int) or isinstance(run_id, bool) or run_id < 1:
        return None
    model = _normalize_model_id(detail.get("model"))
    if model is None:
        return None
    provider = _normalize_provider_id(detail.get("provider"))
    effort = _normalize_effort_id(detail.get("reasoning_effort"))
    return run_id, RunModelInfo(model=model, provider=provider, reasoning_effort=effort)


def _latest_run_models_for_action(events: Sequence[AuditEventRecord], action: str) -> dict[int, RunModelInfo]:
    latest: dict[int, RunModelInfo] = {}
    for event in events:
        if event.action != action:
            continue
        parsed = _run_model_from_detail(event.detail)
        if parsed is not None:
            latest[parsed[0]] = parsed[1]
    return latest


def _latest_run_models_from_events(events: Sequence[AuditEventRecord]) -> dict[int, RunModelInfo]:
    return _latest_run_models_for_action(events, RUN_MODEL_ACTION)


def _latest_run_request_models_from_events(events: Sequence[AuditEventRecord]) -> dict[int, RunModelInfo]:
    return _latest_run_models_for_action(events, RUN_REQUEST_MODEL_ACTION)


def _latest_run_models(conn: sqlite3.Connection, swarm_id: str) -> dict[int, RunModelInfo]:
    rows = conn.execute(
        "SELECT detail_redacted_json FROM audit_events WHERE swarm_id = ? AND action = ? ORDER BY id ASC",
        (swarm_id, RUN_MODEL_ACTION),
    ).fetchall()
    latest: dict[int, RunModelInfo] = {}
    for row in rows:
        raw = json.loads(str(row["detail_redacted_json"]))
        if isinstance(raw, dict):
            parsed = _run_model_from_detail(raw)
            if parsed is not None:
                latest[parsed[0]] = parsed[1]
    return latest


_ANSWER_SOURCES = ("reported_by_host", "named_by_provider")
_ASKED_SOURCES = ("requested", "chosen_by_host", "planned")  # the first one that is there says it best
_MODEL_NAME_FIELDS: dict[str, dict[str, str]] = {
    "run_start": {"planned": "planned_model"},
    RUN_TURN_MODEL_ACTION: {"chosen_by_host": "model"},
    RUN_REQUEST_MODEL_ACTION: {"requested": "model"},
    RUN_MODEL_ACTION: {"reported_by_host": "model"},
    RUN_MODEL_NAMES_ACTION: {key: key for source in _ANSWER_SOURCES for key in (source, f"{source}_first")},
}


def named_models(events: Iterable[tuple[str, Mapping[str, Any]]]) -> dict[int, dict[str, str]]:
    """The model names of each Run by who gave them, from (action, detail) of its History.

    A source that gave no name has no key. ``<source>_first`` is there only when a later name differs.
    Of the names that were only asked for, a Run has the one that came closest to the request.
    """
    rows = [(action, detail) for action, detail in events if action in _MODEL_NAME_FIELDS]
    found: dict[int, dict[str, str]] = {}
    for wanted, fields in _MODEL_NAME_FIELDS.items():  # what came with an answer wins over a later report
        for action, detail in rows:
            run_id = detail.get("run_id")
            if action != wanted or type(run_id) is not int:
                continue
            for key, field in fields.items():
                if (name := _normalize_model_id(detail.get(field))) is not None:
                    found.setdefault(run_id, {})[key] = name
    for names in found.values():
        for weaker in [source for source in _ASKED_SOURCES if source in names][1:]:
            del names[weaker]
    return found


def _with_answer_names(detail: Mapping[str, Any], names: Mapping[str, str]) -> dict[str, Any]:
    """The kept names with these as the latest. The first name is kept apart only while it differs."""
    merged = dict(detail)
    for source, name in names.items():
        first = merged.pop(f"{source}_first", merged.get(source, name))
        merged[source] = name
        if first != name:
            merged[f"{source}_first"] = first
    return merged


def _settled_run_ids_from_events(events: Sequence[AuditEventRecord]) -> set[int]:
    settled: set[int] = set()
    for event in events:
        if event.action != "run_start" or event.detail.get("route_settled") is not True:
            continue
        run_id = event.detail.get("run_id")
        if isinstance(run_id, int) and not isinstance(run_id, bool) and run_id >= 1:
            settled.add(run_id)
    return settled


def _run_started_with_settled_route(conn: sqlite3.Connection, swarm_id: str, run_id: int) -> bool:
    rows = conn.execute(
        "SELECT detail_redacted_json FROM audit_events "
        "WHERE swarm_id = ? AND action = 'run_start' "
        "AND json_extract(detail_redacted_json, '$.run_id') = ?",
        (swarm_id, run_id),
    ).fetchall()
    for row in rows:
        raw = json.loads(str(row["detail_redacted_json"]))
        if isinstance(raw, dict) and raw.get("route_settled") is True:
            return True
    return False


@dataclass(frozen=True, slots=True)
class _RunKey:
    swarm_id: str
    member: str
    subagent_id: str


def _resolve_initial_run_route(
    conn: sqlite3.Connection,
    key: _RunKey,
    dispatch: MemberDispatch | None,
    settled_route: SettledRoute | None,
) -> tuple[str | None, bool]:
    prior = conn.execute(
        "SELECT 1 FROM member_runs WHERE swarm_id = ? AND member = ? AND subagent_id = ? LIMIT 1",
        (key.swarm_id, key.member, key.subagent_id),
    ).fetchone()
    if prior is not None:
        return None, False
    if dispatch is not None and dispatch.subagent_id == key.subagent_id:
        return dispatch.option, False
    if settled_route is None:
        return None, False
    return normalize_route_name(settled_route.option), True


def _correct_run_route(conn: sqlite3.Connection, swarm_id: str, run_id: int, option: str | None) -> None:
    """Another route than the settled one was sent, so the model planned for that one goes too."""
    conn.execute("UPDATE member_runs SET requested_option = ? WHERE id = ?", (option, run_id))
    conn.execute(
        "UPDATE audit_events SET detail_redacted_json = json_remove(detail_redacted_json, '$.planned_model') "
        "WHERE swarm_id = ? AND action = 'run_start' "
        "AND json_extract(detail_redacted_json, '$.run_id') = ?",
        (swarm_id, run_id),
    )


def _sync_run_requested_option(
    conn: sqlite3.Connection,
    key: _RunKey,
    option: str | None,
    *,
    first_for_subagent: bool,
) -> None:
    """Update the newest Run's requested_option if eligible."""
    run_row = conn.execute(
        "SELECT id, requested_option FROM member_runs "
        "WHERE swarm_id = ? AND member = ? AND subagent_id = ? "
        "ORDER BY id DESC LIMIT 1",
        (key.swarm_id, key.member, key.subagent_id),
    ).fetchone()
    if run_row is None:
        return
    run_id = int(run_row["id"])
    current_opt = str(run_row["requested_option"]) if run_row["requested_option"] is not None else None
    if current_opt is None:
        if option is not None:
            _correct_run_route(conn, key.swarm_id, run_id, option)
        return
    if (
        first_for_subagent
        and _run_started_with_settled_route(conn, key.swarm_id, run_id)
        and current_opt != option
    ):
        _correct_run_route(conn, key.swarm_id, run_id, option)


def _prepare_run_model_entry(
    run_id: int,
    sa_id: str,
    report: RunModelReport,
    prev: RunModelInfo | None,
) -> tuple[RunModelInfo, dict[str, Any]] | None:
    model = _normalize_model_id(report.model)
    if model is None:
        return None
    provider = _normalize_provider_id(report.provider)
    effort = _normalize_effort_id(report.reasoning_effort)
    if prev is not None and prev.model == model:
        provider = provider if provider is not None else prev.provider
        effort = effort if effort is not None else prev.reasoning_effort
    detail: dict[str, Any] = {"run_id": run_id, "subagent_id": sa_id, "model": model}
    if provider is not None and _audit_detail_fits({**detail, "provider": provider}):
        detail["provider"] = provider
    else:
        provider = None
    if effort is not None and _audit_detail_fits({**detail, "reasoning_effort": effort}):
        detail["reasoning_effort"] = effort
    else:
        effort = None
    if not _audit_detail_fits(detail):
        return None
    info = RunModelInfo(model=model, provider=provider, reasoning_effort=effort)
    return None if prev == info else (info, detail)


def _dispatch_from_detail(detail: Mapping[str, Any]) -> MemberDispatch | None:
    member = detail.get("member")
    if not isinstance(member, str) or not member:
        return None
    sa_id = _normalize_optional_id(detail.get("subagent_id"))
    return MemberDispatch(
        member=member,
        subagent_id=sa_id,
        delegation_id=_normalize_optional_id(detail.get("delegation_id")),
        option=normalize_route_name(detail.get("option")) if sa_id is not None else None,
    )


def _fold_member_dispatches(details: Iterable[Mapping[str, Any]]) -> dict[str, MemberDispatch]:
    """Fold ordered dispatch details into each Member's newest valid MemberDispatch (last wins)."""
    latest: dict[str, MemberDispatch] = {}
    for detail in details:
        parsed = _dispatch_from_detail(detail)
        if parsed is not None:
            latest[parsed.member] = parsed
    return latest


def _latest_member_dispatches_from_events(
    events: Sequence[AuditEventRecord],
) -> dict[str, MemberDispatch]:
    return _fold_member_dispatches(event.detail for event in events if event.action == MEMBER_DISPATCH_ACTION)


def _latest_member_dispatches(conn: sqlite3.Connection, swarm_id: str) -> dict[str, MemberDispatch]:
    """Return each Member's newest member_dispatch record (ORDER BY id ASC, last wins)."""
    rows = conn.execute(
        "SELECT detail_redacted_json FROM audit_events WHERE swarm_id = ? AND action = ? ORDER BY id ASC",
        (swarm_id, MEMBER_DISPATCH_ACTION),
    ).fetchall()
    return _fold_member_dispatches(
        raw for row in rows if isinstance(raw := json.loads(str(row["detail_redacted_json"])), dict)
    )


def _dispatched_to_other_subagent(dispatch: MemberDispatch | None, subagent_id: str) -> bool:
    """Whether `dispatch` assigns the Member to a different live subagent id."""
    return dispatch is not None and dispatch.subagent_id is not None and dispatch.subagent_id != subagent_id


def _inherited_delegation_id(
    conn: sqlite3.Connection,
    swarm_id: str,
    member: str,
    subagent_id: str,
    dispatch: MemberDispatch | None,
) -> str | None:
    """Return the dispatch's delegation_id for a Member's first Run only."""
    if dispatch is None or dispatch.subagent_id != subagent_id or dispatch.delegation_id is None:
        return None
    prior = conn.execute(
        "SELECT 1 FROM member_runs WHERE swarm_id = ? AND member = ? LIMIT 1",
        (swarm_id, member),
    ).fetchone()
    return dispatch.delegation_id if prior is None else None


def _inherited_requested_option(
    conn: sqlite3.Connection,
    swarm_id: str,
    member: str,
    subagent_id: str,
    dispatch: MemberDispatch | None,
) -> str | None:
    """Return the dispatch's option only for the first Run of (swarm_id, member, subagent_id)."""
    if dispatch is None or dispatch.subagent_id != subagent_id or dispatch.option is None:
        return None
    prior = conn.execute(
        "SELECT 1 FROM member_runs WHERE swarm_id = ? AND member = ? AND subagent_id = ? LIMIT 1",
        (swarm_id, member, subagent_id),
    ).fetchone()
    return dispatch.option if prior is None else None


def _find_assigned_slot(
    conn: sqlite3.Connection,
    requested: MemberRecord,
    dispatches: Mapping[str, MemberDispatch],
    subagent_id: str,
    *,
    marker_member: str | None,
) -> str | None:
    """Find a live Member slot assigned by dispatch or marker and not owned by another task."""
    rows = conn.execute(
        "SELECT name FROM members WHERE swarm_id = ? AND name != ? AND name != ? "
        "AND run_state != 'killed' AND (subagent_id IS NULL OR subagent_id = ?) "
        "ORDER BY created_at ASC, name ASC",
        (requested.swarm_id, requested.name, COORDINATOR_NAME, subagent_id),
    ).fetchall()
    for row in rows:
        name = str(row["name"])
        rec = dispatches.get(name)
        if rec is not None and rec.subagent_id is not None:
            if rec.subagent_id == subagent_id:
                return name
        elif name == marker_member:
            return name
    return None


def _is_member_child(conn: sqlite3.Connection, swarm_id: str, subagent_id: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM audit_events WHERE swarm_id = ? AND action = ? "
        "AND json_extract(detail_redacted_json, '$.subagent_id') = ? LIMIT 1",
        (swarm_id, MEMBER_CHILD_ACTION, subagent_id),
    ).fetchone()
    return row is not None


def _swarms_holding_parent(
    conn: sqlite3.Connection, parent_session_id: str | None, parent_subagent_id: str | None
) -> tuple[str, ...]:
    """Active Swarms whose tree (lead_child, managed_child or member_child rows) holds the parent, by its
    session id or by its task id (exact string match)."""
    rows = conn.execute(
        "SELECT DISTINCT a.swarm_id FROM audit_events a JOIN swarms s ON s.id = a.swarm_id "
        "WHERE s.state = 'active' AND a.action IN (?, ?, ?) AND ("
        "json_extract(a.detail_redacted_json, '$.child_session_id') = ? "
        "OR json_extract(a.detail_redacted_json, '$.subagent_id') = ?) "
        "ORDER BY a.swarm_id",
        (
            LEAD_CHILD_ACTION,
            MANAGED_CHILD_ACTION,
            MEMBER_CHILD_ACTION,
            parent_session_id,
            parent_subagent_id,
        ),
    ).fetchall()
    return tuple(str(r["swarm_id"]) for r in rows)


def _advance_cursor_contiguously(existing: int, messages: Sequence[MessageRecord]) -> int:
    """Advance cursor strictly through contiguous seen seqs (fit -> markSeen, never skipping gaps)."""
    cursor = existing
    for msg in messages:
        if msg.seq <= cursor:
            continue
        if msg.seq == cursor + 1:
            cursor = msg.seq
        else:
            break
    return cursor


def _validate_read_query(query: ReadQuery) -> tuple[int, str]:
    if query.limit < 1:
        raise ValidationError("limit must be >= 1")
    effective_limit = min(query.limit, MAX_READ_LIMIT)

    modes = sum(x is not None for x in (query.since, query.before_seq, query.seqs))
    if modes > 1:
        raise ValidationError("since, before_seq, and seqs are mutually exclusive")
    if query.since is not None and query.since < 0:
        raise ValidationError("since must be >= 0")
    if query.before_seq is not None and query.before_seq < 1:
        raise ValidationError("before_seq must be >= 1")
    if query.seqs is not None:
        for seq in query.seqs:
            if seq < 1:
                raise ValidationError(f"Invalid seq {seq} in seqs lookup")
        if len(dict.fromkeys(query.seqs)) > MAX_READ_LIMIT:
            raise ValidationError(f"seqs lookup cannot exceed {MAX_READ_LIMIT} distinct seqs")
        return effective_limit, "seqs"
    if query.before_seq is not None:
        return effective_limit, "before_seq"
    return effective_limit, "since"


def _query_messages_rows(
    conn: sqlite3.Connection,
    swarm_id: str,
    query: ReadQuery,
    *,
    default_since: int,
) -> tuple[tuple[MessageRecord, ...], bool]:
    effective_limit, mode = _validate_read_query(query)
    if mode == "seqs":
        assert query.seqs is not None
        unique_seqs = list(dict.fromkeys(query.seqs))
        if not unique_seqs:
            return (), False
        placeholders = ",".join("?" for _ in unique_seqs)
        rows = conn.execute(
            f"SELECT * FROM messages WHERE swarm_id = ? AND seq IN ({placeholders}) ORDER BY seq ASC LIMIT ?",
            [swarm_id, *unique_seqs, effective_limit + 1],
        ).fetchall()
        has_more = len(rows) > effective_limit
        return tuple(_parse_message(r) for r in rows[:effective_limit]), has_more

    if mode == "before_seq":
        assert query.before_seq is not None
        rows = conn.execute(
            "SELECT * FROM messages WHERE swarm_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?",
            (swarm_id, query.before_seq, effective_limit + 1),
        ).fetchall()
        has_more = len(rows) > effective_limit
        selected = list(reversed(rows[:effective_limit]))
        return tuple(_parse_message(r) for r in selected), has_more

    since_val = query.since if query.since is not None else default_since
    rows = conn.execute(
        "SELECT * FROM messages WHERE swarm_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
        (swarm_id, since_val, effective_limit + 1),
    ).fetchall()
    has_more = len(rows) > effective_limit
    return tuple(_parse_message(r) for r in rows[:effective_limit]), has_more


# One row says how much of a post above the Cursor the reader got. Only a post that calls the reader is
# kept, or the one right after the Cursor, which the Cursor passes once all of its parts were returned.
_KEEP_RECEIPT_SQL = (
    "INSERT INTO read_receipts (swarm_id, member, seq, next_offset) "
    "VALUES (:sid, :member, :seq, :next_offset) "
    "ON CONFLICT (swarm_id, member, seq) DO UPDATE SET next_offset = excluded.next_offset"
)


def _mark_returned(
    conn: sqlite3.Connection,
    cursor: CursorRecord,
    messages: Sequence[MessageRecord],
    part: tuple[int, int] | None,
    *,
    hold_cursor: bool,
) -> tuple[int, bool]:
    """Record what the reader gets; return its new Cursor and whether a post became read."""
    key = {"sid": cursor.swarm_id, "member": cursor.member}
    kept: dict[int, int | None] = dict(
        conn.execute(
            "SELECT seq, next_offset FROM read_receipts WHERE swarm_id = :sid AND member = :member", key
        )
    )

    before = cursor.last_read_seq
    slots = load_slots(conn, cursor.swarm_id, cursor.member)
    calls = load_calls(conn, cursor.swarm_id, slots, before, messages[-1].seq)
    calling = {int(row["seq"]) for row, _, _ in calls}

    def keep(seq: int, next_offset: int | None, after: int) -> bool:
        if seq <= after or not (seq == after + 1 or seq in calling):
            return False
        conn.execute(_KEEP_RECEIPT_SQL, {**key, "seq": seq, "next_offset": next_offset})
        return True

    if part is not None:
        post, (start, end) = messages[0], part
        returned = kept.get(post.seq, 0)
        if returned is not None:
            if start > returned:
                return before, False  # a jump over text that was not returned
            if end < len(post.text):
                if end > returned:
                    keep(post.seq, end, before)
                return before, False

    after = before if hold_cursor else _advance_cursor_contiguously(before, messages)
    if after > before:
        conn.execute(
            "DELETE FROM read_receipts WHERE swarm_id = :sid AND member = :member AND seq <= :after",
            {**key, "after": after},
        )
    changed = after > before
    for message in messages:
        if kept.get(message.seq, 0) is not None:
            changed |= keep(message.seq, None, after)
    return after, changed


def _record_answers_read(
    conn: sqlite3.Connection, swarm: SwarmRecord, before: int, after: int, now: int
) -> None:
    """Note the answers that the Lead just read, so that a later post of the Lead can settle them."""
    rows = conn.execute(
        "SELECT n FROM decisions WHERE swarm_id = ? AND answer_seq > ? AND answer_seq <= ? ORDER BY n",
        (swarm.id, before, after),
    )
    if read := [int(row["n"]) for row in rows]:
        detail = {"decisions": read, "head": swarm.head_seq}
        _insert_audit(conn, _AuditEntry(swarm.id, now, COORDINATOR_NAME, ANSWERS_READ_ACTION, detail))


def _settled_answers(conn: sqlite3.Connection, swarm_id: str) -> frozenset[int]:
    lead = {"sid": swarm_id, "lead": COORDINATOR_NAME, "action": ANSWERS_READ_ACTION}
    cursor, last_post = conn.execute(
        "SELECT COALESCE((SELECT last_read_seq FROM cursors WHERE swarm_id = :sid AND member = :lead), 0), "
        "COALESCE((SELECT MAX(seq) FROM messages WHERE swarm_id = :sid AND author = :lead), 0)",
        lead,
    ).fetchone()
    head_at_read: dict[int, int] = {}
    for row in conn.execute(
        "SELECT detail_redacted_json FROM audit_events WHERE swarm_id = :sid AND action = :action", lead
    ):
        detail = json.loads(row[0])
        head_at_read.update(dict.fromkeys(detail.get("decisions", ()), detail.get("head", 0)))
    # A read from before this row existed counts from the answer itself.
    return frozenset(
        int(row["n"])
        for row in conn.execute(
            "SELECT n, answer_seq FROM decisions WHERE swarm_id = :sid AND answer_seq IS NOT NULL", lead
        )
        if row["answer_seq"] <= cursor and last_post > head_at_read.get(row["n"], row["answer_seq"])
    )


def _member_starts(conn: sqlite3.Connection, swarm_id: str, member: str | None) -> dict[str, int]:
    """What `enlist` kept as the start of its Members. A Member that has all of the Board has no entry."""
    only = " AND m.name = :member" if member is not None else ""
    rows = conn.execute(
        "SELECT m.name, json_extract(a.detail_redacted_json, '$.after_seq') AS after_seq "
        "FROM members m JOIN audit_events a ON a.swarm_id = m.swarm_id AND a.at = m.created_at "
        "WHERE m.swarm_id = :sid AND a.action = 'enlist' AND after_seq IS NOT NULL "
        "AND (json_type(a.detail_redacted_json, '$.members') IS NULL OR EXISTS "
        "(SELECT 1 FROM json_each(a.detail_redacted_json, '$.members') WHERE value = m.name))" + only,
        {"sid": swarm_id, "member": member},
    )
    return {str(row["name"]): int(row["after_seq"]) for row in rows}


def _count_unread_mentions_conn(conn: sqlite3.Connection, swarm_id: str, member: str) -> int:
    return len(load_unread(conn, swarm_id, member).get(member, ()))


def _checkin_detail(request: CheckinRequest, subagent_id: str, run_id: int | None) -> dict[str, Any]:
    """The History row of a Check-in. With a Run that it began come the facts that match the stop to it."""
    detail = {"subagent_id": subagent_id, "child_session_id": request.child_session_id}
    facts = {"run_id": run_id, "process": request.process, "host_start": request.host_start}
    full = {**detail, **{key: fact for key, fact in facts.items() if fact is not None}}
    return full if run_id is not None and _audit_detail_fits(full) else detail


def _announced(conn: sqlite3.Connection, run: MemberRunRecord) -> tuple[str | None, int | None]:
    """The Hermes process of this Run, and its start by the host when the Run began later, with a Check-in."""
    row = conn.execute(
        "SELECT json_extract(detail_redacted_json, '$.process'), "
        "json_extract(detail_redacted_json, '$.host_start') FROM audit_events "
        "WHERE swarm_id = ? AND action IN ('run_start', 'checkin') "
        "AND json_extract(detail_redacted_json, '$.run_id') = ?",
        (run.swarm_id, run.id),
    ).fetchone()
    return (None, None) if row is None else (row[0], row[1])


def _from_another_process(conn: sqlite3.Connection, run: MemberRunRecord, process: str | None) -> bool:
    """Whether another Hermes process announced this Run: then no stop from this one belongs to it."""
    return process is not None and _announced(conn, run)[0] not in (None, process)


def began_with(started_at: int, now: int, duration_ms: int) -> bool:
    """Whether an execution that ends now after `duration_ms` can be the one of this start (ADR 0009)."""
    return -2000 <= (now - started_at) * 1000 - duration_ms <= 10_000


def _runs_owed_a_stop(
    conn: sqlite3.Connection, session: str, process: str | None
) -> tuple[MemberRunRecord | None, list[MemberRunRecord]]:
    """The open Run of this session, and the Runs to which a stop of this process can belong, newest first."""
    candidates = conn.execute(
        "SELECT * FROM member_runs WHERE child_session_id = ? "
        "AND (ended_at IS NULL OR summary_redacted = ? OR (end_status = 'unknown' AND child_session_id = ("
        "SELECT next.child_session_id FROM member_runs AS next "
        "WHERE next.swarm_id = member_runs.swarm_id AND next.member = member_runs.member "
        "AND next.id > member_runs.id ORDER BY next.id LIMIT 1))) ORDER BY id DESC",
        (session, _AWAITS_STOP),
    )
    current = None
    owed = []
    for run in map(_parse_run, candidates):
        if run.ended_at is None:
            current = run
        elif not run.awaits_stop:
            # A host status we don't recognize also maps to unknown.
            last = conn.execute(
                "SELECT json_extract(detail_redacted_json, '$.superseded') FROM audit_events "
                "WHERE swarm_id = ? AND action = 'run_stop' "
                "AND json_extract(detail_redacted_json, '$.run_id') = ? ORDER BY id DESC LIMIT 1",
                (run.swarm_id, run.id),
            ).fetchone()
            if not (last and last[0]):
                continue
        if not _from_another_process(conn, run, process):
            owed.append(run)
    return current, owed


def _stop_target(  # noqa: PLR0913 - what the host says with the stop
    conn: sqlite3.Connection,
    session: str,
    *,
    now: int,
    duration_ms: int,
    process: str | None,
    end_status: EndStatus,
    has_no_run: bool,
) -> MemberRunRecord | None:
    """Prefer no attribution to ending live work when two starts fit (ADR 0009)."""
    current, owed = _runs_owed_a_stop(conn, session, process)
    if has_no_run:
        # The start of this execution was refused, so the result belongs to no Run that ended.
        is_closed = current is not None and _load_swarm_or_raise(conn, current.swarm_id).state == "closed"
        return current if is_closed or owed == [current] else None
    own = next((run for run in owed if run.ended_at is None or run.awaits_stop), None)
    earlier = [run for run in owed if run is not own]
    if own is not None and (duration_ms <= 0 or (not earlier and not own.awaits_stop)):
        return own

    first_id = conn.execute(
        "SELECT min(id) FROM member_runs WHERE child_session_id = ?", (session,)
    ).fetchone()[0]

    def fits(run: MemberRunRecord) -> bool:
        host_start = _announced(conn, run)[1]
        started_at = run.started_at if host_start is None else host_start
        if (now - started_at) * 1000 - duration_ms < -2000:
            return False
        slack = 10 if run.awaits_stop else 2  # the host measures the end of a Run a little later
        if run.ended_at is not None and duration_ms > (run.ended_at - started_at + slack) * 1000:
            return False
        if run.awaits_stop and run.ended_at is not None and (run.id != first_id or host_start is not None):
            # A continued child never waits for a place, and one that checked in was at work by then. So the
            # host counts at least the length of its Run.
            return duration_ms >= (run.ended_at - run.started_at - 2) * 1000
        # Only the first execution can wait for siblings at the join.
        return run.id == first_id or began_with(started_at, now, duration_ms)

    def is_alike(run: MemberRunRecord) -> bool:
        """It ended by itself with this very outcome: to confirm it ends no work and changes no result."""
        return run.awaits_stop and run.end_status == end_status

    late = next((run for run in earlier if fits(run)), None) if duration_ms > 0 else None
    if own is not None and late is None and (fits(own) or is_alike(own)):
        return own
    if own is not None and late is not None and fits(own):
        return next(filter(is_alike, (own, late)), None)
    if (
        late is None
        and current is not None
        and _load_swarm_or_raise(conn, current.swarm_id).state == "closed"
    ):
        # A start after close cannot create a Run. Keep the session fallback
        # only when no owed result fits and the Swarm cannot accept more work.
        return current
    return late


def _run_stop_id(conn: sqlite3.Connection, run: MemberRunRecord) -> int | None:
    """The History row of the end of this Run."""
    row = conn.execute(
        "SELECT MAX(id) FROM audit_events WHERE swarm_id = ? AND action = 'run_stop' "
        "AND json_extract(detail_redacted_json, '$.run_id') = ?",
        (run.swarm_id, run.id),
    ).fetchone()
    return None if row[0] is None else int(row[0])


def _touch_swarm(conn: sqlite3.Connection, swarm_id: str, now: int) -> None:
    conn.execute("UPDATE swarms SET rev = rev + 1, updated_at = ? WHERE id = ?", (now, swarm_id))


def _set_run_state(conn: sqlite3.Connection, run: MemberRunRecord, state: RunState, now: int) -> None:
    """The state of the Member of this Run. A retired one stays retired."""
    conn.execute(
        "UPDATE members SET run_state = ?, updated_at = ? "
        "WHERE swarm_id = ? AND name = ? AND run_state != 'killed'",
        (state, now, run.swarm_id, run.member),
    )


def _end_run(  # noqa: PLR0913 - one end, and who reported it
    conn: sqlite3.Connection,
    run: MemberRunRecord,
    now: int,
    end_status: EndStatus,
    failure_detail: Mapping[str, Any],
    *,
    awaits_stop: bool = False,
) -> None:
    """End an open Run and stop its Member."""
    swarm = _load_swarm_or_raise(conn, run.swarm_id)
    prev_states = _prepare_plan_states(conn, swarm, now, {run.member})
    ended_with_unread = _count_unread_mentions_conn(conn, run.swarm_id, run.member) > 0
    conn.execute(
        "UPDATE member_runs SET ended_at = ?, end_status = ?, ended_with_unread = ?, "
        "summary_redacted = ? WHERE id = ?",
        (now, end_status, int(ended_with_unread), _AWAITS_STOP if awaits_stop else None, run.id),
    )
    _set_run_state(conn, run, "stopped", now)
    _touch_swarm(conn, run.swarm_id, now)
    detail = _end_detail(run, end_status, ended_with_unread, failure_detail)
    _insert_audit(conn, _AuditEntry(run.swarm_id, now, run.member, "run_stop", detail))
    _record_plan_events(conn, run.swarm_id, now, prev_states)


def _end_detail(
    run: MemberRunRecord, end_status: EndStatus, ended_with_unread: bool, failure_detail: Mapping[str, Any]
) -> dict[str, Any]:
    return {
        "run_id": run.id,
        "end_status": end_status,
        "ended_with_unread": ended_with_unread,
        **failure_detail,
    }


def _confirm_end(
    conn: sqlite3.Connection,
    run: MemberRunRecord,
    now: int,
    end_status: EndStatus,
    failure_detail: Mapping[str, Any],
) -> None:
    """The host's stop of a Run that already ended by itself: its outcome wins, and the end time stays."""
    is_other = end_status != run.end_status
    # Only a completed Run can stand as a delivery without a `[done]`, so another outcome can move the Plan.
    swarm = _load_swarm_or_raise(conn, run.swarm_id)
    prev_states = _prepare_plan_states(conn, swarm, now, {run.member}) if is_other else None
    conn.execute(
        "UPDATE member_runs SET end_status = ?, summary_redacted = NULL WHERE id = ?", (end_status, run.id)
    )
    _touch_swarm(conn, run.swarm_id, now)
    if is_other or failure_detail:
        detail = _end_detail(run, end_status, run.ended_with_unread, failure_detail)
        conn.execute(
            "UPDATE audit_events SET detail_redacted_json = ? WHERE id = ?",
            (serialize_audit_detail(detail), _run_stop_id(conn, run)),
        )
    _record_plan_events(conn, run.swarm_id, now, prev_states)


def _make_direct(
    conn: sqlite3.Connection, members: Iterable[MemberRecord], now: int, actor: str, why: str
) -> None:
    """Give these Members back to the Lead, each with a History row."""
    for member in members:
        conn.execute(
            "UPDATE members SET manager = NULL WHERE swarm_id = ? AND name = ?",
            (member.swarm_id, member.name),
        )
        detail = {"member": member.name, "from": member.manager, "to": COORDINATOR_NAME, "why": why}
        _insert_audit(conn, _AuditEntry(member.swarm_id, now, actor, MANAGER_ACTION, detail))


def _with_managers(  # noqa: PLR0913 - keyword-only
    conn: sqlite3.Connection,
    swarm_id: str,
    new: list[MemberSpec],
    *,
    can_lead: CanLead | None,
    divided: list[Division] | None,
    lane_lead: LaneLead | None,
) -> list[MemberSpec]:
    """The Members of a call, each with the Member that leads it. Without `can_lead` the Lead leads all.

    With `lane_lead` the sub-coordinators that it makes come last.
    """
    if can_lead is None:
        return new
    rows = conn.execute(
        "SELECT m.*, p.text AS brief FROM members m LEFT JOIN messages p ON p.swarm_id = m.swarm_id "
        "AND p.seq = m.brief_seq WHERE m.swarm_id = ? ORDER BY m.rowid",
        (swarm_id,),
    ).fetchall()
    briefs = {str(row["name"]): str(row["brief"] or "") for row in rows}
    roster = [_parse_member(row) for row in rows]
    division = divide(new, roster, briefs, can_lead)
    if lane_lead is not None and (
        lanes := form_lanes(
            new, roster, briefs, division.managers, size=lane_lead.size, busy=at_work(new, roster)
        )
    ):
        used = {m.name for m in roster} | {m.name for m in new}
        leads = _validate_member_specs(
            name_wave([lane_lead.make(names) for names in lanes], used), {m.name: m for m in roster}
        )
        led = {name: lead.name for lead, names in zip(leads, lanes, strict=True) for name in names}
        division = replace(
            division,
            managers={**led, **division.managers},
            lanes=tuple((lead.name, *names) for lead, names in zip(leads, lanes, strict=True)),
        )
        new = [*new, *leads]
    if divided is not None:
        divided.append(division)
    return [replace(spec, manager=division.managers.get(spec.name)) for spec in new]


def _divide_wave(  # noqa: PLR0913 - keyword-only
    conn: sqlite3.Connection,
    swarm_id: str,
    *,
    new: list[MemberSpec],
    existing: dict[str, MemberRecord],
    now: int,
    can_lead: CanLead | None,
    divided: list[Division] | None,
    lane_lead: LaneLead | None,
) -> tuple[list[MemberSpec], dict[str, MemberRecord]]:
    """The new Members and the roster, each with its manager. A second writer changes the roster too."""
    if can_lead is not None and (began := _began_divided(conn, swarm_id)) is not None:
        new = _with_managers(
            conn,
            swarm_id,
            new,
            can_lead=can_lead,
            divided=divided,
            lane_lead=lane_lead if began == _LANES else None,
        )
    back = to_hand_back(new, tuple(existing.values()))
    if not back:
        return new, existing
    _make_direct(conn, back, now, COORDINATOR_NAME, "shared_checkout")
    if divided is not None:
        division = divided[0] if divided else Division()
        divided[:] = [replace(division, handed_back=tuple(member.name for member in back))]
    return new, existing | {member.name: replace(member, manager=None) for member in back}


def _began_divided(conn: sqlite3.Connection, swarm_id: str) -> str | None:
    """How this Swarm was divided when it started, or None. One from before the setting was not divided."""
    row = conn.execute(
        "SELECT json_extract(detail_redacted_json, '$.division') FROM audit_events "
        "WHERE swarm_id = ? AND action = 'swarm_start' ORDER BY id LIMIT 1",
        (swarm_id,),
    ).fetchone()
    return None if row is None or row[0] is None else str(row[0])


def _led_by(conn: sqlite3.Connection, swarm_id: str, manager: str) -> list[MemberRecord]:
    rows = conn.execute(
        "SELECT * FROM members WHERE swarm_id = ? AND manager = ? ORDER BY rowid", (swarm_id, manager)
    )
    return [_parse_member(row) for row in rows]


def _is_led_by_task(conn: sqlite3.Connection, member: MemberRecord, task: str) -> bool:
    """Whether `task` is the running Member that leads `member`."""
    found = conn.execute(
        "SELECT 1 FROM members WHERE swarm_id = ? AND name = ? AND subagent_id = ? AND run_state = 'running'",
        (member.swarm_id, member.manager, task),
    ).fetchone()
    return found is not None


def _leave_lane(
    conn: sqlite3.Connection, member: MemberRecord, task: str, now: int, *, by_lead: bool
) -> None:
    """A new `task` that the Lead starts for `member` makes it his. His continue changes nothing."""
    if by_lead and member.manager is not None and member.subagent_id != task:
        _make_direct(conn, [member], now, COORDINATOR_NAME, "lead_start")


def _admit_start(
    conn: sqlite3.Connection, member: MemberRecord, binding: RunBinding, now: int, *, is_new_run: bool
) -> None:
    """Refuse a start by a subagent that does not lead `member` now, and settle what a true one changes."""
    if binding.manager_task is not None and not _is_led_by_task(conn, member, binding.manager_task):
        raise AuthorizationError(f"Member {member.name!r} is not led by the Member that started it")
    _leave_lane(conn, member, binding.subagent_id, now, by_lead=binding.manager_task is None)
    if is_new_run:
        _end_cut_runs(conn, member.swarm_id, member.name, now)
    if binding.is_leaf:
        _make_direct(conn, _led_by(conn, member.swarm_id, member.name), now, member.name, "no_nesting")


def _started_by(conn: sqlite3.Connection, swarm_id: str, manager_task: str | None) -> dict[str, int]:
    """For the History of a start: the Run of the manager that made it. Nothing for one of the Lead."""
    if manager_task is None:
        return {}
    row = conn.execute(
        "SELECT MAX(id) FROM member_runs WHERE swarm_id = ? AND subagent_id = ? AND ended_at IS NULL",
        (swarm_id, manager_task),
    ).fetchone()
    return {} if row[0] is None else {"manager_run": int(row[0])}


def _end_cut_runs(conn: sqlite3.Connection, swarm_id: str, manager: str, now: int) -> None:
    """End what the earlier Runs of `manager` started and Hermes never ended, at each level below it.

    A manager waits inside its call for the Members that it starts, so none of them outlives its Run. One
    that is still open when the next Run begins was cut with it, by the end of a Hermes process. A Run that
    the Lead started is no part of this: it can be at work in another process.
    """
    if not _has_lane(conn, swarm_id):
        return
    cut = conn.execute(
        "SELECT * FROM member_runs WHERE swarm_id = ?1 AND ended_at IS NULL AND id IN ("
        "SELECT json_extract(detail_redacted_json, '$.run_id') FROM audit_events "
        "WHERE swarm_id = ?1 AND action = 'run_start' "
        "AND json_extract(detail_redacted_json, '$.manager_run') IN ("
        "SELECT id FROM member_runs WHERE swarm_id = ?1 AND member = ?2)) ORDER BY id",
        (swarm_id, manager),
    ).fetchall()
    for run in map(_parse_run, cut):
        _end_run(conn, run, now, "interrupted", {"cut_with": manager})
        _end_cut_runs(conn, swarm_id, run.member, now)


def _refuse_foreign_child(conn: sqlite3.Connection, swarm_id: str, member: str, task: str) -> NoReturn:
    """Refuse the Check-in of a subagent that neither the Lead nor the manager of the slot started."""
    row = conn.execute(
        "SELECT manager FROM members WHERE swarm_id = ? AND name = ?", (swarm_id, member)
    ).fetchone()
    if row is not None and row["manager"] is not None:
        reason = (
            f"Neither this Swarm's Lead nor @{row['manager']}, who leads {member!r}, started task {task!r} "
            "for this slot, so it cannot check in"
        )
    else:
        reason = (
            f"Task {task!r} was not started directly by this Swarm's Lead, so it cannot "
            "check in. Only subagents the Lead dispatches with delegate_task are Members; a "
            "subagent started by a Member is not"
        )
    raise AuthorizationError(reason, step="Report back to whoever started you instead.")


def _supersede_open_runs(conn: sqlite3.Connection, swarm_id: str, member: str, *, now: int) -> None:
    open_runs = conn.execute(
        "SELECT id FROM member_runs WHERE swarm_id = ? AND member = ? AND ended_at IS NULL ORDER BY id ASC",
        (swarm_id, member),
    ).fetchall()
    if not open_runs:
        return
    ended_with_unread = 1 if _count_unread_mentions_conn(conn, swarm_id, member) > 0 else 0
    for old_row in open_runs:
        old_id = int(old_row["id"])
        conn.execute(
            "UPDATE member_runs SET ended_at = ?, end_status = 'unknown', "
            "ended_with_unread = ?, summary_redacted = NULL WHERE id = ?",
            (now, ended_with_unread, old_id),
        )
        _insert_audit(
            conn,
            _AuditEntry(
                swarm_id=swarm_id,
                at=now,
                actor=member,
                action="run_stop",
                detail={
                    "run_id": old_id,
                    "end_status": "unknown",
                    "ended_with_unread": bool(ended_with_unread),
                    "superseded": True,
                },
            ),
        )


# The managers that can act on their Members now, read inside the lock of a write.
_FreeManagers = Callable[[sqlite3.Connection], Collection[str]]


@dataclass(frozen=True, slots=True)
class _MessageInsert:
    swarm_id: str
    seq: int
    author: str
    kind: MessageKind
    text: str
    now: int
    refs: tuple[int, ...] = ()
    mention_first: str | None = None
    resumes: str | None = None  # the answer of this call says how to continue it: no warning that it stopped
    free_managers: _FreeManagers | None = None  # asked only when the post calls a stopped Member


@dataclass(frozen=True, slots=True)
class _InsertedMessage:
    message: MessageRecord
    warnings: tuple[str, ...]
    unknown_mentions: tuple[str, ...]
    killed_mentions: tuple[str, ...]
    stopped_mentions: tuple[str, ...]


def _store_message(conn: sqlite3.Connection, message: MessageRecord) -> None:
    """Store a post with exactly the Mentions and refs it carries; its text is not read for more."""
    conn.execute(
        "INSERT INTO messages "
        "(swarm_id, seq, author, kind, text, mentions_json, mention_all, refs_json, created_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            message.swarm_id,
            message.seq,
            message.author,
            message.kind,
            message.text,
            json.dumps(message.mentions, ensure_ascii=False, separators=(",", ":")),
            1 if message.mention_all else 0,
            json.dumps(message.refs, separators=(",", ":")),
            message.created_at,
        ),
    )


def _seq_list(seqs: Iterable[int]) -> str:
    return ", ".join(f"#{seq}" for seq in seqs)


def _few(names: Sequence[str], what: str = "Members", limit: int = 3) -> str:
    """The names, or for more than `limit` their count and the first ones."""
    listed = ", ".join(f"@{name}" for name in names[:limit])
    return listed if len(names) <= limit else f"{len(names)} {what} ({listed}, ...)"


def _held_members(conn: sqlite3.Connection, swarm_id: str, now: int) -> frozenset[str]:
    """Members that ended a moment ago and whose stop is still to come: the host may refuse to continue them.

    `projection.hold_calls` says the same of a snapshot, and also knows the Stall and the start of the host.
    """
    rows = conn.execute(
        "SELECT member FROM member_runs AS r WHERE swarm_id = ? AND summary_redacted = ? AND ended_at > ? "
        "AND NOT EXISTS (SELECT 1 FROM member_runs WHERE swarm_id = r.swarm_id AND member = r.member "
        "AND id > r.id)",
        (swarm_id, _AWAITS_STOP, now - SILENT_FLOOR_SECONDS),
    )
    return frozenset(str(row["member"]) for row in rows)


def _resumed_by(
    conn: sqlite3.Connection, entry: _MessageInsert, roster: Mapping[str, MemberRecord]
) -> dict[str, str | None]:
    """Each stopped Member that can be resumed, with its manager while that one can do it, or None."""
    from .projection import load_questions  # noqa: PLC0415 - it imports this module

    free = entry.free_managers(conn) if entry.free_managers is not None else ()
    led = [member for member in roster.values() if member.manager in free]
    asked = load_questions(conn, entry.swarm_id, led, _run_times(conn, entry.swarm_id)) if led else {}
    ask_lead = {name for name, question in asked.items() if question.is_open}
    held = _held_members(conn, entry.swarm_id, entry.now)
    return {
        name: member.manager if member.manager in free and name not in ask_lead else None
        for name, member in roster.items()
        if member.run_state == "stopped" and name not in held
    }


def _who_resumes(leaders: Collection[str | None], them: str, author: str) -> str:
    leader = next(iter(leaders)) if len(leaders) == 1 else None
    if leader is None:
        return f"the Lead resumes {them}. Ask @{COORDINATOR_NAME} to do that."
    if leader == author:
        return (
            f"you resume {them} with delegate_task(action='continue'). "
            f"When that is not available, ask @{COORDINATOR_NAME}."
        )
    return f"@{leader} resumes {them}. Ask @{leader} to do that."


def _reach_warnings(
    parsed: ParsedReferences,
    reached: Sequence[str],
    author: str,
    roster: Mapping[str, MemberRecord],
    resumed_by: Mapping[str, str | None],
) -> list[str]:
    """Whom the calls of a post did not reach, or reached by surprise: at most one line for each kind.

    `resumed_by` has each stopped Member that can be resumed, with the manager that does it now, or None.
    """
    by_lead = author == COORDINATOR_NAME
    others = [name for name, record in roster.items() if record.run_state != "killed" and name != author]
    killed = [name for name in parsed.members if roster[name].run_state == "killed"]
    stopped = [name for name in parsed.members if name in resumed_by]
    warnings: list[str] = []
    if (killed or parsed.mention_all) and not (others if parsed.mention_all else {*reached} - {author}):
        warnings.append("This post reaches nobody live.")
    if killed:
        gets = "is killed and gets" if len(killed) == 1 else "are killed and get"
        advice = "Enlist a new Member for it." if by_lead else f"Ask @{COORDINATOR_NAME} for a new slot."
        warnings.append(f"{_few(killed)} {gets} no work. {advice}")
    if stopped:
        reads, them = (
            ("is stopped and reads", "it") if len(stopped) == 1 else ("are stopped and read", "them")
        )
        advice = (
            f"you resume {them} with delegate_task(action='continue'). "
            "When that is not available, enlist a new Member."
            if by_lead
            else _who_resumes({resumed_by[name] for name in stopped}, them, author)
        )
        warnings.append(f"{_few(stopped)} {reads} this only after {advice}")
    if parsed.mention_all:
        return warnings

    missed = tuple({*others} - {*reached})
    single = []
    for name in parsed.members:
        group = f"{name}-"
        if hidden := sorted(other for other in missed if other.startswith(group)):
            who = "nobody" if roster[name].run_state == "killed" else f"@{name}"
            single.append(f"@{name} is one Member, not a group. Reached: {who}. Not reached: {_few(hidden)}.")
    deep = []
    for prefix, names in parsed.groups:
        live = [name for name in names if roster[name].run_state != "killed"]
        if any("-" in name[len(prefix) + 1 :] for name in live):
            deep.append(f"@{prefix} is a group of more than one level. It reached {_few(live, limit=8)}.")
    for lines in (single, deep):
        if lines:
            more = [f"The same for {len(lines) - 3} more names."] if len(lines) > 3 else []
            warnings.append(" ".join([*lines[:3], *more]))
    return warnings


def _reading_warnings(parsed: ParsedReferences, later: Sequence[int]) -> list[str]:
    """What the text of a post looks like it says but does not: names that are too long, later posts."""
    warnings = []
    if long := parsed.overlong_mentions:
        tail = "so it calls nobody. Put it in backticks when it is not a name"
        if len(long) > 1:
            tail = "so they call nobody. Put them in backticks when they are not names"
        be = "is" if len(long) == 1 else "are"
        warnings.append(f"{_few(long, 'names')} {be} longer than {MAX_HANDLE_CHARS} characters, {tail}")
    if later:
        warnings.append(
            f"Not cited: {_seq_list(later)}. No earlier post has that number. "
            f"For an issue or a pull request write: issue {later[0]}"
        )
    return warnings


def _refuse_unknown_names(texts: Sequence[UnknownNames], roster: Mapping[str, MemberRecord]) -> None:
    """Refuse, before any of them is stored, texts written now that call names outside the roster."""
    if wrong := tuple(text for text in texts if text.names):
        live = tuple(name for name, record in roster.items() if record.run_state != "killed")
        raise UnknownNamesError(wrong, tuple(roster), live)


_PAST_THE_BOARD = (
    "The Lead gave `{}` a new instruction outside the Board. Its brief alone no longer says what it has to "
    "do; its [done] must."
)


def _managers_in_lane(name: str, roster: Mapping[str, MemberRecord]) -> list[str]:
    """Who leads this Member, from its manager up to the sub-coordinator. Empty outside a Lane."""
    managers: list[str] = []
    while (boss := roster[name].manager) is not None and boss in roster and boss not in managers:
        managers.append(boss)
        name = boss
    return managers if managers and managers[-1] in lane_leads(roster.values()) else []


def _working_above(called: Sequence[str], roster: Mapping[str, MemberRecord]) -> list[str]:
    """Who learns in a Lane that the Lead wrote to these Members, before he judges what they did."""
    if all(m.manager is None for m in roster.values()):
        return []
    above = dict.fromkeys(boss for name in called for boss in _managers_in_lane(name, roster))
    return [name for name in above if name not in called and roster[name].run_state == "running"]


def _insert_message(
    conn: sqlite3.Connection,
    entry: _MessageInsert,
    roster: Mapping[str, MemberRecord],
    parsed: ParsedReferences | None = None,
) -> _InsertedMessage:
    parsed = parsed or parse_references(entry.text, roster=roster)
    live_mentions: list[str] = []
    killed_mentions: list[str] = []
    stopped_mentions: list[str] = []
    for target in parsed.members:
        target_rec = roster[target]
        if target_rec.run_state == "killed":
            killed_mentions.append(target)
        else:
            live_mentions.append(target)
            if target_rec.run_state == "stopped":
                stopped_mentions.append(target)

    if entry.author == COORDINATOR_NAME and entry.kind == "post":
        live_mentions += _working_above(live_mentions, roster)
    if entry.mention_first is not None:
        live_mentions = [entry.mention_first, *(m for m in live_mentions if m != entry.mention_first)]

    cited = (seq for seq in parsed.seq_refs if seq < entry.seq)
    combined_refs = tuple(dict.fromkeys([*cited, *entry.refs]))
    message = MessageRecord(
        swarm_id=entry.swarm_id,
        seq=entry.seq,
        author=entry.author,
        kind=entry.kind,
        text=entry.text,
        mentions=tuple(live_mentions),
        mention_all=parsed.mention_all,
        refs=combined_refs,
        created_at=entry.now,
    )
    _store_message(conn, message)
    # After the post is stored, because it is a sign of life of its author.
    resumed_by = _resumed_by(conn, entry, roster) if stopped_mentions else {}
    if entry.resumes is not None:
        resumed_by.pop(entry.resumes, None)
    warnings = _reach_warnings(parsed, live_mentions, entry.author, roster, resumed_by)
    warnings += _reading_warnings(parsed, [seq for seq in parsed.seq_refs if seq >= entry.seq])
    return _InsertedMessage(
        message=message,
        warnings=tuple(warnings),
        unknown_mentions=parsed.unknown_mentions,
        killed_mentions=tuple(killed_mentions),
        stopped_mentions=tuple(stopped_mentions),
    )


def _store_member_briefs(  # noqa: PLR0913 - keyword-only facts of the one write
    conn: sqlite3.Connection,
    swarm_id: str,
    members: Sequence[MemberSpec],
    *,
    head_seq: int,
    now: int,
    free_managers: _FreeManagers | None = None,
) -> tuple[int, list[str]]:
    """Insert optional public briefs in wave order and update each Member's brief_seq.

    Returns the head_seq and the warnings about the briefs.
    """
    warnings: list[str] = []
    if not any(spec.brief is not None for spec in members):
        return head_seq, warnings
    roster_rows = conn.execute("SELECT * FROM members WHERE swarm_id = ?", (swarm_id,)).fetchall()
    roster = {str(r["name"]): _parse_member(r) for r in roster_rows}
    parsed = {m.name: parse_references(m.brief, roster=roster) for m in members if m.brief is not None}
    _refuse_unknown_names(
        [
            UnknownNames(m.brief, parsed[m.name].unknown_mentions, brief=place, member=m.name)
            for place, m in enumerate(members, 1)
            if m.brief is not None
        ],
        roster,
    )
    for spec in members:
        if spec.brief is None:
            continue
        head_seq += 1
        inserted = _insert_message(
            conn,
            _MessageInsert(
                swarm_id=swarm_id,
                seq=head_seq,
                author=COORDINATOR_NAME,
                kind="brief",
                text=spec.brief,
                now=now,
                mention_first=spec.name,
                resumes=spec.manager,
                free_managers=free_managers,
            ),
            roster,
            parsed[spec.name],
        )
        warnings += (f"Brief of @{spec.name}: {warning}" for warning in inserted.warnings)
        conn.execute(
            "UPDATE members SET brief_seq = ? WHERE swarm_id = ? AND name = ?",
            (head_seq, swarm_id, spec.name),
        )
    return head_seq, warnings


@dataclass(frozen=True, slots=True)
class _DecisionPost:
    """The Board post and audit row that go with one write to the `decisions` table."""

    text: str
    action: str
    detail: Mapping[str, Any]
    author: str = COORDINATOR_NAME
    kind: MessageKind = "post"
    mentions: tuple[str, ...] = ()
    refs: tuple[int, ...] = ()


def _announce_decision(conn: sqlite3.Connection, swarm: SwarmRecord, post: _DecisionPost, now: int) -> None:
    """Append the post, move the Swarm on and audit the write, in the caller's transaction."""
    prev_states = _prepare_plan_states(
        conn, swarm, now, _moved_by_post(post.author, post.text, post.mentions)
    )
    seq = swarm.head_seq + 1
    _store_message(
        conn,
        MessageRecord(
            swarm_id=swarm.id,
            seq=seq,
            author=post.author,
            kind=post.kind,
            text=validate_post_text(post.text),
            mentions=post.mentions,
            mention_all=False,
            refs=post.refs,
            created_at=now,
        ),
    )
    conn.execute(
        "UPDATE swarms SET head_seq = ?, rev = ?, updated_at = ? WHERE id = ?",
        (seq, swarm.rev + 1, now, swarm.id),
    )
    _insert_audit(conn, _AuditEntry(swarm.id, now, post.author, post.action, {**post.detail, "seq": seq}))
    _record_plan_events(conn, swarm.id, now, prev_states)


def _load_open_decision(conn: sqlite3.Connection, swarm_id: str, n: int) -> DecisionRecord:
    record = load_decision(conn, swarm_id, n)
    if record.status != "open":
        raise ConflictError(f"Decision D{n} is {record.status}, not open")
    return record


def _waiting_check(record: DecisionRecord) -> DecisionCheck:
    """The check that a result ends: a result nobody asked for is refused, so none is ever recorded twice."""
    if record.check is None or not is_being_checked(record):
        raise ConflictError(f"No check waits on D{record.n}: it takes no result, so leave check out")
    return record.check


def _store_check(conn: sqlite3.Connection, swarm_id: str, n: int, check: DecisionCheck) -> None:
    """Write `check` beside the request for context, which stays as it is."""
    context, _ = load_requests(conn, swarm_id, n)
    conn.execute(
        "UPDATE decisions SET batch_key = ? WHERE swarm_id = ? AND n = ?",
        (dump_requests(context, check), swarm_id, n),
    )


def _require_evidence_posts(swarm: SwarmRecord, body: DecisionBody) -> None:
    for index, item in enumerate(body.evidence):
        # Seqs are gapless and posts are never deleted, so the head bounds the Board.
        if item.kind == "post" and int(item.ref) > swarm.head_seq:
            raise NoSuchPostError(
                f"evidence[{index}].ref: #{item.ref} is not a post on this Board",
            )


def _reject_rounds(
    conn: sqlite3.Connection, swarm_id: str, roles: Mapping[str, MemberRole]
) -> tuple[RejectRound, ...]:
    """Tally the deliveries that the verifiers of this Swarm rejected (no stored counter)."""
    verifiers = [name for name, role in roles.items() if role == "verifier"]
    if not verifiers:
        return ()
    rows = conn.execute(
        f"SELECT * FROM messages WHERE swarm_id = ? AND author IN ({','.join('?' * len(verifiers))}) "
        "ORDER BY seq ASC",
        (swarm_id, *verifiers),
    ).fetchall()
    if not any("REJECT @" in row["text"] for row in rows):
        return ()
    return tally_rejects(map(_parse_message, rows), roles, _delivery_facts(conn, swarm_id))


def _delivery_facts(conn: sqlite3.Connection, swarm_id: str) -> DeliveryFacts:
    dones = conn.execute(
        "SELECT author, seq, created_at, text FROM messages "
        "WHERE swarm_id = ? AND text LIKE '%[done]%' ORDER BY seq",
        (swarm_id,),
    )
    return DeliveryFacts(_dones_in(dones), _run_times(conn, swarm_id))


def _dones_in(posts: Iterable[Any]) -> dict[str, list[tuple[int, int]]]:
    """The number and the time of each `[done]` among these rows of posts, by its author."""
    dones: dict[str, list[tuple[int, int]]] = {}
    for post in posts:
        if opens_with_done(post["text"]):
            dones.setdefault(post["author"], []).append((post["seq"], post["created_at"]))
    return dones


def _run_times(conn: sqlite3.Connection, swarm_id: str) -> dict[str, list[tuple[int, int | None]]]:
    """The start and the end of each Run, by Member."""
    times: dict[str, list[tuple[int, int | None]]] = {}
    for member, start, end in conn.execute(
        "SELECT member, started_at, ended_at FROM member_runs WHERE swarm_id = ?", (swarm_id,)
    ):
        times.setdefault(member, []).append((start, end))
    return times


class SwarmBoard:
    """High-level durable Swarm Board API backed by SQLite."""

    def __init__(
        self,
        db: SwarmDB | str | Path,
        *,
        clock: Callable[[], float] = time.time,
        max_live_members: int = DEFAULT_MAX_LIVE_MEMBERS,
        stall_minutes: int | None = None,
    ) -> None:
        self._db = db if isinstance(db, SwarmDB) else SwarmDB(db)
        self._clock = clock
        self._max_live_members = max_live_members
        self._stall_minutes = stall_minutes

    def _joined(self, conn: sqlite3.Connection) -> SwarmBoard:
        """This Board on a connection that is already open."""
        return SwarmBoard(
            JoinedDB(self._db, conn),
            clock=self._clock,
            max_live_members=self._max_live_members,
            stall_minutes=self._stall_minutes,
        )

    def _free_managers(self, swarm: SwarmRecord, now: int) -> _FreeManagers:
        # Local import, as in `_owner_states`.
        from .projection import DEFAULT_STALL_MINUTES, load_free_managers  # noqa: PLC0415

        return lambda conn: load_free_managers(
            conn,
            swarm,
            now=now,
            stall_minutes=DEFAULT_STALL_MINUTES if self._stall_minutes is None else self._stall_minutes,
            host_started_at=self._db.host_started_at(),
        )

    @property
    def db(self) -> SwarmDB:
        return self._db

    def _now(self) -> int:
        return int(self._clock())

    def in_one_read(self, act: Callable[[SwarmBoard], T]) -> T:
        """Run `act`, which only reads, with a Board whose reads all share one connection."""
        return self._db.read(lambda conn: act(self._joined(conn)))

    def in_one_transaction(self, act: Callable[[SwarmBoard], T], *, tell: bool = True) -> T:
        """Run `act` with a Board whose reads and writes all share one write transaction."""
        return self._db.write_transaction(
            lambda conn: act(self._joined(conn)),
            tell=tell,
        )

    def inspect_health(self) -> DBHealth:
        return self._db.inspect_health()

    def create_swarm(  # noqa: PLR0913 - keyword-only
        self,
        spec: SwarmSpec,
        *,
        member_models_effective: str | None = None,
        warnings: list[str] | None = None,
        can_lead: CanLead | None = None,
        divided: list[Division] | None = None,
        lane_lead: LaneLead | None = None,
    ) -> SwarmRecord:
        """Create an active Swarm, auto-register coordinator, and enlist optional Wave 1 Members.

        The warnings about the briefs go into `warnings`. With `can_lead` the Swarm is divided: producers lead
        the checkers that name them, now and in each later call that has it. `divided` gets who leads whom.
        With `lane_lead` too, producers get a sub-coordinator, which that makes and which takes no seat.
        """
        title = _require_non_empty(spec.title, "title")
        lead_session_id = _require_non_empty(spec.lead_session_id, "lead_session_id")
        lead_conversation_id = _require_non_empty(spec.lead_conversation_id, "lead_conversation_id")
        profile = _require_non_empty(spec.profile, "profile")
        clean_plan = validate_written_plan(spec.plan) if spec.plan is not None else {}
        for member in spec.members:
            if member.thread is not None:
                raise ValidationError(
                    f"thread and task for member {member.name!r} are accepted only by enlist; "
                    "at start, put its task in the plan"
                )
        cap = spec.max_live_members if spec.max_live_members is not None else self._max_live_members
        if cap < 1:
            raise ValidationError("max_live_members must be >= 1")
        if len(spec.members) > cap:
            raise SeatLimitError(wanted=len(spec.members), limit=cap, used=0)

        swarm_id = f"sw_{secrets.token_hex(6)}"
        now = self._now()
        plan_json = json.dumps(clean_plan, ensure_ascii=False, separators=(",", ":"))

        def _tx(conn: sqlite3.Connection) -> SwarmRecord:
            validated_members = _validate_member_specs(name_wave(spec.members, set()), {})
            _refuse_overlapping_write_sets((), validated_members)
            validated_members = _with_managers(
                conn, swarm_id, validated_members, can_lead=can_lead, divided=divided, lane_lead=lane_lead
            )
            try:
                conn.execute(
                    "INSERT INTO swarms "
                    "(id, title, goal, plan_json, state, lead_session_id, lead_conversation_id, "
                    "surface, profile, head_seq, rev, created_at, updated_at, closed_at, "
                    "thread_times_enabled) "
                    "VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, 0, 1, ?, ?, NULL, 1)",
                    (
                        swarm_id,
                        title,
                        spec.goal,
                        plan_json,
                        lead_session_id,
                        lead_conversation_id,
                        spec.surface,
                        profile,
                        now,
                        now,
                    ),
                )
            except sqlite3.IntegrityError as exc:
                raise ConflictError("This Lead session already has an active Swarm") from exc

            conn.execute(
                "INSERT INTO members "
                "(swarm_id, name, role, option_hint, workspace_policy, owned_paths_json, "
                "brief_seq, run_state, subagent_id, child_session_id, killed_at, created_at, updated_at) "
                "VALUES (?, ?, 'coordinator', NULL, 'inherit', '[]', NULL, 'running', "
                "NULL, NULL, NULL, ?, ?)",
                (swarm_id, COORDINATOR_NAME, now, now),
            )
            conn.execute(
                "INSERT INTO cursors (swarm_id, member, last_read_seq, updated_at) VALUES (?, ?, 0, ?)",
                (swarm_id, COORDINATOR_NAME, now),
            )

            for m_spec in validated_members:
                paths_json = json.dumps(list(m_spec.owned_paths), ensure_ascii=False, separators=(",", ":"))
                conn.execute(
                    "INSERT INTO members "
                    "(swarm_id, name, role, option_hint, workspace_policy, owned_paths_json, "
                    "brief_seq, run_state, subagent_id, child_session_id, killed_at, created_at, updated_at, "
                    "manager) VALUES (?, ?, ?, ?, ?, ?, NULL, 'planned', NULL, NULL, NULL, ?, ?, ?)",
                    (
                        swarm_id,
                        m_spec.name,
                        m_spec.role,
                        m_spec.option_hint,
                        m_spec.workspace_policy,
                        paths_json,
                        now,
                        now,
                        m_spec.manager,
                    ),
                )
                conn.execute(
                    "INSERT INTO cursors (swarm_id, member, last_read_seq, updated_at) VALUES (?, ?, 0, ?)",
                    (swarm_id, m_spec.name, now),
                )

            head_seq, said = _store_member_briefs(conn, swarm_id, validated_members, head_seq=0, now=now)
            if warnings is not None:
                warnings[:] = said
            if head_seq > 0:
                conn.execute(
                    "UPDATE swarms SET head_seq = ? WHERE id = ?",
                    (head_seq, swarm_id),
                )

            enlisted_names = [m.name for m in validated_members]
            start_detail: dict[str, Any] = {
                "member_count": len(enlisted_names),
                "surface": spec.surface,
                **plan_audit_summary(clean_plan),
            }
            if spec.member_models is not None:
                start_detail["member_models"] = spec.member_models
                if member_models_effective is not None:
                    start_detail["member_models_effective"] = member_models_effective
                start_detail["members"] = enlisted_names
                start_detail["options"] = [m.option for m in validated_members]
            if can_lead is not None:
                division = "checkers" if lane_lead is None else _LANES
                start_detail["division"] = division
                if not _audit_detail_fits(start_detail):  # too many names for one row; this fact must stay
                    start_detail = {"member_count": len(enlisted_names), "division": division}
            _insert_audit(
                conn,
                _AuditEntry(
                    swarm_id=swarm_id,
                    at=now,
                    actor=COORDINATOR_NAME,
                    action="swarm_start",
                    detail=start_detail,
                ),
            )
            _sync_plan_keys(conn, swarm_id, {}, clean_plan)
            _record_plan_events(conn, swarm_id, now, _NO_PLAN_BEFORE)
            return _load_swarm_or_raise(conn, swarm_id)

        return self._db.write_transaction(_tx)

    def enlist_members(  # noqa: PLR0913 - keyword-only routing metadata preserves callers
        self,
        swarm_id: str,
        members: Sequence[MemberSpec],
        *,
        actor: str = COORDINATOR_NAME,
        max_live_members: int | None = None,
        member_models: str | None = None,
        member_models_effective: str | None = None,
        warnings: list[str] | None = None,
        can_lead: CanLead | None = None,
        divided: list[Division] | None = None,
        lane_lead: LaneLead | None = None,
    ) -> tuple[MemberRecord, ...]:
        """Enlist one or more named Members into an active Swarm; `warnings` gets those about the briefs.

        `can_lead`, `divided` and `lane_lead` work as in `create_swarm`, in a Swarm that started with them.
        """
        if not members:
            raise ValidationError("members must be non-empty")
        cap = max_live_members if max_live_members is not None else self._max_live_members
        if cap < 1:
            raise ValidationError("max_live_members must be >= 1")
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> tuple[MemberRecord, ...]:
            swarm = _load_swarm_or_raise(conn, swarm_id, require_active=True)
            existing_rows = conn.execute("SELECT * FROM members WHERE swarm_id = ?", (swarm_id,)).fetchall()
            existing = {str(r["name"]): _parse_member(r) for r in existing_rows}

            validated = _validate_member_specs(name_wave(members, set(existing)), existing)
            _refuse_overlapping_write_sets(tuple(existing.values()), validated)
            validated, existing = _divide_wave(
                conn,
                swarm_id,
                new=validated,
                existing=existing,
                now=now,
                can_lead=can_lead,
                divided=divided,
                lane_lead=lane_lead,
            )

            used = seats_used(existing.values(), _load_waiting_managers(conn, swarm_id, existing.values()))
            if used + len(members) > cap:
                raise SeatLimitError(wanted=len(members), limit=cap, used=used)
            moved = {spec.name for spec in validated}
            for spec in validated:
                if spec.brief is not None:
                    moved |= _moved_by_post(COORDINATOR_NAME, spec.brief, existing)
            prev_states = _prepare_plan_states(
                conn, swarm, now, moved, plan_changes=any(spec.thread is not None for spec in validated)
            )
            # A late Member starts at the briefs of its Wave. The first Wave has the whole Board.
            after_seq = swarm.head_seq if existing.keys() - {COORDINATOR_NAME} else 0

            for spec in validated:
                paths_json = json.dumps(list(spec.owned_paths), ensure_ascii=False, separators=(",", ":"))
                conn.execute(
                    "INSERT INTO members "
                    "(swarm_id, name, role, option_hint, workspace_policy, owned_paths_json, "
                    "brief_seq, run_state, subagent_id, child_session_id, killed_at, created_at, updated_at, "
                    "manager) VALUES (?, ?, ?, ?, ?, ?, NULL, 'planned', NULL, NULL, NULL, ?, ?, ?)",
                    (
                        swarm_id,
                        spec.name,
                        spec.role,
                        spec.option_hint,
                        spec.workspace_policy,
                        paths_json,
                        now,
                        now,
                        spec.manager,
                    ),
                )
                conn.execute(
                    "INSERT INTO cursors (swarm_id, member, last_read_seq, updated_at) VALUES (?, ?, ?, ?)",
                    (swarm_id, spec.name, after_seq, now),
                )

            head_seq, said = _store_member_briefs(
                conn,
                swarm_id,
                validated,
                head_seq=swarm.head_seq,
                now=now,
                free_managers=self._free_managers(swarm, now),
            )
            if warnings is not None:
                warnings[:] = said

            created: list[MemberRecord] = []
            for spec in validated:
                row = conn.execute(
                    "SELECT * FROM members WHERE swarm_id = ? AND name = ?",
                    (swarm_id, spec.name),
                ).fetchone()
                assert row is not None
                created.append(_parse_member(row))

            conn.execute(
                "UPDATE swarms SET head_seq = ?, rev = rev + 1, updated_at = ? WHERE id = ?",
                (head_seq, now, swarm_id),
            )
            enlisted_names = [s.name for s in validated]
            enlist_detail: dict[str, Any] = {
                "members": list(enlisted_names),
                "count": len(enlisted_names),
            }
            if after_seq:
                enlist_detail["after_seq"] = after_seq
            if member_models is not None:
                enlist_detail["member_models"] = member_models
                if member_models_effective is not None:
                    enlist_detail["member_models_effective"] = member_models_effective
                enlist_detail["options"] = [s.option for s in validated]
            if after_seq and not _audit_detail_fits(enlist_detail):
                # A Wave with too many names for one row: its start stays known, by the second of the enlist.
                enlist_detail = {"count": len(enlisted_names), "after_seq": after_seq}
            _insert_audit(
                conn,
                _AuditEntry(
                    swarm_id=swarm_id,
                    at=now,
                    actor=actor,
                    action="enlist",
                    detail=enlist_detail,
                ),
            )
            placed_plan = _place_enlisted_in_threads(
                conn, swarm, validated, _AuditEntry(swarm_id, now, actor, "plan_revision", {})
            )
            if placed_plan is not None:
                _sync_plan_keys(conn, swarm_id, swarm.plan, placed_plan)
            _record_plan_events(conn, swarm_id, now, prev_states)
            return tuple(created)

        return self._db.write_transaction(_tx)

    def update_plan(
        self,
        swarm_id: str,
        plan: Mapping[str, Any],
        *,
        actor: str = COORDINATOR_NAME,
    ) -> SwarmRecord:
        """Update swarms.plan_json and append a structural plan_revision event to History."""
        clean_plan = validate_written_plan(plan)
        plan_json = json.dumps(clean_plan, ensure_ascii=False, separators=(",", ":"))
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> SwarmRecord:
            swarm = _load_swarm_or_raise(conn, swarm_id, require_active=True)
            prev_states = _prepare_plan_states(conn, swarm, now, plan_changes=True)
            new_rev = swarm.rev + 1
            conn.execute(
                "UPDATE swarms SET plan_json = ?, rev = ?, updated_at = ? WHERE id = ?",
                (plan_json, new_rev, now, swarm_id),
            )
            _insert_audit(
                conn,
                _AuditEntry(
                    swarm_id=swarm_id,
                    at=now,
                    actor=actor,
                    action="plan_revision",
                    detail=plan_audit_summary(clean_plan),
                ),
            )
            _sync_plan_keys(conn, swarm_id, swarm.plan, clean_plan)
            _record_plan_events(conn, swarm_id, now, prev_states)
            return _load_swarm_or_raise(conn, swarm_id)

        return self._db.write_transaction(_tx)

    def rename_swarm(self, swarm_id: str, title: str, *, actor: str = COORDINATOR_NAME) -> SwarmRecord:
        """Give an active Swarm another title of one line; the title it already has writes nothing."""
        clean = _require_non_empty(title, "title")
        if len(clean.splitlines()) > 1:
            raise ValidationError("title must be one line")
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> SwarmRecord:
            swarm = _load_swarm_or_raise(conn, swarm_id, require_active=True)
            if swarm.title == clean:
                return swarm
            conn.execute(
                "UPDATE swarms SET title = ?, rev = rev + 1, updated_at = ? WHERE id = ?",
                (clean, now, swarm_id),
            )
            _insert_audit(conn, _AuditEntry(swarm_id, now, actor, "rename", {"title_chars": len(clean)}))
            return _load_swarm_or_raise(conn, swarm_id)

        return self._db.write_transaction(_tx)

    def kill_member(
        self,
        swarm_id: str,
        member: str,
        *,
        actor: str = COORDINATOR_NAME,
        reason: str | None = None,
    ) -> MemberRecord:
        """Permanently mark a non-coordinator Member as killed (name never recycled)."""
        if member == COORDINATOR_NAME:
            raise ValidationError(
                "Cannot kill the coordinator member", step="Name a Member that you enlisted."
            )
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> MemberRecord:
            swarm = _load_swarm_or_raise(conn, swarm_id, require_active=True)
            row = conn.execute(
                "SELECT * FROM members WHERE swarm_id = ? AND name = ?",
                (swarm_id, member),
            ).fetchone()
            if row is None:
                raise NotFoundError(f"Member {member!r} not found in Swarm {swarm_id!r}")
            current = _parse_member(row)
            if current.run_state == "killed":
                return current
            prev_states = _prepare_plan_states(conn, swarm, now, {member})

            conn.execute(
                "UPDATE members SET run_state = 'killed', killed_at = ?, updated_at = ? "
                "WHERE swarm_id = ? AND name = ?",
                (now, now, swarm_id, member),
            )
            conn.execute(
                "UPDATE swarms SET rev = rev + 1, updated_at = ? WHERE id = ?",
                (now, swarm_id),
            )
            _insert_audit(
                conn,
                _AuditEntry(
                    swarm_id=swarm_id,
                    at=now,
                    actor=actor,
                    action="kill",
                    detail={"member": member, "previous_state": current.run_state},
                ),
            )
            _make_direct(conn, _led_by(conn, swarm_id, member), now, actor, "retired")
            _record_plan_events(conn, swarm_id, now, prev_states)
            updated = conn.execute(
                "SELECT * FROM members WHERE swarm_id = ? AND name = ?",
                (swarm_id, member),
            ).fetchone()
            assert updated is not None
            return _parse_member(updated)

        return self._db.write_transaction(_tx)

    def close_swarm(
        self,
        swarm_id: str,
        *,
        state: Literal["closed", "abandoned"] = "closed",
        actor: str = COORDINATOR_NAME,
        summary: str | None = None,
        source: str | None = None,
    ) -> SwarmRecord:
        """Close or abandon an active Swarm: withdraw its open Decisions, append a system [done] marker."""
        if state not in ("closed", "abandoned"):
            raise ValidationError(f"Invalid close state {state!r}")
        now = self._now()
        suffix = f" from {source}" if source else ""
        text = f"[done] Swarm {state}{suffix}." if not summary else f"[done] Swarm {state}{suffix}: {summary}"
        validate_post_text(text)

        def _tx(conn: sqlite3.Connection) -> SwarmRecord:
            swarm = _load_swarm_or_raise(conn, swarm_id, require_active=True)
            prev_states = _prepare_plan_states(conn, swarm, now, {COORDINATOR_NAME})
            new_seq = swarm.head_seq + 1
            new_rev = swarm.rev + 1
            conn.execute(
                "INSERT INTO messages "
                "(swarm_id, seq, author, kind, text, mentions_json, mention_all, refs_json, created_at) "
                "VALUES (?, ?, ?, 'system', ?, '[]', 0, '[]', ?)",
                (swarm_id, new_seq, SYSTEM_AUTHOR, text, now),
            )
            conn.execute(
                "UPDATE swarms SET state = ?, head_seq = ?, rev = ?, updated_at = ?, closed_at = ? "
                "WHERE id = ?",
                (state, new_seq, new_rev, now, now, swarm_id),
            )
            detail: dict[str, Any] = {"head_seq": new_seq, "has_summary": bool(summary and summary.strip())}
            withdrawn = conn.execute(
                "UPDATE decisions SET status = 'withdrawn', withdraw_reason = ?, withdrawn_at = ?, "
                "updated_at = ? WHERE swarm_id = ? AND status = 'open'",
                (SWARM_CLOSED_REASON, now, now, swarm_id),
            ).rowcount
            if withdrawn:
                detail["decisions_withdrawn"] = withdrawn
            remove_pictures(conn, swarm_id)
            _insert_audit(
                conn,
                _AuditEntry(swarm_id=swarm_id, at=now, actor=actor, action="close", detail=detail),
            )
            _record_plan_events(conn, swarm_id, now, prev_states)
            return _load_swarm_or_raise(conn, swarm_id)

        return self._db.write_transaction(_tx)

    def post_message(self, swarm_id: str, draft: MessageDraft) -> PostResult:
        """Append a message to the Board atomically, allocating gapless #seq and resolving @mentions."""
        text = validate_post_text(draft.text)
        if draft.kind not in VALID_MESSAGE_KINDS:
            raise ValidationError(f"Invalid message kind {draft.kind!r}")
        for ref in draft.refs:
            if ref < 1:
                raise ValidationError(f"Invalid explicit seq reference {ref}")
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> PostResult:
            swarm = _load_swarm_or_raise(conn, swarm_id, require_active=True)
            member_rows = conn.execute("SELECT * FROM members WHERE swarm_id = ?", (swarm_id,)).fetchall()
            roster = {str(r["name"]): _parse_member(r) for r in member_rows}

            if draft.author != SYSTEM_AUTHOR:
                author_rec = roster.get(draft.author)
                if author_rec is None:
                    raise NotFoundError(f"Author {draft.author!r} is not a member of Swarm {swarm_id!r}")
                if author_rec.run_state == "killed":
                    raise AuthorizationError(f"Killed member {draft.author!r} cannot post to the Board")
            new_seq = swarm.head_seq + 1
            if later := [ref for ref in draft.refs if ref >= new_seq]:
                known = later[0] <= MAX_SEQ
                raise ValidationError(
                    f"refs has {first_of([post_label(ref) for ref in later], 5)}, but this post would be "
                    f"#{new_seq} and can only cite an earlier one",
                    step="Leave the number out of refs; for an issue or a pull request write "
                    f"issue {later[0]} in the text."
                    if known
                    else "Leave the number out of refs.",
                )
            parsed = parse_references(text, roster=roster)
            if draft.author != SYSTEM_AUTHOR:
                _refuse_unknown_names([UnknownNames(text, parsed.unknown_mentions)], roster)
            prev_states = _prepare_plan_states(conn, swarm, now, _moved_by_post(draft.author, text, roster))

            new_rev = swarm.rev + 1
            inserted = _insert_message(
                conn,
                _MessageInsert(
                    swarm_id=swarm_id,
                    seq=new_seq,
                    author=draft.author,
                    kind=draft.kind,
                    text=text,
                    now=now,
                    refs=draft.refs,
                    mention_first=None,
                    free_managers=self._free_managers(swarm, now),
                ),
                roster,
                parsed,
            )
            counted = None
            if draft.count is not None:
                tasks = keyed_tasks(swarm.plan, _load_plan_key_rows(conn, swarm_id), roster)
                counted = store_count(conn, inserted.message, tasks, draft.count)
            head_seq = new_seq
            changed: tuple[RejectRound, ...] = ()
            roles = {name: rec.role for name, rec in roster.items()}
            if is_verdict(inserted.message, roles) and parse_rejects(text, roster=roles):
                changed = tuple(r for r in _reject_rounds(conn, swarm_id, roles) if new_seq in r.seqs)
                for reached in changed:
                    if reached.cap_reached_now:
                        head_seq += 1
                        # A producer that leads this checker would start the next round itself.
                        own = roster[draft.author].manager == reached.producer
                        manager = reached.producer if own else roster[reached.producer].manager
                        notice = cap_notice(reached, manager)
                        _insert_message(
                            conn,
                            _MessageInsert(swarm_id, head_seq, SYSTEM_AUTHOR, "system", notice, now),
                            roster,
                        )
            conn.execute(
                "UPDATE swarms SET head_seq = ?, rev = ?, updated_at = ? WHERE id = ?",
                (head_seq, new_rev, now, swarm_id),
            )
            _record_plan_events(conn, swarm_id, now, prev_states)
            return PostResult(
                message=inserted.message,
                rev=new_rev,
                warnings=inserted.warnings,
                unknown_mentions=inserted.unknown_mentions,
                killed_mentions=inserted.killed_mentions,
                stopped_mentions=inserted.stopped_mentions,
                reject_rounds=changed,
                count=counted,
            )

        return self._db.write_transaction(_tx)

    def post_once(
        self,
        swarm_id: str,
        draft: MessageDraft,
        key: str | None,
        answer: Callable[[SwarmBoard, PostResult], dict[str, Any]],
        *,
        picture: ImageFile | None = None,
    ) -> dict[str, Any]:
        """Store a post of a Member or the Lead and return its `answer`; a repeat of `key` gets the first one.

        The key, the post, its picture and the answer share one write transaction, so a refused post leaves
        no key and no picture.
        """
        if key is not None:
            validate_post_key(key)

        def _tx(conn: sqlite3.Connection) -> dict[str, Any]:
            if key is not None and (first := first_answer(conn, swarm_id, draft, key)) is not None:
                return first
            refuse_flood(conn, swarm_id, draft.author, self._now())
            board = self._joined(conn)
            # Bound first: Hermes' isolation audit flags any `<x>.post_message(...)` call as
            # ctx.post_message, which would wrongly mark this plugin in-process only.
            append = board.post_message
            result = append(swarm_id, draft)
            if picture is not None:
                store_picture(conn, result.message, picture)
            if copy := copy_warning(conn, result.message):
                result = replace(result, warnings=(*result.warnings, copy))
            told = answer(board, result)
            if key is not None:
                keep_answer(conn, result.message, draft, key, told)
            return told

        return self._db.write_transaction(_tx)

    def count_oversized_post(self, swarm_id: str, author: str, size: int) -> None:
        """Count one post that was refused for its size. No text is kept, and the revision stays."""

        def _tx(conn: sqlite3.Connection) -> None:
            row = conn.execute(
                "SELECT id, detail_redacted_json FROM audit_events "
                "WHERE swarm_id = ? AND actor = ? AND action = ?",
                (swarm_id, author, POST_TOO_LONG_ACTION),
            ).fetchone()
            if row is None:
                detail = {"count": 1, "largest_bytes": size}
                _insert_audit(conn, _AuditEntry(swarm_id, self._now(), author, POST_TOO_LONG_ACTION, detail))
                return
            kept = json.loads(row["detail_redacted_json"])
            detail = {"count": kept["count"] + 1, "largest_bytes": max(kept["largest_bytes"], size)}
            conn.execute(
                "UPDATE audit_events SET detail_redacted_json = ? WHERE id = ?",
                (serialize_audit_detail(detail), row["id"]),
            )

        self._db.write_transaction(_tx, tell=False)

    def ask_decision(self, swarm_id: str, fields: Mapping[str, Any]) -> DecisionRecord:
        """Store a new open Decision and announce it on the Board."""
        body = validate_decision(fields)
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> DecisionRecord:
            swarm = _load_swarm_or_raise(conn, swarm_id, require_active=True)
            _require_evidence_posts(swarm, body)
            if count_open_decisions(conn, swarm_id) >= MAX_OPEN_DECISIONS:
                raise ConflictError(
                    f"This Swarm already has {MAX_OPEN_DECISIONS} open Decisions",
                    step="Withdraw one before asking.",
                )
            last = conn.execute("SELECT MAX(n) FROM decisions WHERE swarm_id = ?", (swarm_id,)).fetchone()[0]
            n = (last or 0) + 1
            conn.execute(
                "INSERT INTO decisions "
                "(swarm_id, n, ask_seq, status, rev, body_json, details_md, created_at, updated_at) "
                "VALUES (?, ?, ?, 'open', 1, ?, ?, ?, ?)",
                (swarm_id, n, swarm.head_seq + 1, dump_body(body), body.details, now, now),
            )
            if body.images:
                store_images(conn, swarm_id, n, body.images)
            post = _DecisionPost(ask_text(n, body), "decision_ask", {"decision": n, "rev": 1})
            _announce_decision(conn, swarm, post, now)
            return load_decision(conn, swarm_id, n)

        return self._db.write_transaction(_tx)

    def revise_decision(
        self, swarm_id: str, n: int, fields: Mapping[str, Any], *, check: str | None = None
    ) -> DecisionRecord:
        """Replace the given fields of an open Decision and raise its revision.

        Images stay unless `fields` has new ones, which replace them all. A request for context ends here,
        and so does a check: with the result "changed" when `check` has the sentence that says so.
        A classification (see `is_classification`) keeps the revision, its time and both, and posts nothing.
        """
        require_number(n)
        note = validate_check_note(check) if check is not None else None
        if note is not None and is_classification(fields):
            raise ValidationError(
                "check says what changed in the question: give subject and blocks in a revision of their own"
            )
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> DecisionRecord:
            swarm = _load_swarm_or_raise(conn, swarm_id, require_active=True)
            record = _load_open_decision(conn, swarm_id, n)
            body = merge_decision(*load_body(conn, swarm_id, n), fields)
            if is_classification(fields):
                conn.execute(
                    "UPDATE decisions SET body_json = ? WHERE swarm_id = ? AND n = ?",
                    (dump_body(body), swarm_id, n),
                )
                conn.execute(
                    "UPDATE swarms SET rev = rev + 1, updated_at = ? WHERE id = ?",
                    (now, swarm_id),
                )
                entry = _AuditEntry(swarm_id, now, COORDINATOR_NAME, "decision_classify", {"decision": n})
                _insert_audit(conn, entry)
                return load_decision(conn, swarm_id, n)
            rev = record.rev + 1
            context, last_check = load_requests(conn, swarm_id, n)
            if note is not None:
                last_check = replace(
                    _waiting_check(record), rev=rev, result="changed", note=note, checked_at=now
                )
            elif last_check is not None:
                last_check = replace(last_check, note=None)
            requests = dump_requests(past_request(context) if context is not None else None, last_check)
            _require_evidence_posts(swarm, body)
            conn.execute(
                "UPDATE decisions SET rev = ?, body_json = ?, details_md = ?, batch_key = ?, updated_at = ? "
                "WHERE swarm_id = ? AND n = ?",
                (rev, dump_body(body), body.details, requests, now, swarm_id, n),
            )
            if body.images:
                store_images(conn, swarm_id, n, body.images)
            post = _DecisionPost(
                f"[decision] D{n} revised (rev {rev})", "decision_revise", {"decision": n, "rev": rev}
            )
            _announce_decision(conn, swarm, post, now)
            return load_decision(conn, swarm_id, n)

        return self._db.write_transaction(_tx)

    def withdraw_decision(
        self, swarm_id: str, n: int, reason: str, *, checked: bool = False
    ) -> DecisionRecord:
        """Take back an open Decision; `checked` when that is the result of the check that waits on it."""
        require_number(n)
        clean_reason = validate_check_note(reason) if checked else validate_withdraw_reason(reason)
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> DecisionRecord:
            swarm = _load_swarm_or_raise(conn, swarm_id, require_active=True)
            record = _load_open_decision(conn, swarm_id, n)
            if checked:
                check = replace(_waiting_check(record), result="withdrawn", checked_at=now)
                _store_check(conn, swarm_id, n, check)
            conn.execute(
                "UPDATE decisions SET status = 'withdrawn', withdraw_reason = ?, withdrawn_at = ?, "
                "updated_at = ? WHERE swarm_id = ? AND n = ?",
                (clean_reason, now, now, swarm_id, n),
            )
            post = _DecisionPost(
                f"[decision] D{n} withdrawn: {clean_reason}",
                "decision_withdraw",
                {"decision": n, "rev": record.rev},
            )
            _announce_decision(conn, swarm, post, now)
            return load_decision(conn, swarm_id, n)

        return self._db.write_transaction(_tx)

    def answer_decisions(self, swarm_id: str, batch: str, items: Sequence[AnswerItem]) -> AnswerBatch:
        """Record one Send of the operator; items that no longer match are skipped and reported."""
        clean = validate_answers(batch, items)
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> AnswerBatch:
            swarm = _load_swarm_or_raise(conn, swarm_id)
            records = {record.n: record for record in load_decisions(conn, swarm_id)}
            # Before the active check: a retry of a stored Send stays answerable after the Swarm closed.
            replay = load_replay(conn, swarm_id, batch, records, clean)
            if replay is not None:
                return replay
            if swarm.state != "active":
                raise ConflictError(f"Swarm {swarm_id!r} is {swarm.state}, not active")
            answer_seq = swarm.head_seq + 1
            answered: list[tuple[int, DecisionAnswer]] = []
            outcomes: list[AnswerOutcome] = []
            for item in clean:
                record = records.get(item.n)
                result = match_answer(record, item)
                outcomes.append(AnswerOutcome(item.n, result))
                if record is None or result != "answered":
                    continue
                answer = make_answer(record, item)
                conn.execute(
                    "UPDATE decisions SET status = 'answered', answer_json = ?, answer_seq = ?, "
                    "batch_key = ?, answered_at = ?, updated_at = ? "
                    "WHERE swarm_id = ? AND n = ? AND status = 'open' AND rev = ?",
                    (dump_answer(answer), answer_seq, batch, now, now, swarm_id, item.n, item.rev),
                )
                answered.append((item.n, answer))
            if not answered:
                return AnswerBatch(batch, None, tuple(outcomes), replayed=False)
            numbers = [n for n, _ in answered]
            post = _DecisionPost(
                answer_text(answered),
                "decision_answer",
                {"decisions": numbers, "skipped": len(clean) - len(numbers)},
                author=SYSTEM_AUTHOR,
                kind="system",
                mentions=(COORDINATOR_NAME,),
                refs=tuple(records[n].ask_seq for n in numbers),
            )
            _announce_decision(conn, swarm, post, now)
            return AnswerBatch(batch, answer_seq, tuple(outcomes), replayed=False)

        return self._db.write_transaction(_tx)

    def request_context(self, swarm_id: str, batch: str, item: ContextItem) -> AnswerBatch:
        """Record what the operator misses in one open Decision, which stays open."""
        clean = validate_context(batch, item)
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> AnswerBatch:
            swarm = _load_swarm_or_raise(conn, swarm_id)
            # Before the active check, as for an answer: a retry only learns that the first try arrived.
            if is_stored_request(conn, swarm_id, clean.n, batch):
                return AnswerBatch(batch, None, (AnswerOutcome(clean.n, "requested"),), replayed=True)
            if swarm.state != "active":
                raise ConflictError(f"Swarm {swarm_id!r} is {swarm.state}, not active")
            record = next((r for r in load_decisions(conn, swarm_id) if r.n == clean.n), None)
            result = match_answer(record, clean)
            if record is None or result != "answered":
                return AnswerBatch(batch, None, (AnswerOutcome(clean.n, result),), replayed=False)
            last, check = load_requests(conn, swarm_id, clean.n)
            earlier = (*last.earlier, last.batch) if last is not None else ()
            request = ContextRequest(
                batch, clean.rev, swarm.head_seq + 1, now, clean.wants, clean.note, earlier
            )
            conn.execute(
                "UPDATE decisions SET batch_key = ?, updated_at = ? WHERE swarm_id = ? AND n = ?",
                (dump_requests(request, check), now, swarm_id, clean.n),
            )
            post = _DecisionPost(
                context_text(clean.n, clean),
                "decision_context",
                {"decision": clean.n, "rev": clean.rev, "wants": len(clean.wants)},
                author=SYSTEM_AUTHOR,
                kind="system",
                mentions=(COORDINATOR_NAME,),
                refs=(record.ask_seq,),
            )
            _announce_decision(conn, swarm, post, now)
            return AnswerBatch(batch, None, (AnswerOutcome(clean.n, "requested"),), replayed=False)

        return self._db.write_transaction(_tx)

    def request_checks(self, swarm_id: str, batch: str, items: Sequence[CheckItem]) -> AnswerBatch:
        """Record which open Decisions the operator wants checked; the skipped ones are reported."""
        clean = validate_checks(batch, items)
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> AnswerBatch:
            swarm = _load_swarm_or_raise(conn, swarm_id)
            records = {record.n: record for record in load_decisions(conn, swarm_id)}
            matches = {item.n: match_check(records.get(item.n), item) for item in clean}
            stored = {n for n in matches if is_stored_check(conn, swarm_id, n, batch)}
            if stored:
                # Before the active check, as for an answer. What still matches was skipped the first time,
                # and only because it was already being checked: a used key writes nothing more.
                results: dict[int, AnswerResult] = {
                    n: "requested"
                    if n in stored
                    else "already_requested"
                    if result == "requested"
                    else result
                    for n, result in matches.items()
                }
                return AnswerBatch(
                    batch, None, tuple(AnswerOutcome(n, r) for n, r in results.items()), replayed=True
                )
            if swarm.state != "active":
                raise ConflictError(f"Swarm {swarm_id!r} is {swarm.state}, not active")
            outcomes = tuple(AnswerOutcome(n, r) for n, r in matches.items())
            numbers = sorted(n for n, result in matches.items() if result == "requested")
            if not numbers:
                return AnswerBatch(batch, None, outcomes, replayed=False)
            for n in numbers:
                _, last = load_requests(conn, swarm_id, n)
                earlier = (*last.earlier, last.batch) if last is not None else ()
                check = DecisionCheck(batch, records[n].rev, swarm.head_seq + 1, now, earlier=earlier)
                _store_check(conn, swarm_id, n, check)
            post = _DecisionPost(
                check_text(numbers),
                "decision_check",
                {"decisions": numbers, "skipped": len(clean) - len(numbers)},
                author=SYSTEM_AUTHOR,
                kind="system",
                mentions=(COORDINATOR_NAME,),
                refs=tuple(records[n].ask_seq for n in numbers),
            )
            _announce_decision(conn, swarm, post, now)
            return AnswerBatch(batch, None, outcomes, replayed=False)

        return self._db.write_transaction(_tx)

    def confirm_decision(self, swarm_id: str, n: int, note: str) -> DecisionRecord:
        """Record that a checked Decision still holds: its question, revision and time stay as they are."""
        require_number(n)
        clean_note = validate_check_note(note)
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> DecisionRecord:
            swarm = _load_swarm_or_raise(conn, swarm_id, require_active=True)
            record = _load_open_decision(conn, swarm_id, n)
            check = replace(_waiting_check(record), result="holds", note=clean_note, checked_at=now)
            _store_check(conn, swarm_id, n, check)
            post = _DecisionPost(
                f"[decision] D{n} checked: still holds", "decision_holds", {"decision": n, "rev": record.rev}
            )
            _announce_decision(conn, swarm, post, now)
            return load_decision(conn, swarm_id, n)

        return self._db.write_transaction(_tx)

    def list_decisions(self, swarm_id: str) -> tuple[DecisionRecord, ...]:
        """Return every Decision of a Swarm in the order it was asked."""
        return self._db.read(lambda conn: load_decisions(conn, swarm_id))

    def member_order(self, swarm_id: str) -> tuple[str, ...]:
        """Every slot in the order it was made. Two in one second share `created_at`, and no row is ever
        deleted alone, so a new one always comes last."""
        return self._db.read(
            lambda conn: tuple(
                str(row["name"])
                for row in conn.execute(
                    "SELECT name FROM members WHERE swarm_id = ? ORDER BY rowid ASC", (swarm_id,)
                )
            )
        )

    def unread_calls(self, swarm_id: str, reader: str) -> dict[str, int]:
        """Who has a post that calls `reader` and that it did not read, with the oldest of them."""

        return {post.author: post.seq for post in reversed(self.unread_posts(swarm_id, reader))}

    def member_starts(self, swarm_id: str, member: str | None = None) -> dict[str, int]:
        """The late Members, or only `member`, each with the last post before its Wave."""
        return self._db.read(lambda conn: _member_starts(conn, swarm_id, member))

    def settled_answers(self, swarm_id: str) -> frozenset[int]:
        """The answered Decisions that the Lead read, and after that read it wrote on the Board."""
        return self._db.read(lambda conn: _settled_answers(conn, swarm_id))

    def decision_details(self, swarm_id: str, n: int) -> str | None:
        """Return the details text of a Decision, or None when it has none."""
        require_number(n)
        return self._db.read(lambda conn: load_body(conn, swarm_id, n)[1])

    def reject_rounds(self, swarm_id: str) -> tuple[RejectRound, ...]:
        """Rejected deliveries per producer and criterion key over the whole Swarm, derived from its posts
        and Runs."""

        def _read(conn: sqlite3.Connection) -> tuple[RejectRound, ...]:
            rows = conn.execute("SELECT name, role FROM members WHERE swarm_id = ?", (swarm_id,)).fetchall()
            return _reject_rounds(conn, swarm_id, {str(r["name"]): r["role"] for r in rows})

        return self._db.read(_read)

    def read_messages(
        self,
        swarm_id: str,
        *,
        reader: str | None = None,
        query: ReadQuery | None = None,
    ) -> ReadResult:
        """Read Board messages with pagination and fit -> markSeen Cursor advancement."""
        opts = query if query is not None else ReadQuery()
        _validate_read_query(opts)

        def _execute(conn: sqlite3.Connection, *, write_cursor: bool) -> ReadResult:
            swarm = _load_swarm_or_raise(conn, swarm_id)
            cursor: CursorRecord | None = None
            if reader is not None:
                c_row = conn.execute(
                    "SELECT * FROM cursors WHERE swarm_id = ? AND member = ?",
                    (swarm_id, reader),
                ).fetchone()
                if c_row is None:
                    raise NotFoundError(f"Reader {reader!r} is not a member of Swarm {swarm_id!r}")
                cursor = _parse_cursor(c_row)

            cursor_before = cursor.last_read_seq if cursor is not None else None
            messages, has_more = _query_messages_rows(
                conn,
                swarm_id,
                opts,
                default_since=cursor_before or 0,
            )

            resume_offset = 0
            if (
                reader is not None
                and messages
                and (opts.since, opts.before_seq, opts.seqs) == (None, None, None)
            ):
                kept = conn.execute(
                    "SELECT next_offset FROM read_receipts WHERE swarm_id = ? AND member = ? AND seq = ?",
                    (swarm_id, reader, messages[0].seq),
                ).fetchone()
                resume_offset = (kept["next_offset"] or 0) if kept is not None else 0

            cursor_after = cursor_before
            rev = swarm.rev
            if write_cursor and cursor is not None and messages:
                cursor_after, changed = _mark_returned(
                    conn, cursor, messages, opts.part, hold_cursor=opts.hold_cursor
                )
                if changed:
                    now = self._now()
                    if cursor_after > cursor.last_read_seq:
                        conn.execute(
                            "UPDATE cursors SET last_read_seq = ?, updated_at = ? "
                            "WHERE swarm_id = ? AND member = ?",
                            (cursor_after, now, swarm_id, reader),
                        )
                        if reader == COORDINATOR_NAME:
                            _record_answers_read(conn, swarm, cursor.last_read_seq, cursor_after, now)
                    conn.execute(
                        "UPDATE swarms SET rev = rev + 1, updated_at = ? WHERE id = ?",
                        (now, swarm_id),
                    )
                    rev = swarm.rev + 1

            return ReadResult(
                messages=messages,
                head_seq=swarm.head_seq,
                rev=rev,
                cursor_before=cursor_before,
                cursor_after=cursor_after,
                has_more=has_more,
                resume_offset=resume_offset,
            )

        if opts.advance_cursor and reader is not None:
            return self._db.write_transaction(lambda conn: _execute(conn, write_cursor=True), tell=False)
        return self._db.read(lambda conn: _execute(conn, write_cursor=False))

    def get_swarm(self, swarm_id: str) -> SwarmRecord | None:
        def _q(conn: sqlite3.Connection) -> SwarmRecord | None:
            row = conn.execute("SELECT * FROM swarms WHERE id = ?", (swarm_id,)).fetchone()
            return _parse_swarm(row) if row is not None else None

        return self._db.read(_q)

    def get_active_swarm_for_lead(self, lead_session_id: str) -> SwarmRecord | None:
        def _q(conn: sqlite3.Connection) -> SwarmRecord | None:
            row = conn.execute(
                "SELECT * FROM swarms WHERE lead_session_id = ? AND state = 'active' LIMIT 1",
                (lead_session_id,),
            ).fetchone()
            return _parse_swarm(row) if row is not None else None

        return self._db.read(_q)

    def get_active_swarm_for_conversation(self, lead_conversation_id: str) -> SwarmRecord | None:
        def _q(conn: sqlite3.Connection) -> SwarmRecord | None:
            row = conn.execute(
                "SELECT * FROM swarms WHERE lead_conversation_id = ? AND state = 'active' "
                "ORDER BY updated_at DESC LIMIT 1",
                (lead_conversation_id,),
            ).fetchone()
            return _parse_swarm(row) if row is not None else None

        return self._db.read(_q)

    def list_swarms(
        self,
        *,
        state: SwarmState | None = None,
        profile: str | None = None,
        limit: int = 100,
    ) -> tuple[SwarmRecord, ...]:
        if limit < 1:
            raise ValidationError("limit must be >= 1")
        clauses: list[str] = []
        params: list[Any] = []
        if state is not None:
            clauses.append("state = ?")
            params.append(state)
        if profile is not None:
            clauses.append("profile = ?")
            params.append(profile)
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        params.append(limit)

        def _q(conn: sqlite3.Connection) -> tuple[SwarmRecord, ...]:
            rows = conn.execute(
                f"SELECT * FROM swarms {where} ORDER BY updated_at DESC, created_at DESC LIMIT ?",
                params,
            ).fetchall()
            return tuple(_parse_swarm(r) for r in rows)

        return self._db.read(_q)

    def get_member(self, swarm_id: str, name: str) -> MemberRecord | None:
        def _q(conn: sqlite3.Connection) -> MemberRecord | None:
            row = conn.execute(
                "SELECT * FROM members WHERE swarm_id = ? AND name = ?",
                (swarm_id, name),
            ).fetchone()
            return _parse_member(row) if row is not None else None

        return self._db.read(_q)

    def run_starters(self, swarm_id: str) -> dict[int, int]:
        """By Run, the Run of the manager that started it."""
        members = self.list_members(swarm_id)
        return self._db.read(lambda conn: load_run_starters(conn, swarm_id, members))

    def waiting_managers(self, swarm_id: str) -> frozenset[str]:
        """The managers that hold no seat now, because they only wait for what they started."""
        members = self.list_members(swarm_id)
        return self._db.read(lambda conn: _load_waiting_managers(conn, swarm_id, members))

    def list_members(self, swarm_id: str) -> tuple[MemberRecord, ...]:
        def _q(conn: sqlite3.Connection) -> tuple[MemberRecord, ...]:
            rows = conn.execute(
                "SELECT * FROM members WHERE swarm_id = ? ORDER BY created_at ASC, name ASC",
                (swarm_id,),
            ).fetchall()
            return tuple(_parse_member(r) for r in rows)

        return self._db.read(_q)

    def list_member_runs(
        self,
        swarm_id: str,
        *,
        member: str | None = None,
    ) -> tuple[MemberRunRecord, ...]:
        def _q(conn: sqlite3.Connection) -> tuple[MemberRunRecord, ...]:
            if member is not None:
                rows = conn.execute(
                    "SELECT * FROM member_runs WHERE swarm_id = ? AND member = ? "
                    "ORDER BY started_at ASC, id ASC",
                    (swarm_id, member),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM member_runs WHERE swarm_id = ? ORDER BY started_at ASC, id ASC",
                    (swarm_id,),
                ).fetchall()
            return tuple(_parse_run(r) for r in rows)

        return self._db.read(_q)

    def get_cursor(self, swarm_id: str, member: str) -> CursorRecord | None:
        def _q(conn: sqlite3.Connection) -> CursorRecord | None:
            row = conn.execute(
                "SELECT * FROM cursors WHERE swarm_id = ? AND member = ?",
                (swarm_id, member),
            ).fetchone()
            return _parse_cursor(row) if row is not None else None

        return self._db.read(_q)

    def list_cursors(self, swarm_id: str) -> tuple[CursorRecord, ...]:
        def _q(conn: sqlite3.Connection) -> tuple[CursorRecord, ...]:
            rows = conn.execute(
                "SELECT * FROM cursors WHERE swarm_id = ? ORDER BY member ASC",
                (swarm_id,),
            ).fetchall()
            return tuple(_parse_cursor(r) for r in rows)

        return self._db.read(_q)

    def list_audit_events(
        self,
        *,
        swarm_id: str | None = None,
        limit: int = 100,
        order: Literal["asc", "desc"] = "desc",
    ) -> tuple[AuditEventRecord, ...]:
        if limit < 1:
            raise ValidationError("limit must be >= 1")
        direction = "ASC" if order == "asc" else "DESC"

        def _q(conn: sqlite3.Connection) -> tuple[AuditEventRecord, ...]:
            if swarm_id is not None:
                rows = conn.execute(
                    "SELECT * FROM audit_events WHERE swarm_id = ? AND action NOT IN (?, ?, ?) "
                    f"ORDER BY id {direction} LIMIT ?",
                    (swarm_id, CALL_NOTICE_ACTION, LEAD_ACTIVITY_ACTION, TASK_COUNT_ACTION, limit),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM audit_events WHERE action NOT IN (?, ?, ?) "
                    f"ORDER BY id {direction} LIMIT ?",
                    (CALL_NOTICE_ACTION, LEAD_ACTIVITY_ACTION, TASK_COUNT_ACTION, limit),
                ).fetchall()
            return tuple(_parse_audit(r) for r in rows)

        return self._db.read(_q)

    def bind_member_run(  # noqa: PLR0915 - one transaction binds or resumes a Run
        self,
        swarm_id: str,
        member: str,
        binding: RunBinding,
        *,
        supersede_open: bool = False,
        settled_route: SettledRoute | None = None,
    ) -> MemberRunRecord:
        """Bind a subagent start or continue execution to a Member slot and insert a Run row."""
        if member == COORDINATOR_NAME:
            raise ValidationError("Cannot bind a subagent run to the coordinator member")
        subagent_id = _require_non_empty(binding.subagent_id, "subagent_id")
        child_session_id = _require_non_empty(binding.child_session_id, "child_session_id")
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> MemberRunRecord:
            swarm = _load_swarm_or_raise(conn, swarm_id, require_active=True)
            if binding.parent_session_id is not None and binding.parent_session_id != swarm.lead_session_id:
                raise AuthorizationError("Parent session does not own this Swarm")

            m_row = conn.execute(
                "SELECT * FROM members WHERE swarm_id = ? AND name = ?",
                (swarm_id, member),
            ).fetchone()
            if m_row is None:
                raise NotFoundError(f"Member {member!r} not found in Swarm {swarm_id!r}")
            current = _parse_member(m_row)
            if current.run_state == "killed":
                raise ConflictError(f"Killed member {member!r} cannot start a new run")
            _admit_start(conn, current, binding, now, is_new_run=supersede_open)
            dispatch = _latest_member_dispatches(conn, swarm_id).get(member)
            if _dispatched_to_other_subagent(dispatch, subagent_id) and current.subagent_id is None:
                raise AuthorizationError(f"Member {member!r} was dispatched to another subagent")
            if (
                current.subagent_id is not None
                and current.subagent_id != subagent_id
                and current.run_state in ("starting", "running")
            ):
                raise ConflictError(
                    f"Member {member!r} is already running under subagent {current.subagent_id!r}"
                )

            open_run: sqlite3.Row | None = None
            if not supersede_open:
                open_run = conn.execute(
                    "SELECT id, child_session_id FROM member_runs "
                    "WHERE swarm_id = ? AND member = ? AND subagent_id = ? AND ended_at IS NULL "
                    "ORDER BY id DESC LIMIT 1",
                    (swarm_id, member, subagent_id),
                ).fetchone()
                if open_run is not None:
                    existing_session = open_run["child_session_id"]
                    if existing_session is not None and str(existing_session) != child_session_id:
                        raise ConflictError(
                            f"Member {member!r} already has an open run for subagent {subagent_id!r} "
                            f"with child_session_id {str(existing_session)!r}"
                        )
            prev_states = _prepare_plan_states(conn, swarm, now, {member})

            try:
                conn.execute(
                    "UPDATE members SET run_state = 'running', subagent_id = ?, child_session_id = ?, "
                    "updated_at = ? WHERE swarm_id = ? AND name = ?",
                    (subagent_id, child_session_id, now, swarm_id, member),
                )
            except sqlite3.IntegrityError as exc:
                raise ConflictError(
                    f"Subagent {subagent_id!r} is already bound to another member in Swarm {swarm_id!r}"
                ) from exc

            if supersede_open:
                _supersede_open_runs(conn, swarm_id, member, now=now)
            elif open_run is not None:
                open_run_id = int(open_run["id"])
                conn.execute(
                    "UPDATE member_runs "
                    "SET child_session_id = COALESCE(child_session_id, ?), "
                    "delegation_id = COALESCE(delegation_id, ?) "
                    "WHERE id = ?",
                    (child_session_id, binding.delegation_id, open_run_id),
                )
                conn.execute(
                    "UPDATE swarms SET rev = rev + 1, updated_at = ? WHERE id = ?",
                    (now, swarm_id),
                )
                _record_plan_events(conn, swarm_id, now, prev_states)
                run_row = conn.execute("SELECT * FROM member_runs WHERE id = ?", (open_run_id,)).fetchone()
                assert run_row is not None
                return _parse_run(run_row)

            delegation_id = (
                binding.delegation_id
                if binding.delegation_id is not None
                else _inherited_delegation_id(conn, swarm_id, member, subagent_id, dispatch)
            )
            run_key = _RunKey(swarm_id=swarm_id, member=member, subagent_id=subagent_id)
            final_option, final_route_settled = _resolve_initial_run_route(
                conn,
                run_key,
                dispatch,
                settled_route,
            )
            cur = conn.execute(
                "INSERT INTO member_runs "
                "(swarm_id, member, subagent_id, child_session_id, delegation_id, requested_option, "
                "started_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                (swarm_id, member, subagent_id, child_session_id, delegation_id, final_option, now),
            )
            run_id = int(cur.lastrowid or 0)
            conn.execute(
                "UPDATE swarms SET rev = rev + 1, updated_at = ? WHERE id = ?",
                (now, swarm_id),
            )
            detail: dict[str, Any] = {
                "run_id": run_id,
                "subagent_id": subagent_id,
                "child_session_id": child_session_id,
                "delegation_id": delegation_id,
                **({"route_settled": True} if final_route_settled else {}),
                **_started_by(conn, swarm_id, binding.manager_task),
            }
            _add_if_it_fits(detail, "process", binding.process)
            planned = (
                _normalize_model_id(settled_route.model) if settled_route and final_route_settled else None
            )
            _add_if_it_fits(detail, "planned_model", planned)
            _insert_audit(conn, _AuditEntry(swarm_id, now, member, "run_start", detail))
            _record_plan_events(conn, swarm_id, now, prev_states)
            run_row = conn.execute("SELECT * FROM member_runs WHERE id = ?", (run_id,)).fetchone()
            assert run_row is not None
            return _parse_run(run_row)

        return self._db.write_transaction(_tx)

    def open_activity_runs(self, session: str | None = None) -> list[OpenRun] | None:
        """The surviving Member Runs in this profile, or only those of one session, newest first."""

        def _q(conn: sqlite3.Connection) -> list[OpenRun]:
            rows = conn.execute(
                "SELECT r.child_session_id, r.subagent_id, r.swarm_id, r.id, r.started_at FROM swarms s "
                "JOIN member_runs r ON r.swarm_id = s.id "
                "JOIN members m ON m.swarm_id = r.swarm_id AND m.name = r.member "
                "WHERE s.state = 'active' AND m.run_state != 'killed' AND r.ended_at IS NULL "
                "AND r.child_session_id = COALESCE(?, r.child_session_id) AND r.subagent_id IS NOT NULL "
                "ORDER BY r.id DESC",
                (session,),
            )
            return [OpenRun(*row) for row in rows]

        return self._db.read_existing(_q)

    def record_tool_activity(
        self, swarm_id: str, task: str, session: str, kind: ActionKind | None = None
    ) -> bool:
        """Refresh only this runtime binding. Invalidate detail polling without moving the Board clock.

        True when it changed the store. It wakes no pane: its caller does, at the rate of the live actions.

        ``None`` erases an earlier kind, which would otherwise get the time of this action.
        """
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> bool:
            changed = conn.execute(
                "UPDATE member_runs SET last_activity_at = ?, summary_redacted = ? "
                "WHERE swarm_id = ? AND subagent_id = ? AND child_session_id = ? AND ended_at IS NULL "
                "AND EXISTS (SELECT 1 FROM swarms s JOIN members m ON m.swarm_id = s.id "
                "WHERE s.id = member_runs.swarm_id AND s.state = 'active' "
                "AND m.name = member_runs.member AND m.run_state != 'killed') "
                "AND (last_activity_at IS NULL OR last_activity_at <= ?)",
                (now, kind, swarm_id, task, session, now - 60),
            )
            if changed.rowcount:
                conn.execute("UPDATE swarms SET rev = rev + 1 WHERE id = ?", (swarm_id,))
            return changed.rowcount > 0

        return self._db.write_transaction(_tx, tell=False)

    def has_pending_stop(self, child_session_id: str) -> bool:
        """Whether a stop could close or confirm a Run, or supply a superseded Run's result."""
        if not child_session_id or not child_session_id.strip():
            return False

        def _q(conn: sqlite3.Connection) -> bool:
            row = conn.execute(
                "SELECT 1 FROM member_runs WHERE child_session_id = ? "
                "AND (ended_at IS NULL OR end_status = 'unknown' OR summary_redacted = ?) LIMIT 1",
                (child_session_id, _AWAITS_STOP),
            ).fetchone()
            return row is not None

        return self._db.read(_q)

    def finish_member_run(  # noqa: PLR0913 - what the host says with the stop
        self,
        child_session_id: str,
        *,
        end_status: EndStatus = "completed",
        duration_ms: int = 0,
        failure: RunFailure | None = None,
        process: str | None = None,
        has_no_run: bool = False,
    ) -> MemberRunRecord | None:
        """Return the Run closed or confirmed now, not a superseded Run updated by a late stop.

        `failure` says why the newest Run failed. A late stop belongs to an earlier Run and never takes it.
        `process` is the Hermes process that sends the stop, as in `RunBinding`. `has_no_run` says that no Run
        came of the start of this execution.
        """
        if end_status not in VALID_END_STATUSES:
            raise ValidationError(f"Invalid end_status {end_status!r}")
        if not child_session_id or not child_session_id.strip():
            return None
        now = self._now()

        if end_status == "stale":  # the host ended the Run at its own time limit
            failure = RunFailure("timeout")
        failure_detail = failure.audit_detail() if failure and end_status in ("failed", "stale") else {}

        def _tx(conn: sqlite3.Connection) -> MemberRunRecord | None:
            run = _stop_target(
                conn,
                child_session_id,
                now=now,
                duration_ms=duration_ms,
                process=process,
                end_status=end_status,
                has_no_run=has_no_run,
            )
            if run is None:
                return None
            if run.awaits_stop:
                newest = conn.execute(
                    "SELECT MAX(id) FROM member_runs WHERE child_session_id = ?", (child_session_id,)
                ).fetchone()[0]
                is_its_own = end_status == "stale" or run.id == newest
                _confirm_end(conn, run, now, end_status, failure_detail if is_its_own else {})
            elif run.ended_at is None:
                _end_run(conn, run, now, end_status, failure_detail)
            else:
                conn.execute("UPDATE member_runs SET end_status = ? WHERE id = ?", (end_status, run.id))
                conn.execute(
                    "UPDATE swarms SET rev = rev + 1, updated_at = ? WHERE id = ?", (now, run.swarm_id)
                )
                _insert_audit(
                    conn,
                    _AuditEntry(
                        swarm_id=run.swarm_id,
                        at=now,
                        actor=run.member,
                        action="run_stop",
                        detail={"run_id": run.id, "end_status": end_status, "late": True},
                    ),
                )
                return None
            updated = conn.execute("SELECT * FROM member_runs WHERE id = ?", (run.id,)).fetchone()
            assert updated is not None
            return _parse_run(updated)

        return self._db.write_transaction(_tx)

    def end_member_run(
        self, run_id: int, end_status: EndStatus, failure: RunFailure | None = None
    ) -> tuple[int, ...] | None:
        """End an open Run when its Member's own session ends, before the stop of the host confirms it.

        Gives the times of the Plan that it wrote, for `reopen_member_run`; None when the Run had ended.
        """
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> tuple[int, ...] | None:
            row = conn.execute(
                "SELECT * FROM member_runs WHERE id = ? AND ended_at IS NULL", (run_id,)
            ).fetchone()
            if row is None:
                return None
            run = _parse_run(row)
            last = conn.execute("SELECT coalesce(MAX(id), 0) FROM thread_events").fetchone()[0]
            failure_detail = failure.audit_detail() if failure and end_status == "failed" else {}
            _end_run(conn, run, now, end_status, failure_detail, awaits_stop=True)
            written = conn.execute(
                "SELECT id FROM thread_events WHERE swarm_id = ? AND id > ?", (run.swarm_id, last)
            )
            return tuple(int(event["id"]) for event in written)

        return self._db.write_transaction(_tx)

    def reopen_member_run(self, run_id: int, plan_events: Sequence[int] = ()) -> None:
        """Take back what `end_member_run` did: the session of the Member goes on in the same Run.

        A time of the Plan stays when a newer one of the same task or thread follows it.
        """
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> None:
            row = conn.execute(
                "SELECT * FROM member_runs AS r WHERE id = ? AND ended_at IS NOT NULL "
                "AND summary_redacted = ? AND NOT EXISTS (SELECT 1 FROM member_runs "
                "WHERE swarm_id = r.swarm_id AND member = r.member AND id > r.id)",
                (run_id, _AWAITS_STOP),
            ).fetchone()
            if row is None:
                return
            run = _parse_run(row)
            swarm = _load_swarm_or_raise(conn, run.swarm_id)
            prev_states = _prepare_plan_states(conn, swarm, now, {run.member})
            conn.execute(
                "UPDATE member_runs SET ended_at = NULL, end_status = NULL, ended_with_unread = 0, "
                "summary_redacted = NULL WHERE id = ?",
                (run_id,),
            )
            conn.execute("DELETE FROM audit_events WHERE id = ?", (_run_stop_id(conn, run),))
            conn.executemany(
                "DELETE FROM thread_events AS e WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM thread_events "
                "WHERE swarm_id = e.swarm_id AND thread_key = e.thread_key AND task_key = e.task_key "
                "AND id > ?1)",
                [(event,) for event in plan_events],
            )
            _set_run_state(conn, run, "running", now)
            _touch_swarm(conn, run.swarm_id, now)
            _record_plan_events(conn, run.swarm_id, now, prev_states)

        self._db.write_transaction(_tx)

    def attach_delegation_id(
        self,
        swarm_id: str,
        *,
        delegation_id: str,
        subagent_ids: Sequence[str],
    ) -> int:
        """Attach a delegate_task delegation_id onto matching recent Member Runs."""
        clean_del_id = _require_non_empty(delegation_id, "delegation_id")
        unique_ids = tuple(dict.fromkeys(s for s in subagent_ids if s and s.strip()))
        if not unique_ids:
            return 0
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> int:
            updated = 0
            for sa_id in unique_ids:
                row = conn.execute(
                    "SELECT id, delegation_id FROM member_runs "
                    "WHERE swarm_id = ? AND subagent_id = ? "
                    "ORDER BY id DESC LIMIT 1",
                    (swarm_id, sa_id),
                ).fetchone()
                if row is not None and row["delegation_id"] is None:
                    conn.execute(
                        "UPDATE member_runs SET delegation_id = ? WHERE id = ?",
                        (clean_del_id, int(row["id"])),
                    )
                    updated += 1
            if updated > 0:
                conn.execute(
                    "UPDATE swarms SET rev = rev + 1, updated_at = ? WHERE id = ?",
                    (now, swarm_id),
                )
            return updated

        return self._db.write_transaction(_tx)

    def record_lead_instruction(self, swarm_id: str, name: str) -> None:
        """The Lead wrote to a Member of a Lane past the Board: tell its sub-coordinator that he did."""
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> None:
            swarm = _load_swarm_or_raise(conn, swarm_id, require_active=True)
            rows = conn.execute("SELECT * FROM members WHERE swarm_id = ?", (swarm_id,)).fetchall()
            roster = {str(r["name"]): _parse_member(r) for r in rows}
            managers = _managers_in_lane(name, roster) if name in roster else []
            if not managers:
                return
            called = f"@{managers[-1]} " if roster[managers[-1]].run_state == "running" else ""
            text = called + _PAST_THE_BOARD.format(name)
            seq = swarm.head_seq + 1
            _insert_message(conn, _MessageInsert(swarm_id, seq, SYSTEM_AUTHOR, "system", text, now), roster)
            conn.execute(
                "UPDATE swarms SET head_seq = ?, rev = rev + 1, updated_at = ? WHERE id = ?",
                (seq, now, swarm_id),
            )

        self._db.write_transaction(_tx)

    def record_member_dispatches(
        self,
        swarm_id: str,
        dispatches: Sequence[MemberDispatch],
    ) -> int:
        """Record Member dispatch outcomes in History (idempotent, newest row wins)."""
        if not dispatches:
            return 0
        counts = Counter(item.member for item in dispatches)
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> int:
            swarm = _load_swarm_or_raise(conn, swarm_id, require_active=True)
            member_rows = conn.execute(
                "SELECT name, run_state, subagent_id FROM members WHERE swarm_id = ?",
                (swarm_id,),
            ).fetchall()
            members = {
                str(r["name"]): (
                    str(r["run_state"]),
                    str(r["subagent_id"]) if r["subagent_id"] is not None else None,
                )
                for r in member_rows
            }
            latest = _latest_member_dispatches(conn, swarm_id)
            written = 0
            prev_states: _PlanBefore | None = None
            moved = {item.member for item in dispatches}
            for item in dispatches:
                if item.member == COORDINATOR_NAME:
                    continue
                slot = members.get(item.member)
                if slot is None or slot[0] == "killed":
                    continue
                owner = slot[1]
                sa_id = _normalize_optional_id(item.subagent_id)
                del_id = _normalize_optional_id(item.delegation_id)
                final_option = _encodable_route_name(item.option) if sa_id is not None else None
                if owner is None and counts[item.member] > 1:
                    continue
                if owner is not None and sa_id != owner:
                    continue
                dispatch_detail: dict[str, Any] = {
                    "member": item.member,
                    "subagent_id": sa_id,
                    "delegation_id": del_id,
                }
                audit_option: str | None = None
                if final_option is not None and _audit_detail_fits(
                    {**dispatch_detail, "option": final_option}
                ):
                    dispatch_detail["option"] = final_option
                    audit_option = final_option
                prev = latest.get(item.member)
                if prev is not None and (prev.subagent_id, prev.delegation_id, prev.option) == (
                    sa_id,
                    del_id,
                    audit_option,
                ):
                    continue
                first_for_subagent = prev is None or prev.subagent_id != sa_id
                if written == 0:
                    prev_states = _prepare_plan_states(conn, swarm, now, moved)
                _insert_audit(
                    conn,
                    _AuditEntry(
                        swarm_id=swarm_id,
                        at=now,
                        actor=COORDINATOR_NAME,
                        action=MEMBER_DISPATCH_ACTION,
                        detail=dispatch_detail,
                    ),
                )
                latest[item.member] = MemberDispatch(
                    member=item.member, subagent_id=sa_id, delegation_id=del_id, option=audit_option
                )
                if sa_id is not None:
                    _sync_run_requested_option(
                        conn,
                        _RunKey(swarm_id=swarm_id, member=item.member, subagent_id=sa_id),
                        final_option,
                        first_for_subagent=first_for_subagent,
                    )
                written += 1
            if written > 0:
                conn.execute(
                    "UPDATE swarms SET rev = rev + 1, updated_at = ? WHERE id = ?",
                    (now, swarm_id),
                )
                _record_plan_events(conn, swarm_id, now, prev_states)
            return written

        return self._db.write_transaction(_tx)

    def record_run_models(
        self,
        swarm_id: str,
        reports: Sequence[RunModelReport],
    ) -> int:
        """Record reported child model metadata on matching Member Runs in History (idempotent)."""
        if not reports:
            return 0
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> int:
            _load_swarm_or_raise(conn, swarm_id, require_active=True)
            latest = _latest_run_models(conn, swarm_id)
            written = 0
            for report in reports:
                sa_id = _normalize_optional_id(report.subagent_id)
                if sa_id is None:
                    continue
                run_row = conn.execute(
                    "SELECT id, member FROM member_runs "
                    "WHERE swarm_id = ? AND subagent_id = ? "
                    "ORDER BY id DESC LIMIT 1",
                    (swarm_id, sa_id),
                ).fetchone()
                if run_row is None:
                    continue
                run_id = int(run_row["id"])
                prepared = _prepare_run_model_entry(run_id, sa_id, report, latest.get(run_id))
                if prepared is None:
                    continue
                info, detail = prepared
                _insert_audit(
                    conn,
                    _AuditEntry(
                        swarm_id=swarm_id,
                        at=now,
                        actor=str(run_row["member"]),
                        action=RUN_MODEL_ACTION,
                        detail=detail,
                    ),
                )
                latest[run_id] = info
                written += 1
            if written > 0:
                conn.execute(
                    "UPDATE swarms SET rev = rev + 1, updated_at = ? WHERE id = ?",
                    (now, swarm_id),
                )
            return written

        return self._db.write_transaction(_tx)

    def named_models(self, swarm_id: str) -> dict[int, dict[str, str]]:
        """The model names of each Run by its id and by who gave them."""

        def _q(conn: sqlite3.Connection) -> dict[int, dict[str, str]]:
            wanted = ", ".join("?" * len(_MODEL_NAME_FIELDS))
            rows = conn.execute(
                "SELECT action, detail_redacted_json FROM audit_events "
                f"WHERE swarm_id = ? AND action IN ({wanted}) ORDER BY id",
                (swarm_id, *_MODEL_NAME_FIELDS),
            )
            return named_models((action, json.loads(detail)) for action, detail in rows)

        return self._db.read(_q)

    def record_answer_names(
        self, swarm_id: str, task: str, session: str, names: Mapping[str, str], *, run_id: int
    ) -> None:
        """Keep the first and the latest model name of each source for this Run of this binding.

        An ended Run gets none. The time of the last Board activity stays.
        """

        def _tx(conn: sqlite3.Connection) -> None:
            run = conn.execute(
                "SELECT r.id, r.member FROM member_runs r JOIN swarms s ON s.id = r.swarm_id "
                "WHERE r.child_session_id = ? AND r.subagent_id = ? AND r.swarm_id = ? "
                "AND r.ended_at IS NULL AND s.state = 'active' AND r.id = ?",
                (session, task, swarm_id, run_id),
            ).fetchone()
            if run is None:
                return
            kept = conn.execute(
                "SELECT id, detail_redacted_json FROM audit_events WHERE swarm_id = ? AND action = ? "
                "AND json_extract(detail_redacted_json, '$.run_id') = ?",
                (swarm_id, RUN_MODEL_NAMES_ACTION, run["id"]),
            ).fetchone()
            before = json.loads(kept[1]) if kept is not None else {"run_id": int(run["id"])}
            after = _with_answer_names(before, names)
            if after == before:
                return
            if kept is None:
                entry = _AuditEntry(swarm_id, self._now(), str(run["member"]), RUN_MODEL_NAMES_ACTION, after)
                _insert_audit(conn, entry)
            else:
                conn.execute(
                    "UPDATE audit_events SET detail_redacted_json = ? WHERE id = ?",
                    (serialize_audit_detail(after), kept["id"]),
                )
            conn.execute("UPDATE swarms SET rev = rev + 1 WHERE id = ?", (swarm_id,))

        self._db.write_transaction(_tx)

    def record_run_worktrees(self, swarm_id: str, reports: Mapping[str, RunWorktree]) -> int:
        """Keep what the host saw at the end of a Run, by subagent id, once for each ended Run."""
        if not reports:
            return 0
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> int:
            _load_swarm_or_raise(conn, swarm_id, require_active=True)
            written = 0
            for subagent_id, seen in reports.items():
                run = conn.execute(
                    "SELECT id, member FROM member_runs WHERE id = (SELECT MAX(id) FROM member_runs "
                    "WHERE swarm_id = ? AND subagent_id = ?) AND ended_at IS NOT NULL AND NOT EXISTS "
                    "(SELECT 1 FROM audit_events WHERE swarm_id = ? AND action = ? "
                    "AND json_extract(detail_redacted_json, '$.run_id') = member_runs.id)",
                    (swarm_id, subagent_id, swarm_id, RUN_WORKTREE_ACTION),
                ).fetchone()
                if run is None:
                    continue
                _insert_audit(
                    conn,
                    _AuditEntry(
                        swarm_id=swarm_id,
                        at=now,
                        actor=str(run["member"]),
                        action=RUN_WORKTREE_ACTION,
                        detail={"run_id": int(run["id"]), **seen.audit_detail()},
                    ),
                )
                written += 1
            if written:
                conn.execute("UPDATE swarms SET rev = rev + 1, updated_at = ? WHERE id = ?", (now, swarm_id))
            return written

        return self._db.write_transaction(_tx)

    def record_first_model(self, swarm_id: str, run_id: int, action: str, info: RunModelInfo) -> bool:
        """Record what the first turn or the first request of a Run named, at most once for each of them.

        False when there is nothing more to record, also because the Swarm ended.
        """
        if run_id < 1:
            return False
        clean_model = _normalize_model_id(info.model)
        if clean_model is None:
            return False
        clean_provider = _normalize_provider_id(info.provider)
        clean_effort = _normalize_effort_id(info.reasoning_effort)
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> bool:
            run_row = conn.execute(
                "SELECT r.member, r.subagent_id FROM member_runs r JOIN swarms s ON s.id = r.swarm_id "
                "WHERE r.id = ? AND r.swarm_id = ? AND s.state = 'active'",
                (run_id, swarm_id),
            ).fetchone()
            if run_row is None:
                return False
            existing = conn.execute(
                "SELECT 1 FROM audit_events WHERE swarm_id = ? AND action = ? "
                "AND json_extract(detail_redacted_json, '$.run_id') = ? LIMIT 1",
                (swarm_id, action, run_id),
            ).fetchone()
            if existing is not None:
                return False
            sa_id = str(run_row["subagent_id"]) if run_row["subagent_id"] is not None else None
            detail: dict[str, Any] = {"run_id": run_id, "subagent_id": sa_id, "model": clean_model}
            if clean_provider is not None and _audit_detail_fits({**detail, "provider": clean_provider}):
                detail["provider"] = clean_provider
            if clean_effort is not None and _audit_detail_fits({**detail, "reasoning_effort": clean_effort}):
                detail["reasoning_effort"] = clean_effort
            if not _audit_detail_fits(detail):
                return False
            _insert_audit(
                conn,
                _AuditEntry(
                    swarm_id=swarm_id,
                    at=now,
                    actor=str(run_row["member"]),
                    action=action,
                    detail=detail,
                ),
            )
            conn.execute(
                "UPDATE swarms SET rev = rev + 1, updated_at = ? WHERE id = ?",
                (now, swarm_id),
            )
            return True

        return self._db.write_transaction(_tx)

    def record_lead_turn(
        self,
        swarm_id: str,
        *,
        lead_session_id: str,
        observed_activity_at: int,
        threshold_seconds: int = 600,
        cause: StallCause | None = None,
    ) -> bool:
        """Record the Stall shown to the Lead once per unchanged cause and window."""
        lead_session = _require_non_empty(lead_session_id, "lead_session_id")
        if (
            not isinstance(observed_activity_at, int)
            or isinstance(observed_activity_at, bool)
            or observed_activity_at < 0
        ):
            raise ValidationError("observed_activity_at must be a non-negative integer")
        if (
            not isinstance(threshold_seconds, int)
            or isinstance(threshold_seconds, bool)
            or threshold_seconds < 1
        ):
            raise ValidationError("threshold_seconds must be >= 1")
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> bool:
            row = conn.execute("SELECT * FROM swarms WHERE id = ?", (swarm_id,)).fetchone()
            if row is None:
                return False
            swarm = _parse_swarm(row)
            if swarm.state != "active" or swarm.lead_session_id != lead_session:
                return False
            activity_row = conn.execute(
                "SELECT (SELECT MAX(created_at) FROM messages WHERE swarm_id = ?), "
                "(SELECT MAX(ended_at) FROM member_runs WHERE swarm_id = ?)",
                (swarm_id, swarm_id),
            ).fetchone()
            activity = [swarm.created_at]
            if activity_row is not None:
                activity.extend(int(v) for v in activity_row if v is not None)
            last_activity_at = max(activity)
            if last_activity_at != observed_activity_at:
                return False
            runs = conn.execute(
                "SELECT * FROM member_runs WHERE swarm_id = ? AND ended_at IS NULL", (swarm_id,)
            )
            members = conn.execute("SELECT * FROM members WHERE swarm_id = ?", (swarm_id,))
            if has_run_to_wait_for(map(_parse_run, runs), map(_parse_member, members)):
                return False
            turn = _latest_lead_turn(conn, swarm_id)
            if _lead_told(turn, cause, last_activity_at, now, threshold_seconds):
                return False
            detail: dict[str, str | int | None] = {"stall_since": last_activity_at}
            if cause is not None:
                detail.update(reason=cause[0], evidence_seq=cause[1], next_actor=cause[2])
            _insert_audit(
                conn,
                _AuditEntry(
                    swarm_id=swarm_id,
                    at=now,
                    actor=COORDINATOR_NAME,
                    action=LEAD_TURN_ACTION,
                    detail=detail,
                ),
            )
            conn.execute(
                "UPDATE swarms SET rev = rev + 1, updated_at = ? WHERE id = ?",
                (now, swarm_id),
            )
            return True

        return self._db.write_transaction(_tx)

    def record_lead_child(
        self,
        *,
        parent_session_id: str,
        subagent_id: str,
        child_session_id: str | None = None,
        marker: tuple[str, str] | None = None,
    ) -> str | None:
        """Record a subagent started directly by the Lead of an active Swarm (idempotent).

        Returns the Swarm id it was recorded under, or None when the parent is not the Lead of an
        active Swarm (nothing is written then).
        """
        parent = _require_non_empty(parent_session_id, "parent_session_id")
        task = _require_non_empty(subagent_id, "subagent_id")
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> str | None:
            row = conn.execute(
                "SELECT id FROM swarms WHERE lead_session_id = ? AND state = 'active' LIMIT 1",
                (parent,),
            ).fetchone()
            if row is None:
                return None
            swarm_id = str(row["id"])
            if _is_member_child(conn, swarm_id, task):
                return None  # first seen under a Member: a later continue by the Lead changes nothing
            if _lead_child(conn, swarm_id, task) is not None:
                return swarm_id
            detail = {"subagent_id": task, "child_session_id": child_session_id}
            if marker is not None and marker[0] == swarm_id:
                detail["member"] = marker[1]
            _insert_audit(
                conn,
                _AuditEntry(
                    swarm_id=swarm_id,
                    at=now,
                    actor=COORDINATOR_NAME,
                    action=LEAD_CHILD_ACTION,
                    detail=detail,
                ),
            )
            conn.execute("UPDATE swarms SET rev = rev + 1, updated_at = ? WHERE id = ?", (now, swarm_id))
            return swarm_id

        return self._db.write_transaction(_tx)

    def record_managed_child(
        self, swarm_id: str, member: str, task: str, session: str, manager_task: str
    ) -> bool:
        """Record a subagent that the running manager of `member` started for that slot (idempotent).

        False, and nothing written, when `manager_task` is anybody else, or when another parent had started
        this subagent before.
        """

        def _its_manager(conn: sqlite3.Connection) -> str | None:
            row = conn.execute(
                "SELECT m.* FROM members m JOIN swarms s ON s.id = m.swarm_id AND s.state = 'active' "
                "WHERE m.swarm_id = ? AND m.name = ?",
                (swarm_id, member),
            ).fetchone()
            slot = None if row is None else _parse_member(row)
            if slot is None or not _is_led_by_task(conn, slot, manager_task):
                return None
            return None if _is_member_child(conn, swarm_id, task) else slot.manager

        if self._db.read(_its_manager) is None:
            return False
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> bool:
            head = _its_manager(conn)
            if head is not None and _lead_child(conn, swarm_id, task) is None:
                detail = {"subagent_id": task, "child_session_id": session, "member": member, "manager": head}
                _insert_audit(conn, _AuditEntry(swarm_id, now, head, MANAGED_CHILD_ACTION, detail))
                _touch_swarm(conn, swarm_id, now)
            return head is not None

        return self._db.write_transaction(_tx)

    def record_member_child(
        self,
        *,
        parent_session_id: str | None,
        subagent_id: str,
        parent_subagent_id: str | None = None,
        child_session_id: str | None = None,
    ) -> tuple[str, ...]:
        """Record a subagent started by a task already in an active Swarm's tree (idempotent).

        The parent matches a recorded ``lead_child`` or ``member_child`` by its session id or its
        task id. A task already recorded as ``lead_child`` gets no row. Returns the Swarms the task
        is recorded under as ``member_child``; when the parent is in no active Swarm's tree, nothing
        is written (one read only).
        """
        task = _require_non_empty(subagent_id, "subagent_id")
        parent_session = parent_session_id.strip() if isinstance(parent_session_id, str) else ""
        parent_task = parent_subagent_id.strip() if isinstance(parent_subagent_id, str) else ""
        if not (parent_session or parent_task):
            return ()

        def _holding(conn: sqlite3.Connection) -> tuple[str, ...]:
            return _swarms_holding_parent(conn, parent_session or None, parent_task or None)

        if not self._db.read(_holding):
            return ()
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> tuple[str, ...]:
            recorded: list[str] = []
            for swarm_id in _holding(conn):
                if _lead_child(conn, swarm_id, task) is not None:
                    continue
                if not _is_member_child(conn, swarm_id, task):
                    _insert_audit(
                        conn,
                        _AuditEntry(
                            swarm_id=swarm_id,
                            at=now,
                            actor=COORDINATOR_NAME,
                            action=MEMBER_CHILD_ACTION,
                            detail={"subagent_id": task, "child_session_id": child_session_id},
                        ),
                    )
                    conn.execute(
                        "UPDATE swarms SET rev = rev + 1, updated_at = ? WHERE id = ?", (now, swarm_id)
                    )
                recorded.append(swarm_id)
            return tuple(recorded)

        return self._db.write_transaction(_tx)

    def checkin_member(
        self,
        swarm_id: str,
        member: str,
        request: CheckinRequest,
    ) -> MemberRecord:
        """Claim a Member slot: only a child of the Lead or of the slot's manager, only into its own slot.

        The caller must be recorded by ``record_lead_child`` or ``record_managed_child`` for this Swarm,
        and the slot must have been assigned by marker or dispatch, or already belong to the same task.
        """
        conv_id = _require_non_empty(request.conversation_id, "conversation_id")
        subagent_id = _require_non_empty(request.subagent_id, "subagent_id")
        if member == COORDINATOR_NAME:
            raise AuthorizationError("Subagents cannot check in as coordinator")
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> MemberRecord:
            swarm = _load_swarm_or_raise(conn, swarm_id, require_active=True)
            if conv_id != swarm.lead_conversation_id:
                raise AuthorizationError("Conversation lineage does not match this Swarm's Lead")
            if (child := _lead_child(conn, swarm_id, subagent_id)) is None:
                _refuse_foreign_child(conn, swarm_id, member, subagent_id)

            m_row = conn.execute(
                "SELECT * FROM members WHERE swarm_id = ? AND name = ?",
                (swarm_id, member),
            ).fetchone()
            if m_row is None:
                raise NotFoundError(f"Member {member!r} not found in Swarm {swarm_id!r}")
            current = _parse_member(m_row)
            if current.run_state == "killed":
                raise ConflictError(f"Member {member!r} is killed and cannot be claimed")
            dispatches = _latest_member_dispatches(conn, swarm_id)
            dispatch = dispatches.get(member)
            if _dispatched_to_other_subagent(dispatch, subagent_id):
                if own_slot := _find_assigned_slot(
                    conn, current, dispatches, subagent_id, marker_member=child["member"]
                ):
                    raise AuthorizationError(
                        f"Member {member!r} was dispatched to another subagent",
                        step="check in to your assigned slot with "
                        f'swarm_read(action="checkin", swarm_id="{swarm_id}", member="{own_slot}").',
                    )
                raise AuthorizationError(
                    f"Member {member!r} was dispatched to another subagent",
                    step="report this refusal in your final answer.",
                )
            if (
                current.subagent_id is not None
                and current.subagent_id != subagent_id
                and current.run_state in ("starting", "running")
            ):
                raise ConflictError(f"Member {member!r} is already owned by another live task")
            if current.run_state != "planned" and current.subagent_id != subagent_id:
                raise ConflictError(
                    f"Member {member!r} already ran under task {current.subagent_id!r}; only that task "
                    "can claim it again. The Lead resumes it with "
                    f'delegate_task(action="continue", subagent_id="{current.subagent_id}", '
                    'message="<next instruction>").'
                )
            if (
                current.subagent_id != subagent_id
                and (dispatch is None or dispatch.subagent_id != subagent_id)
                and child["member"] != member
            ):
                raise UnassignedSlotError(
                    swarm_id,
                    _find_assigned_slot(
                        conn, current, dispatches, subagent_id, marker_member=child["member"]
                    ),
                )
            _leave_lane(conn, current, subagent_id, now, by_lead=child["action"] == LEAD_CHILD_ACTION)
            prev_states = _prepare_plan_states(conn, swarm, now, {member})

            next_child_session_id = (
                request.child_session_id
                if current.subagent_id != subagent_id or request.child_session_id is not None
                else current.child_session_id
            )
            try:
                conn.execute(
                    "UPDATE members SET run_state = 'running', subagent_id = ?, "
                    "child_session_id = ?, updated_at = ? "
                    "WHERE swarm_id = ? AND name = ?",
                    (subagent_id, next_child_session_id, now, swarm_id, member),
                )
            except sqlite3.IntegrityError as exc:
                raise ConflictError(
                    f"Task {subagent_id!r} is already bound to another member in Swarm {swarm_id!r}"
                ) from exc

            open_run = conn.execute(
                "SELECT id FROM member_runs "
                "WHERE swarm_id = ? AND member = ? AND subagent_id = ? AND ended_at IS NULL "
                "ORDER BY id DESC LIMIT 1",
                (swarm_id, member, subagent_id),
            ).fetchone()
            run_id = None
            if open_run is None:
                delegation_id = _inherited_delegation_id(conn, swarm_id, member, subagent_id, dispatch)
                requested_option = _inherited_requested_option(conn, swarm_id, member, subagent_id, dispatch)
                run_id = conn.execute(
                    "INSERT INTO member_runs "
                    "(swarm_id, member, subagent_id, child_session_id, delegation_id, requested_option, "
                    "started_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                    (
                        swarm_id,
                        member,
                        subagent_id,
                        next_child_session_id,
                        delegation_id,
                        requested_option,
                        now,
                    ),
                ).lastrowid
            elif request.child_session_id is not None:
                conn.execute(
                    "UPDATE member_runs SET child_session_id = COALESCE(child_session_id, ?) WHERE id = ?",
                    (request.child_session_id, int(open_run["id"])),
                )

            conn.execute(
                "UPDATE swarms SET rev = rev + 1, updated_at = ? WHERE id = ?",
                (now, swarm_id),
            )
            _insert_audit(
                conn,
                _AuditEntry(
                    swarm_id=swarm_id,
                    at=now,
                    actor=member,
                    action="checkin",
                    detail=_checkin_detail(request, subagent_id, run_id),
                ),
            )
            _record_plan_events(conn, swarm_id, now, prev_states)
            updated = conn.execute(
                "SELECT * FROM members WHERE swarm_id = ? AND name = ?",
                (swarm_id, member),
            ).fetchone()
            assert updated is not None
            return _parse_member(updated)

        return self._db.write_transaction(_tx)

    def find_member_by_runtime_id(
        self,
        *,
        subagent_id: str | None = None,
        child_session_id: str | None = None,
    ) -> tuple[SwarmRecord, MemberRecord] | None:
        """Resolve an active (Swarm, Member) pair strictly from runtime subagent/session identity."""
        if not subagent_id and not child_session_id:
            return None

        def _q(conn: sqlite3.Connection) -> tuple[SwarmRecord, MemberRecord] | None:
            member_row: sqlite3.Row | None = None
            if subagent_id:
                member_row = conn.execute(
                    "SELECT m.* FROM members m JOIN swarms s ON s.id = m.swarm_id "
                    "WHERE s.state = 'active' AND m.subagent_id = ? LIMIT 1",
                    (subagent_id,),
                ).fetchone()
            if member_row is None and child_session_id:
                member_row = conn.execute(
                    "SELECT m.* FROM members m JOIN swarms s ON s.id = m.swarm_id "
                    "WHERE s.state = 'active' AND m.child_session_id = ? "
                    "ORDER BY m.updated_at DESC LIMIT 1",
                    (child_session_id,),
                ).fetchone()
            if member_row is None:
                return None
            member_rec = _parse_member(member_row)
            swarm_row = conn.execute("SELECT * FROM swarms WHERE id = ?", (member_rec.swarm_id,)).fetchone()
            if swarm_row is None or str(swarm_row["state"]) != "active":
                return None
            return _parse_swarm(swarm_row), member_rec

        return self._db.read(_q)

    def lane_of(self, task: str) -> tuple[SwarmRecord, dict[str, MemberRecord]] | None:
        """The Swarm of the running Member with this runtime id, and whom it leads. None for others."""
        found = self.find_member_by_runtime_id(subagent_id=task)
        if found is None or found[1].run_state != "running":
            return None
        swarm, me = found
        led = {m.name: m for m in self.list_members(swarm.id) if m.manager == me.name}
        return (swarm, led) if led else None

    def division(self, swarm_id: str) -> str | None:
        """`checkers` or `lanes`, by the setting when this Swarm began. None when it is not divided."""
        return self._db.read(lambda conn: _began_divided(conn, swarm_id))

    def cut_members(self, swarm_id: str, manager: str) -> tuple[MemberRecord, ...]:
        """The Members of `manager` whose last Run was cut with an earlier Run of it, since that Run began."""

        def _q(conn: sqlite3.Connection) -> tuple[MemberRecord, ...]:
            rows = conn.execute(
                "WITH cut AS (SELECT id, actor, json_extract(detail_redacted_json, '$.run_id') AS run_id "
                "FROM audit_events WHERE swarm_id = ?1 AND action = 'run_stop' "
                "AND json_extract(detail_redacted_json, '$.cut_with') = ?2 "
                "AND id > (SELECT MIN(id) FROM (SELECT id FROM audit_events WHERE swarm_id = ?1 "
                "AND action = 'run_start' AND actor = ?2 ORDER BY id DESC LIMIT 2))) "
                "SELECT m.* FROM cut JOIN members m ON m.swarm_id = ?1 AND m.name = cut.actor "
                "WHERE m.manager = ?2 AND m.run_state = 'stopped' AND cut.run_id = "
                "(SELECT MAX(id) FROM member_runs WHERE swarm_id = ?1 AND member = m.name) ORDER BY cut.id",
                (swarm_id, manager),
            )
            return tuple(map(_parse_member, rows))

        return self._db.read(_q)

    def count_unread_mentions(self, swarm_id: str, member: str) -> int:
        """How many posts are unread for `member`."""
        return len(self.unread_posts(swarm_id, member))

    def unread_posts(self, swarm_id: str, member: str) -> tuple[UnreadPost, ...]:
        """The posts that call `member` and that it was not given in full, oldest first."""
        return self._db.read(lambda conn: load_unread(conn, swarm_id, member).get(member, ()))

    def prune_closed_swarms(
        self,
        *,
        retention_days: int = DEFAULT_RETENTION_DAYS,
        apply: bool = False,
        actor: str = SYSTEM_AUTHOR,
    ) -> PruneResult:
        """Identify (dry-run default) or delete closed Swarms older than retention_days."""
        if retention_days < 0:
            raise ValidationError("retention_days must be >= 0")
        now = self._now()
        cutoff_ts = now - retention_days * 86400

        if not self._db.exists():
            return PruneResult(
                applied=apply,
                retention_days=retention_days,
                cutoff_ts=cutoff_ts,
                candidate_ids=(),
                deleted_ids=(),
            )

        if not apply:

            def _dry(conn: sqlite3.Connection) -> tuple[str, ...]:
                rows = conn.execute(
                    "SELECT id FROM swarms "
                    "WHERE state = 'closed' AND COALESCE(closed_at, updated_at) < ? "
                    "ORDER BY created_at ASC, id ASC",
                    (cutoff_ts,),
                ).fetchall()
                return tuple(str(r["id"]) for r in rows)

            candidates = self._db.read(_dry)
            return PruneResult(
                applied=False,
                retention_days=retention_days,
                cutoff_ts=cutoff_ts,
                candidate_ids=candidates,
                deleted_ids=(),
            )

        def _apply(conn: sqlite3.Connection) -> tuple[str, ...]:
            rows = conn.execute(
                "SELECT id FROM swarms "
                "WHERE state = 'closed' AND COALESCE(closed_at, updated_at) < ? "
                "ORDER BY created_at ASC, id ASC",
                (cutoff_ts,),
            ).fetchall()
            ids = tuple(str(r["id"]) for r in rows)
            if ids:
                placeholders = ",".join("?" for _ in ids)
                conn.execute(f"DELETE FROM swarms WHERE id IN ({placeholders})", list(ids))
                _insert_audit(
                    conn,
                    _AuditEntry(
                        swarm_id=None,
                        at=now,
                        actor=actor,
                        action="prune",
                        detail={
                            "deleted_count": len(ids),
                            "retention_days": retention_days,
                            "cutoff_ts": cutoff_ts,
                        },
                    ),
                )
            return ids

        deleted = self._db.write_transaction(_apply)
        return PruneResult(
            applied=True,
            retention_days=retention_days,
            cutoff_ts=cutoff_ts,
            candidate_ids=deleted,
            deleted_ids=deleted,
        )
