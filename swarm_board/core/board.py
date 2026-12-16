"""Durable Swarm Board domain operations over SQLite."""

from __future__ import annotations

import json
import re
import secrets
import sqlite3
import time
from collections import Counter
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal, cast

from .db import SwarmDB
from .member_models import normalize_route_name
from .mentions import parse_references, parse_seq_references
from .models import (
    COORDINATOR_NAME,
    DEFAULT_MAX_LIVE_MEMBERS,
    DEFAULT_RETENTION_DAYS,
    MAX_READ_LIMIT,
    SYSTEM_AUTHOR,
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
    NotFoundError,
    PostResult,
    PruneResult,
    ReadQuery,
    ReadResult,
    RunBinding,
    RunState,
    SwarmRecord,
    SwarmSpec,
    SwarmState,
    ValidationError,
    WorkspacePolicy,
    validate_member_name,
    validate_plan,
    validate_post_text,
)
from .redact import _TRUNCATED_JSON, plan_audit_summary, serialize_audit_detail
from .verdicts import REJECT_CAP, RejectRound, cap_notice, is_verdict, parse_rejects, tally_rejects
from .write_sets import check_disjoint, validate_write_set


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
    )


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
        summary_redacted=str(row["summary_redacted"]) if row["summary_redacted"] is not None else None,
        requested_option=(str(row["requested_option"]) if row["requested_option"] is not None else None),
    )


def _parse_message(row: sqlite3.Row) -> MessageRecord:
    mentions_raw = json.loads(str(row["mentions_json"]))
    refs_raw = json.loads(str(row["refs_json"]))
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


def _parse_audit(row: sqlite3.Row) -> AuditEventRecord:
    detail_raw = json.loads(str(row["detail_redacted_json"]))
    action = str(row["action"])
    detail = detail_raw if isinstance(detail_raw, dict) else {}
    if action in (RUN_MODEL_ACTION, RUN_REQUEST_MODEL_ACTION):
        detail = _sanitize_model_audit_detail(detail)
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


def _validate_member_specs(members: Sequence[MemberSpec]) -> list[MemberSpec]:
    seen: set[str] = set()
    validated: list[MemberSpec] = []
    for spec in members:
        name = validate_member_name(spec.name, allow_coordinator=False)
        if name in seen:
            raise ValidationError(f"Duplicate member name {name!r} in enlist request")
        seen.add(name)
        if spec.role not in VALID_MEMBER_ROLES or spec.role == "coordinator":
            raise ValidationError(f"Invalid enlisted member role {spec.role!r}")
        if spec.workspace_policy not in VALID_WORKSPACE_POLICIES:
            raise ValidationError(f"Invalid workspace_policy {spec.workspace_policy!r}")
        if spec.workspace_policy == "paths":
            validate_write_set(name, spec.owned_paths)
        if spec.brief is not None:
            try:
                validate_post_text(spec.brief)
            except ValidationError as exc:
                raise ValidationError(f"Invalid brief for member {name!r}: {exc}") from exc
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
# Check-in admits only these direct children; the record lives in audit_events (no seventh table).
LEAD_CHILD_ACTION = "lead_child"


def _is_lead_child(conn: sqlite3.Connection, swarm_id: str, subagent_id: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM audit_events WHERE swarm_id = ? AND action = ? "
        "AND json_extract(detail_redacted_json, '$.subagent_id') = ? LIMIT 1",
        (swarm_id, LEAD_CHILD_ACTION, subagent_id),
    ).fetchone()
    return row is not None


# History action recording a subagent first started under a parent that is not the Lead (a Member
# or any of its descendants). The first parent seen decides: such a task never becomes a lead_child.
MEMBER_CHILD_ACTION = "member_child"

# History action recording the dispatch outcome for a planned Member slot (newest row wins).
MEMBER_DISPATCH_ACTION = "member_dispatch"

# History action recording the child model metadata reported for a Run at delegate_task post_tool_call.
RUN_MODEL_ACTION = "run_model"
# History action recording the child model metadata observed on a mapped Run's first API request.
RUN_REQUEST_MODEL_ACTION = "run_request_model"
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
    """Middleware-settled route (named route or explicit None) handed to bind_member_run."""

    option: str | None = None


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
            conn.execute("UPDATE member_runs SET requested_option = ? WHERE id = ?", (option, run_id))
        return
    if (
        first_for_subagent
        and _run_started_with_settled_route(conn, key.swarm_id, run_id)
        and current_opt != option
    ):
        conn.execute("UPDATE member_runs SET requested_option = ? WHERE id = ?", (option, run_id))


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


def _latest_member_dispatches_from_events(
    events: Sequence[AuditEventRecord],
) -> dict[str, MemberDispatch]:
    latest: dict[str, MemberDispatch] = {}
    for event in events:
        if event.action != MEMBER_DISPATCH_ACTION:
            continue
        parsed = _dispatch_from_detail(event.detail)
        if parsed is not None:
            latest[parsed.member] = parsed
    return latest


def _latest_member_dispatches(conn: sqlite3.Connection, swarm_id: str) -> dict[str, MemberDispatch]:
    """Return each Member's newest member_dispatch record (ORDER BY id ASC, last wins)."""
    rows = conn.execute(
        "SELECT detail_redacted_json FROM audit_events WHERE swarm_id = ? AND action = ? ORDER BY id ASC",
        (swarm_id, MEMBER_DISPATCH_ACTION),
    ).fetchall()
    latest: dict[str, MemberDispatch] = {}
    for row in rows:
        raw = json.loads(str(row["detail_redacted_json"]))
        if isinstance(raw, dict):
            parsed = _dispatch_from_detail(raw)
            if parsed is not None:
                latest[parsed.member] = parsed
    return latest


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
    swarm_id: str,
    dispatches: Mapping[str, MemberDispatch],
    subagent_id: str,
    *,
    exclude_member: str,
) -> str | None:
    """Find a live Member slot mapped to subagent_id (unowned or already owned by it)."""
    rows = conn.execute(
        "SELECT name FROM members WHERE swarm_id = ? AND name != ? AND name != ? "
        "AND run_state != 'killed' AND (subagent_id IS NULL OR subagent_id = ?) "
        "ORDER BY created_at ASC, name ASC",
        (swarm_id, exclude_member, COORDINATOR_NAME, subagent_id),
    ).fetchall()
    for row in rows:
        name = str(row["name"])
        rec = dispatches.get(name)
        if rec is not None and rec.subagent_id == subagent_id:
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
    """Active Swarms whose tree (lead_child or member_child rows) holds the parent, by its
    session id or by its task id (exact string match)."""
    rows = conn.execute(
        "SELECT DISTINCT a.swarm_id FROM audit_events a JOIN swarms s ON s.id = a.swarm_id "
        "WHERE s.state = 'active' AND a.action IN (?, ?) AND ("
        "json_extract(a.detail_redacted_json, '$.child_session_id') = ? "
        "OR json_extract(a.detail_redacted_json, '$.subagent_id') = ?) "
        "ORDER BY a.swarm_id",
        (LEAD_CHILD_ACTION, MEMBER_CHILD_ACTION, parent_session_id, parent_subagent_id),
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


def _count_unread_mentions_conn(conn: sqlite3.Connection, swarm_id: str, member: str) -> int:
    c_row = conn.execute(
        "SELECT last_read_seq FROM cursors WHERE swarm_id = ? AND member = ?",
        (swarm_id, member),
    ).fetchone()
    last_read = int(c_row["last_read_seq"]) if c_row is not None else 0
    rows = conn.execute(
        "SELECT mentions_json, mention_all FROM messages WHERE swarm_id = ? AND seq > ? AND author != ?",
        (swarm_id, last_read, member),
    ).fetchall()
    count = 0
    for row in rows:
        if int(row["mention_all"]):
            count += 1
            continue
        mentions = json.loads(str(row["mentions_json"]))
        if isinstance(mentions, list) and member in mentions:
            count += 1
    return count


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


@dataclass(frozen=True, slots=True)
class _InsertedMessage:
    message: MessageRecord
    warnings: tuple[str, ...]
    unknown_mentions: tuple[str, ...]
    killed_mentions: tuple[str, ...]
    stopped_mentions: tuple[str, ...]


def _insert_message(
    conn: sqlite3.Connection,
    entry: _MessageInsert,
    roster: Mapping[str, MemberRecord],
) -> _InsertedMessage:
    parsed = parse_references(entry.text, roster=roster.keys())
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

    if entry.mention_first is not None:
        live_mentions = [entry.mention_first, *(m for m in live_mentions if m != entry.mention_first)]

    warnings: list[str] = []
    for unknown in parsed.unknown_mentions:
        warnings.append(f"Unknown mention: @{unknown}")
    for killed_name in killed_mentions:
        warnings.append(f"Mentioned member @{killed_name} is killed and cannot receive work")
    for stopped_name in stopped_mentions:
        warnings.append(
            f"Mentioned member @{stopped_name} is stopped; resume via delegate_task(action='continue')"
        )

    stored_recipients = ("all", *live_mentions) if parsed.mention_all else tuple(live_mentions)
    seq_refs = parse_seq_references(entry.text, recipients=stored_recipients)
    combined_refs = tuple(dict.fromkeys([*seq_refs, *entry.refs]))
    conn.execute(
        "INSERT INTO messages "
        "(swarm_id, seq, author, kind, text, mentions_json, mention_all, refs_json, created_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            entry.swarm_id,
            entry.seq,
            entry.author,
            entry.kind,
            entry.text,
            json.dumps(live_mentions, ensure_ascii=False, separators=(",", ":")),
            1 if parsed.mention_all else 0,
            json.dumps(list(combined_refs), separators=(",", ":")),
            entry.now,
        ),
    )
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
    return _InsertedMessage(
        message=message,
        warnings=tuple(warnings),
        unknown_mentions=parsed.unknown_mentions,
        killed_mentions=tuple(killed_mentions),
        stopped_mentions=tuple(stopped_mentions),
    )


def _reject_rounds(
    conn: sqlite3.Connection, swarm_id: str, roles: Mapping[str, MemberRole]
) -> tuple[RejectRound, ...]:
    """Tally the REJECT verdicts of every post a verifier wrote in this Swarm (no stored counter)."""
    verifiers = [name for name, role in roles.items() if role == "verifier"]
    if not verifiers:
        return ()
    rows = conn.execute(
        f"SELECT * FROM messages WHERE swarm_id = ? AND author IN ({','.join('?' * len(verifiers))}) "
        "ORDER BY seq ASC",
        (swarm_id, *verifiers),
    ).fetchall()
    return tally_rejects((_parse_message(r) for r in rows), roles)


class SwarmBoard:
    """High-level durable Swarm Board API backed by SQLite."""

    def __init__(
        self,
        db: SwarmDB | str | Path,
        *,
        clock: Callable[[], float] = time.time,
        max_live_members: int = DEFAULT_MAX_LIVE_MEMBERS,
    ) -> None:
        self._db = db if isinstance(db, SwarmDB) else SwarmDB(db)
        self._clock = clock
        self._max_live_members = max_live_members

    @property
    def db(self) -> SwarmDB:
        return self._db

    def _now(self) -> int:
        return int(self._clock())

    def inspect_health(self) -> DBHealth:
        return self._db.inspect_health()

    def create_swarm(
        self,
        spec: SwarmSpec,
        *,
        member_models_effective: str | None = None,
    ) -> SwarmRecord:
        """Create an active Swarm, auto-register coordinator, and enlist optional Wave 1 Members."""
        title = _require_non_empty(spec.title, "title")
        lead_session_id = _require_non_empty(spec.lead_session_id, "lead_session_id")
        lead_conversation_id = _require_non_empty(spec.lead_conversation_id, "lead_conversation_id")
        profile = _require_non_empty(spec.profile, "profile")
        clean_plan = validate_plan(spec.plan) if spec.plan is not None else {}
        validated_members = _validate_member_specs(spec.members)
        cap = spec.max_live_members if spec.max_live_members is not None else self._max_live_members
        if cap < 1:
            raise ValidationError("max_live_members must be >= 1")
        if len(validated_members) > cap:
            raise ConflictError(
                f"Enlisting {len(validated_members)} members exceeds max_live_members ({cap})"
            )

        swarm_id = f"sw_{secrets.token_hex(6)}"
        now = self._now()
        plan_json = json.dumps(clean_plan, ensure_ascii=False, separators=(",", ":"))

        def _tx(conn: sqlite3.Connection) -> SwarmRecord:
            _refuse_overlapping_write_sets((), validated_members)
            try:
                conn.execute(
                    "INSERT INTO swarms "
                    "(id, title, goal, plan_json, state, lead_session_id, lead_conversation_id, "
                    "surface, profile, head_seq, rev, created_at, updated_at, closed_at) "
                    "VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, 0, 1, ?, ?, NULL)",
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
                raise ConflictError(f"Lead session {lead_session_id!r} already has an active Swarm") from exc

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
                    "brief_seq, run_state, subagent_id, child_session_id, killed_at, created_at, updated_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, NULL, 'planned', NULL, NULL, NULL, ?, ?)",
                    (
                        swarm_id,
                        m_spec.name,
                        m_spec.role,
                        m_spec.option_hint,
                        m_spec.workspace_policy,
                        paths_json,
                        now,
                        now,
                    ),
                )
                conn.execute(
                    "INSERT INTO cursors (swarm_id, member, last_read_seq, updated_at) VALUES (?, ?, 0, ?)",
                    (swarm_id, m_spec.name, now),
                )

            if any(m_spec.brief is not None for m_spec in validated_members):
                roster_rows = conn.execute("SELECT * FROM members WHERE swarm_id = ?", (swarm_id,)).fetchall()
                roster = {str(r["name"]): _parse_member(r) for r in roster_rows}
                head_seq = 0
                for m_spec in validated_members:
                    if m_spec.brief is None:
                        continue
                    head_seq += 1
                    _insert_message(
                        conn,
                        _MessageInsert(
                            swarm_id=swarm_id,
                            seq=head_seq,
                            author=COORDINATOR_NAME,
                            kind="brief",
                            text=m_spec.brief,
                            now=now,
                            mention_first=m_spec.name,
                        ),
                        roster,
                    )
                    conn.execute(
                        "UPDATE members SET brief_seq = ? WHERE swarm_id = ? AND name = ?",
                        (head_seq, swarm_id, m_spec.name),
                    )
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
    ) -> tuple[MemberRecord, ...]:
        """Enlist one or more named Members into an active Swarm."""
        if not members:
            raise ValidationError("members must be non-empty")
        validated = _validate_member_specs(members)
        cap = max_live_members if max_live_members is not None else self._max_live_members
        if cap < 1:
            raise ValidationError("max_live_members must be >= 1")
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> tuple[MemberRecord, ...]:
            swarm = _load_swarm_or_raise(conn, swarm_id, require_active=True)
            existing_rows = conn.execute("SELECT * FROM members WHERE swarm_id = ?", (swarm_id,)).fetchall()
            existing = {str(r["name"]): _parse_member(r) for r in existing_rows}

            for spec in validated:
                prev = existing.get(spec.name)
                if prev is not None:
                    if prev.run_state == "killed":
                        raise ConflictError(
                            f"Member name {spec.name!r} was killed and cannot be recycled in this Swarm"
                        )
                    raise ConflictError(f"Member {spec.name!r} already exists in Swarm {swarm_id!r}")
            _refuse_overlapping_write_sets(tuple(existing.values()), validated)

            live_count = sum(
                1 for m in existing.values() if m.role != "coordinator" and m.run_state != "killed"
            )
            if live_count + len(validated) > cap:
                raise ConflictError(
                    f"Enlisting {len(validated)} members would exceed max_live_members ({cap}; "
                    f"currently {live_count} live)"
                )

            for spec in validated:
                paths_json = json.dumps(list(spec.owned_paths), ensure_ascii=False, separators=(",", ":"))
                conn.execute(
                    "INSERT INTO members "
                    "(swarm_id, name, role, option_hint, workspace_policy, owned_paths_json, "
                    "brief_seq, run_state, subagent_id, child_session_id, killed_at, created_at, updated_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, NULL, 'planned', NULL, NULL, NULL, ?, ?)",
                    (
                        swarm_id,
                        spec.name,
                        spec.role,
                        spec.option_hint,
                        spec.workspace_policy,
                        paths_json,
                        now,
                        now,
                    ),
                )
                conn.execute(
                    "INSERT INTO cursors (swarm_id, member, last_read_seq, updated_at) VALUES (?, ?, 0, ?)",
                    (swarm_id, spec.name, now),
                )

            head_seq = swarm.head_seq
            if any(spec.brief is not None for spec in validated):
                roster_rows = conn.execute("SELECT * FROM members WHERE swarm_id = ?", (swarm_id,)).fetchall()
                roster = {str(r["name"]): _parse_member(r) for r in roster_rows}
                for spec in validated:
                    if spec.brief is None:
                        continue
                    head_seq += 1
                    _insert_message(
                        conn,
                        _MessageInsert(
                            swarm_id=swarm_id,
                            seq=head_seq,
                            author=COORDINATOR_NAME,
                            kind="brief",
                            text=spec.brief,
                            now=now,
                            mention_first=spec.name,
                        ),
                        roster,
                    )
                    conn.execute(
                        "UPDATE members SET brief_seq = ? WHERE swarm_id = ? AND name = ?",
                        (head_seq, swarm_id, spec.name),
                    )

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
            if member_models is not None:
                enlist_detail["member_models"] = member_models
                if member_models_effective is not None:
                    enlist_detail["member_models_effective"] = member_models_effective
                enlist_detail["options"] = [s.option for s in validated]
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
        clean_plan = validate_plan(plan)
        plan_json = json.dumps(clean_plan, ensure_ascii=False, separators=(",", ":"))
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> SwarmRecord:
            swarm = _load_swarm_or_raise(conn, swarm_id, require_active=True)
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
            raise ValidationError("Cannot kill the coordinator member")
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> MemberRecord:
            _load_swarm_or_raise(conn, swarm_id, require_active=True)
            row = conn.execute(
                "SELECT * FROM members WHERE swarm_id = ? AND name = ?",
                (swarm_id, member),
            ).fetchone()
            if row is None:
                raise NotFoundError(f"Member {member!r} not found in Swarm {swarm_id!r}")
            current = _parse_member(row)
            if current.run_state == "killed":
                return current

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
        """Close or abandon an active Swarm and append a system [done] Board marker."""
        if state not in ("closed", "abandoned"):
            raise ValidationError(f"Invalid close state {state!r}")
        now = self._now()
        suffix = f" from {source}" if source else ""
        text = f"[done] Swarm {state}{suffix}." if not summary else f"[done] Swarm {state}{suffix}: {summary}"
        validate_post_text(text)

        def _tx(conn: sqlite3.Connection) -> SwarmRecord:
            swarm = _load_swarm_or_raise(conn, swarm_id, require_active=True)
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
            _insert_audit(
                conn,
                _AuditEntry(
                    swarm_id=swarm_id,
                    at=now,
                    actor=actor,
                    action="close",
                    detail={"head_seq": new_seq, "has_summary": bool(summary and summary.strip())},
                ),
            )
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
                ),
                roster,
            )
            head_seq = new_seq
            changed: tuple[RejectRound, ...] = ()
            roles = {name: rec.role for name, rec in roster.items()}
            if is_verdict(inserted.message, roles) and parse_rejects(text, roster=roles):
                changed = tuple(r for r in _reject_rounds(conn, swarm_id, roles) if new_seq in r.seqs)
                for reached in changed:
                    if reached.count == REJECT_CAP:
                        head_seq += 1
                        notice = cap_notice(reached)
                        _insert_message(
                            conn,
                            _MessageInsert(swarm_id, head_seq, SYSTEM_AUTHOR, "system", notice, now),
                            roster,
                        )
            conn.execute(
                "UPDATE swarms SET head_seq = ?, rev = ?, updated_at = ? WHERE id = ?",
                (head_seq, new_rev, now, swarm_id),
            )
            return PostResult(
                message=inserted.message,
                rev=new_rev,
                warnings=inserted.warnings,
                unknown_mentions=inserted.unknown_mentions,
                killed_mentions=inserted.killed_mentions,
                stopped_mentions=inserted.stopped_mentions,
                reject_rounds=changed,
            )

        return self._db.write_transaction(_tx)

    def reject_rounds(self, swarm_id: str) -> tuple[RejectRound, ...]:
        """REJECT verdicts per producer and criterion key over the whole Swarm, derived from its posts."""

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
            cursor_before: int | None = None
            if reader is not None:
                c_row = conn.execute(
                    "SELECT * FROM cursors WHERE swarm_id = ? AND member = ?",
                    (swarm_id, reader),
                ).fetchone()
                if c_row is None:
                    raise NotFoundError(f"Reader {reader!r} is not a member of Swarm {swarm_id!r}")
                cursor_before = int(c_row["last_read_seq"])

            default_since = cursor_before if cursor_before is not None else 0
            messages, has_more = _query_messages_rows(
                conn,
                swarm_id,
                opts,
                default_since=default_since,
            )

            cursor_after = cursor_before
            rev = swarm.rev
            if write_cursor and reader is not None and cursor_before is not None and messages:
                candidate = _advance_cursor_contiguously(cursor_before, messages)
                if candidate > cursor_before:
                    now = self._now()
                    conn.execute(
                        "UPDATE cursors SET last_read_seq = ?, updated_at = ? "
                        "WHERE swarm_id = ? AND member = ?",
                        (candidate, now, swarm_id, reader),
                    )
                    conn.execute(
                        "UPDATE swarms SET rev = rev + 1, updated_at = ? WHERE id = ?",
                        (now, swarm_id),
                    )
                    cursor_after = candidate
                    rev = swarm.rev + 1

            return ReadResult(
                messages=messages,
                head_seq=swarm.head_seq,
                rev=rev,
                cursor_before=cursor_before,
                cursor_after=cursor_after,
                has_more=has_more,
            )

        if opts.advance_cursor and reader is not None:
            return self._db.write_transaction(lambda conn: _execute(conn, write_cursor=True))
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
                    f"SELECT * FROM audit_events WHERE swarm_id = ? ORDER BY id {direction} LIMIT ?",
                    (swarm_id, limit),
                ).fetchall()
            else:
                rows = conn.execute(
                    f"SELECT * FROM audit_events ORDER BY id {direction} LIMIT ?",
                    (limit,),
                ).fetchall()
            return tuple(_parse_audit(r) for r in rows)

        return self._db.read(_q)

    def bind_member_run(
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
            dispatch = _latest_member_dispatches(conn, swarm_id).get(member)
            if (
                dispatch is not None
                and dispatch.subagent_id is not None
                and dispatch.subagent_id != subagent_id
                and current.subagent_id is None
            ):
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
            _insert_audit(
                conn,
                _AuditEntry(
                    swarm_id=swarm_id,
                    at=now,
                    actor=member,
                    action="run_start",
                    detail={
                        "run_id": run_id,
                        "subagent_id": subagent_id,
                        "child_session_id": child_session_id,
                        "delegation_id": delegation_id,
                        **({"route_settled": True} if final_route_settled else {}),
                    },
                ),
            )
            run_row = conn.execute("SELECT * FROM member_runs WHERE id = ?", (run_id,)).fetchone()
            assert run_row is not None
            return _parse_run(run_row)

        return self._db.write_transaction(_tx)

    def has_open_run(self, child_session_id: str) -> bool:
        """Whether any Run of this child session is still open, whatever its Swarm's state."""
        if not child_session_id or not child_session_id.strip():
            return False

        def _q(conn: sqlite3.Connection) -> bool:
            row = conn.execute(
                "SELECT 1 FROM member_runs WHERE child_session_id = ? AND ended_at IS NULL LIMIT 1",
                (child_session_id,),
            ).fetchone()
            return row is not None

        return self._db.read(_q)

    def finish_member_run(
        self,
        child_session_id: str,
        *,
        end_status: EndStatus = "completed",
    ) -> MemberRunRecord | None:
        """Close the latest open Run for child_session_id and record unread mention status."""
        if end_status not in VALID_END_STATUSES:
            raise ValidationError(f"Invalid end_status {end_status!r}")
        if not child_session_id or not child_session_id.strip():
            return None
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> MemberRunRecord | None:
            run_row = conn.execute(
                "SELECT * FROM member_runs WHERE child_session_id = ? AND ended_at IS NULL "
                "ORDER BY id DESC LIMIT 1",
                (child_session_id,),
            ).fetchone()
            if run_row is None:
                return None

            run = _parse_run(run_row)
            unread_count = _count_unread_mentions_conn(conn, run.swarm_id, run.member)
            ended_with_unread = 1 if unread_count > 0 else 0

            conn.execute(
                "UPDATE member_runs SET ended_at = ?, end_status = ?, ended_with_unread = ?, "
                "summary_redacted = NULL WHERE id = ?",
                (now, end_status, ended_with_unread, run.id),
            )

            m_row = conn.execute(
                "SELECT run_state FROM members WHERE swarm_id = ? AND name = ?",
                (run.swarm_id, run.member),
            ).fetchone()
            if m_row is not None and str(m_row["run_state"]) != "killed":
                conn.execute(
                    "UPDATE members SET run_state = 'stopped', updated_at = ? "
                    "WHERE swarm_id = ? AND name = ?",
                    (now, run.swarm_id, run.member),
                )

            conn.execute(
                "UPDATE swarms SET rev = rev + 1, updated_at = ? WHERE id = ?",
                (now, run.swarm_id),
            )
            _insert_audit(
                conn,
                _AuditEntry(
                    swarm_id=run.swarm_id,
                    at=now,
                    actor=run.member,
                    action="run_stop",
                    detail={
                        "run_id": run.id,
                        "end_status": end_status,
                        "ended_with_unread": bool(ended_with_unread),
                    },
                ),
            )
            updated = conn.execute("SELECT * FROM member_runs WHERE id = ?", (run.id,)).fetchone()
            assert updated is not None
            return _parse_run(updated)

        return self._db.write_transaction(_tx)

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
            _load_swarm_or_raise(conn, swarm_id, require_active=True)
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

    def record_run_request_model(
        self,
        swarm_id: str,
        *,
        run_id: int,
        model: str,
        provider: str | None = None,
        reasoning_effort: str | None = None,
    ) -> bool:
        """Record the model metadata observed on a mapped Run's first API request (at most once per Run)."""
        if run_id < 1:
            return False
        clean_model = _normalize_model_id(model)
        if clean_model is None:
            return False
        clean_provider = _normalize_provider_id(provider)
        clean_effort = _normalize_effort_id(reasoning_effort)
        now = self._now()

        def _tx(conn: sqlite3.Connection) -> bool:
            _load_swarm_or_raise(conn, swarm_id, require_active=True)
            run_row = conn.execute(
                "SELECT member, subagent_id FROM member_runs WHERE id = ? AND swarm_id = ? LIMIT 1",
                (run_id, swarm_id),
            ).fetchone()
            if run_row is None:
                return False
            existing = conn.execute(
                "SELECT 1 FROM audit_events WHERE swarm_id = ? AND action = ? "
                "AND json_extract(detail_redacted_json, '$.run_id') = ? LIMIT 1",
                (swarm_id, RUN_REQUEST_MODEL_ACTION, run_id),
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
                    action=RUN_REQUEST_MODEL_ACTION,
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
            if _is_lead_child(conn, swarm_id, task):
                return swarm_id
            _insert_audit(
                conn,
                _AuditEntry(
                    swarm_id=swarm_id,
                    at=now,
                    actor=COORDINATOR_NAME,
                    action=LEAD_CHILD_ACTION,
                    detail={"subagent_id": task, "child_session_id": child_session_id},
                ),
            )
            conn.execute("UPDATE swarms SET rev = rev + 1, updated_at = ? WHERE id = ?", (now, swarm_id))
            return swarm_id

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
                if _is_lead_child(conn, swarm_id, task):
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
        """Claim a Member slot: only a direct child of the Lead, only into a slot it may own.

        The caller must be recorded by ``record_lead_child`` for this Swarm, and the slot must have
        never run (``planned``) or already belong to the same task.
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
            if not _is_lead_child(conn, swarm_id, subagent_id):
                raise AuthorizationError(
                    f"Task {subagent_id!r} was not started directly by this Swarm's Lead, so it cannot "
                    "check in. Only subagents the Lead dispatches with delegate_task are Members; a "
                    "subagent started by a Member is not. Report back to whoever started you instead."
                )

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
            if (
                dispatch is not None
                and dispatch.subagent_id is not None
                and dispatch.subagent_id != subagent_id
            ):
                own_slot = _find_assigned_slot(conn, swarm_id, dispatches, subagent_id, exclude_member=member)
                if own_slot is not None:
                    raise AuthorizationError(
                        f"Member {member!r} was dispatched to another subagent; check in to your assigned "
                        f'slot with swarm_read(action="checkin", swarm_id="{swarm_id}", '
                        f'member="{own_slot}").'
                    )
                raise AuthorizationError(
                    f"Member {member!r} was dispatched to another subagent; "
                    "report this refusal in your final answer."
                )
            if (
                current.subagent_id is not None
                and current.subagent_id != subagent_id
                and current.run_state in ("starting", "running")
            ):
                raise ConflictError(
                    f"Member {member!r} is already owned by live task {current.subagent_id!r}"
                )
            if current.run_state != "planned" and current.subagent_id != subagent_id:
                raise ConflictError(
                    f"Member {member!r} already ran under task {current.subagent_id!r}; only that task "
                    "can claim it again. The Lead resumes it with "
                    f'delegate_task(action="continue", subagent_id="{current.subagent_id}").'
                )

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
            if open_run is None:
                delegation_id = _inherited_delegation_id(conn, swarm_id, member, subagent_id, dispatch)
                requested_option = _inherited_requested_option(conn, swarm_id, member, subagent_id, dispatch)
                conn.execute(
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
                )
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
                    detail={
                        "subagent_id": subagent_id,
                        "child_session_id": request.child_session_id,
                    },
                ),
            )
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

    def count_unread_mentions(self, swarm_id: str, member: str) -> int:
        """Count unread Board posts targeting member (direct, prefix, or @all) beyond its Cursor."""

        def _q(conn: sqlite3.Connection) -> int:
            return _count_unread_mentions_conn(conn, swarm_id, member)

        return self._db.read(_q)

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
