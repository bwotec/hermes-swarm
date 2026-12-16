"""Lifecycle hooks: bind and close Member Runs from Hermes' subagent events.

Every hook is fail-open (it never raises) and touches the database only when the event belongs to
an active Swarm: with no ``swarm.db`` on disk it returns before opening anything, so unrelated
sessions never create the file.
"""

from __future__ import annotations

import json
import logging
import re
import threading
from collections import OrderedDict
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, TypeGuard

from ..core import (
    COORDINATOR_NAME,
    BusyTimeoutError,
    EndStatus,
    MemberDispatch,
    MemberRecord,
    RunBinding,
    SwarmBoard,
)
from ..core.board import (
    RunModelReport,
    SettledRoute,
    _normalize_effort_id,
    _normalize_model_id,
    _normalize_provider_id,
)
from ..core.member_models import normalize_route_name
from ..core.projection import (
    MemberOverview,
    StallInfo,
    SwarmSnapshot,
    derive_overview,
    detect_stall,
    read_snapshot,
)
from .config import (
    PLUGIN_ID,
    SwarmSettings,
    read_resolved_language,
    read_settings,
    remember_lead_model,
)
from .config import _scope_key as _scope_key  # noqa: PLC0414 - explicit re-export for mypy --strict
from .tools import DB_FILENAME, PendingDirectiveTracker, _clock, _now, _open_board
from .tools import _storage_scope as _storage_scope  # noqa: PLC0414 - explicit re-export for mypy --strict

logger = logging.getLogger(__name__)

Hook = Callable[..., Any]

# The marker swarm_admin puts at the head of every brief envelope: [swarm:<id> member:<name>].
MARKER_RE = re.compile(r"\[swarm:(sw_[0-9a-f]{1,64}) member:([a-z0-9][a-z0-9_-]{0,23})\]")

_MAX_SETTLED_ROUTES = 512
_MAX_SETTLED_SCOPES = 64
_SETTLED_ROUTES_LOCK = threading.Lock()
_SETTLED_ROUTES: OrderedDict[str, OrderedDict[tuple[str, str, str], SettledRoute]] = OrderedDict()

_MAX_PENDING_RUN_MODELS = 512
_OPTIONAL_WRITE_BUSY_TIMEOUT_MS = 50
_OPTIONAL_WRITE_MAX_RETRIES = 0
_OPTIONAL_WRITES_LOCK = threading.Lock()
_OPTIONAL_WRITES_STATS: dict[str, int] = {"skipped": 0}
_EFFORT_DISABLED = frozenset({"none", "false", "disabled"})


@dataclass(frozen=True, slots=True)
class _PendingRunModel:
    """Mapped child Run armed to record its first API request model once."""

    swarm_id: str
    run_id: int
    member: str
    subagent_id: str


class _PendingRunTracker:
    """Per-registration bounded tracker of child sessions awaiting their first API request."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._pending: OrderedDict[tuple[str, str], _PendingRunModel] = OrderedDict()

    def has_pending(self) -> bool:
        with self._lock:
            return bool(self._pending)

    def arm(self, scope: str, session_id: str, target: _PendingRunModel) -> None:
        sc = _scope_key(scope)
        if not sc:
            return
        key = (sc, session_id)
        with self._lock:
            self._pending[key] = target
            self._pending.move_to_end(key)
            while len(self._pending) > _MAX_PENDING_RUN_MODELS:
                self._pending.popitem(last=False)

    def take(self, scope: str, session_id: str) -> _PendingRunModel | None:
        sc = _scope_key(scope)
        if not sc:
            return None
        with self._lock:
            return self._pending.pop((sc, session_id), None)

    def disarm(self, scope: str, session_id: str) -> None:
        sc = _scope_key(scope)
        if not sc:
            return
        with self._lock:
            self._pending.pop((sc, session_id), None)


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def remember_settled_routes(
    scope: str,
    session_id: str,
    swarm_id: str,
    settled: Mapping[str, str | None],
    *,
    discard: Sequence[str] = (),
) -> None:
    """Remember middleware-settled routes per (scope, session, swarm, member) until start/post."""
    sc = _scope_key(scope)
    sid = _text(session_id)
    sw = _text(swarm_id)
    if not (sc and sid and sw):
        return
    with _SETTLED_ROUTES_LOCK:
        bucket = _SETTLED_ROUTES.get(sc)
        if bucket is not None:
            for member in discard:
                bucket.pop((sid, sw, member), None)
        if settled:
            if bucket is None:
                bucket = OrderedDict()
                _SETTLED_ROUTES[sc] = bucket
            _SETTLED_ROUTES.move_to_end(sc)
            for member, option in settled.items():
                key = (sid, sw, member)
                bucket[key] = SettledRoute(option=normalize_route_name(option))
                bucket.move_to_end(key)
                while len(bucket) > _MAX_SETTLED_ROUTES:
                    bucket.popitem(last=False)
            while len(_SETTLED_ROUTES) > _MAX_SETTLED_SCOPES:
                _SETTLED_ROUTES.popitem(last=False)
        elif bucket is not None and not bucket:
            _SETTLED_ROUTES.pop(sc, None)


def take_settled_route(scope: str, session_id: str, swarm_id: str, member: str) -> SettledRoute | None:
    """Consume and return the middleware-settled route for one Member spawn, or ``None``."""
    sc = _scope_key(scope)
    if not sc:
        return None
    key = (_text(session_id), _text(swarm_id), _text(member))
    with _SETTLED_ROUTES_LOCK:
        bucket = _SETTLED_ROUTES.get(sc)
        if bucket is None:
            return None
        route = bucket.pop(key, None)
        if not bucket:
            _SETTLED_ROUTES.pop(sc, None)
        return route


def clear_settled_routes(scope: str, session_id: str, markers: Sequence[tuple[str, str]]) -> None:
    """Drop any unconsumed settled routes after delegate_task finishes or fails."""
    sc = _scope_key(scope)
    sid = _text(session_id)
    if not (sc and sid and markers):
        return
    with _SETTLED_ROUTES_LOCK:
        bucket = _SETTLED_ROUTES.get(sc)
        if bucket is None:
            return
        for swarm_id, member in markers:
            bucket.pop((sid, swarm_id, member), None)
        if not bucket:
            _SETTLED_ROUTES.pop(sc, None)


def optional_writes_skipped() -> int:
    """Count of optional metadata writes skipped because SQLite stayed busy."""
    with _OPTIONAL_WRITES_LOCK:
        return _OPTIONAL_WRITES_STATS["skipped"]


def _record_optional_write_skipped() -> None:
    with _OPTIONAL_WRITES_LOCK:
        _OPTIONAL_WRITES_STATS["skipped"] += 1


def _optional_db_path(ctx: Any) -> Path | None:
    """Resolve the profile's database path without creating directories or files."""
    path = getattr(ctx, "swarm_board_db_path", None)
    if path is not None:
        return Path(path)
    try:
        from hermes_constants import get_hermes_home  # noqa: PLC0415 - Hermes runtime only, lazy

        return Path(get_hermes_home()) / "plugin-data" / PLUGIN_ID / DB_FILENAME
    except Exception:
        return None


def _existing_optional_board(ctx: Any) -> SwarmBoard | None:
    """Open an already-initialized Board with a short busy wait and zero retries, or None."""
    db_path = _optional_db_path(ctx)
    if db_path is None or not db_path.is_file():
        return None
    from ..core.db import SwarmDB  # noqa: PLC0415 - lazy construction on optional hook call

    db = SwarmDB(
        db_path,
        busy_timeout_ms=_OPTIONAL_WRITE_BUSY_TIMEOUT_MS,
        max_retries=_OPTIONAL_WRITE_MAX_RETRIES,
    )
    return SwarmBoard(db, clock=_clock(ctx)) if db.open_if_initialized() else None


def _run_optional_write(ctx: Any, fn: Callable[[SwarmBoard], Any]) -> None:
    """Run an optional metadata write directly with a short wait, counting busy skips."""
    try:
        board = _existing_optional_board(ctx)
        if board is None:
            return
        fn(board)
    except BusyTimeoutError:
        _record_optional_write_skipped()


def _existing_board(ctx: Any) -> SwarmBoard | None:
    """The Board, or None when no ``swarm.db`` exists yet (then nothing can be active).

    Hooks never enlist, so the Board's settings stay at their defaults: no config is read here,
    which keeps the per-turn no-Swarm path of ``pre_llm_call`` free of config I/O.
    """
    board = _open_board(ctx, SwarmSettings())
    return board if board.db.exists() else None


def _fail_open(name: str, body: Callable[..., Any]) -> Hook:
    def hook(**payload: Any) -> Any:
        try:
            return body(**payload)
        except Exception:
            logger.debug("swarm-board %s hook failed; ignored", name, exc_info=True)
            return None

    hook.__name__ = f"swarm_board_{name}"
    return hook


def _subagent_start(ctx: Any, payload: Mapping[str, Any], tracker: _PendingRunTracker) -> None:
    parent = _text(payload.get("parent_session_id"))
    task = _text(payload.get("child_subagent_id"))
    session = _text(payload.get("child_session_id"))
    if not (parent and task):
        return
    board = _existing_board(ctx)
    if board is None:
        return
    if board.get_active_swarm_for_lead(parent) is None:
        # The first parent seen decides. A subagent started by a Member (or by any task in a Swarm's
        # tree) is recorded as member_child now, so a later delegate_task(action="continue") by the
        # Lead, which re-fires subagent_start with the Lead as parent and the original goal, never
        # makes it a direct child. Outside every Swarm's tree this is reads only.
        # Known limit: this depends on the first start being recorded. If that write fails (e.g. the
        # database stays locked past the retry budget), a later continue by the Lead records the
        # task as a direct child.
        board.record_member_child(
            parent_session_id=parent,
            subagent_id=task,
            parent_subagent_id=_text(payload.get("parent_subagent_id")) or None,
            child_session_id=session or None,
        )
        return
    swarm_id = board.record_lead_child(
        parent_session_id=parent, subagent_id=task, child_session_id=session or None
    )
    if swarm_id is None or not session:
        return
    scope = _storage_scope(ctx)
    goal = payload.get("child_goal")
    found = MARKER_RE.search(goal) if isinstance(goal, str) else None
    if found is not None and found.group(1) == swarm_id:
        member = found.group(2)
        settled_route = take_settled_route(scope, parent, swarm_id, member)
    else:
        # A continue re-fires subagent_start with the original goal: a Member that entered by
        # Check-in has no marker, so it is resumed through the slot its task already owns.
        owned = board.find_member_by_runtime_id(subagent_id=task)
        if owned is None or owned[0].id != swarm_id or owned[1].run_state == "killed":
            return
        member = owned[1].name
        settled_route = None
    run = board.bind_member_run(
        swarm_id,
        member,
        RunBinding(subagent_id=task, child_session_id=session, parent_session_id=parent),
        supersede_open=True,
        settled_route=settled_route,
    )
    if session != parent:
        tracker.arm(
            scope,
            session,
            _PendingRunModel(swarm_id=swarm_id, run_id=run.id, member=member, subagent_id=task),
        )


# Hermes child result statuses (agent/subagents/child_run.py) onto member_runs.end_status.
END_STATUS_BY_CHILD_STATUS: dict[str, EndStatus] = {
    "completed": "completed",
    "failed": "failed",
    "error": "failed",
    "interrupted": "interrupted",
    "timeout": "stale",
}


def _subagent_stop(ctx: Any, payload: Mapping[str, Any], tracker: _PendingRunTracker) -> None:
    """Close the Run by child_session_id (subagent_stop carries no subagent or delegation id).

    No summary is stored: ``child_summary`` is dropped on purpose (``summary_redacted`` stays NULL).
    The Run is closed even when the Lead already closed the Swarm; the Swarm itself is untouched.
    """
    session = _text(payload.get("child_session_id"))
    if not session:
        return
    if tracker.has_pending():
        tracker.disarm(_storage_scope(ctx), session)
    board = _existing_board(ctx)
    if board is None or not board.has_open_run(session):
        return
    status = payload.get("child_status")
    end_status = END_STATUS_BY_CHILD_STATUS.get(status, "unknown") if isinstance(status, str) else "unknown"
    board.finish_member_run(session, end_status=end_status)


def _unwrap_request_body(request: Any) -> Mapping[str, Any] | None:
    """Unwrap Hermes' ``{"method": "POST", "body": ...}`` request envelope (or flat fallback)."""
    if not isinstance(request, Mapping) or request.get("_truncated") is True:
        return None
    if "body" in request:
        body = request.get("body")
        return body if isinstance(body, Mapping) else None
    return request


def _extract_request_provider(value: Any) -> str | None:
    provider = _normalize_provider_id(value)
    return None if provider is None or provider.lower() == "auto" else provider


def _normalize_effort(value: Any) -> str | None:
    text = _normalize_effort_id(value)
    if text is None:
        return None
    return "none" if text in _EFFORT_DISABLED else text


def _effort_from_reasoning_map(value: Any) -> str | None:
    if not isinstance(value, Mapping):
        return None
    if value.get("enabled") is False:
        return "none"
    return _normalize_effort(value.get("effort"))


def _effort_from_thinking_map(value: Any) -> str | None:
    if not isinstance(value, Mapping):
        return None
    kind = value.get("type")
    if isinstance(kind, str) and kind.strip().lower() in ("disabled", "between_tools"):
        return "none"
    return None


def _effort_from_gemini_thinking_config(value: Any) -> str | None:
    if not isinstance(value, Mapping):
        return None
    for key in ("thinking_level", "thinkingLevel"):
        effort = _normalize_effort(value.get(key))
        if effort is not None:
            return effort
    include_off = value.get("include_thoughts") is False or value.get("includeThoughts") is False
    budget = value.get("thinking_budget") if "thinking_budget" in value else value.get("thinkingBudget")
    budget_zero = isinstance(budget, (int, float)) and not isinstance(budget, bool) and budget == 0
    return "none" if include_off and budget_zero else None


def _nested_mapping(value: Any, *keys: str) -> Mapping[str, Any] | None:
    node: Any = value
    for key in keys:
        if not isinstance(node, Mapping):
            return None
        node = node.get(key)
    return node if isinstance(node, Mapping) else None


def _effort_from_extra_body(extra: Any) -> str | None:
    if not isinstance(extra, Mapping):
        return None
    effort = _effort_from_reasoning_map(extra.get("reasoning"))
    if effort is not None:
        return effort
    effort = _normalize_effort(extra.get("reasoning_effort"))
    if effort is not None:
        return effort
    for candidate in (
        _nested_mapping(extra, "extra_body", "google", "thinking_config"),
        _nested_mapping(extra, "google", "thinking_config"),
        extra.get("thinking_config"),
        extra.get("thinkingConfig"),
    ):
        effort = _effort_from_gemini_thinking_config(candidate)
        if effort is not None:
            return effort
    effort = _effort_from_thinking_map(extra.get("thinking"))
    if effort is not None:
        return effort
    return "none" if extra.get("think") is False else None


def _effort_from_output_config(value: Any) -> str | None:
    if not isinstance(value, Mapping):
        return None
    return _normalize_effort(value.get("effort"))


def _effort_from_bedrock_fields(fields: Any) -> str | None:
    if not isinstance(fields, Mapping):
        return None
    effort = _effort_from_output_config(fields.get("output_config"))
    if effort is not None:
        return effort
    effort = _effort_from_thinking_map(fields.get("thinking"))
    if effort is not None:
        return effort
    rc = fields.get("reasoningConfig")
    if isinstance(rc, Mapping):
        rc_type = rc.get("type")
        if isinstance(rc_type, str):
            lowered = rc_type.strip().lower()
            if lowered == "disabled":
                return "none"
            if lowered == "enabled":
                return _normalize_effort(rc.get("maxReasoningEffort"))
    return None


def _effort_for_chat_completions(body: Mapping[str, Any], provider: str | None) -> str | None:
    effort = (
        _normalize_effort(body.get("reasoning_effort"))
        or _effort_from_reasoning_map(body.get("reasoning"))
        or _effort_from_extra_body(body.get("extra_body"))
    )
    if effort is not None:
        return effort
    if provider is not None and provider.lower() == "openrouter":
        return _normalize_effort(body.get("verbosity"))
    return None


def _extract_request_effort(request: Any, *, api_mode: str, provider: str | None) -> str | None:
    """Extract wire reasoning effort from Hermes' ``pre_api_request.request`` payload."""
    body = _unwrap_request_body(request)
    if body is None:
        return None
    if api_mode == "anthropic_messages":
        return _effort_from_output_config(body.get("output_config")) or _effort_from_thinking_map(
            body.get("thinking")
        )
    if api_mode == "bedrock_converse":
        return _effort_from_bedrock_fields(body.get("additionalModelRequestFields"))
    if api_mode == "codex_responses":
        return _effort_from_reasoning_map(body.get("reasoning")) or _normalize_effort(
            body.get("reasoning_effort")
        )
    if api_mode == "chat_completions":
        return _effort_for_chat_completions(body, provider)
    return (
        _normalize_effort(body.get("reasoning_effort"))
        or _effort_from_reasoning_map(body.get("reasoning"))
        or _effort_from_output_config(body.get("output_config"))
        or _effort_from_extra_body(body.get("extra_body"))
        or _effort_from_bedrock_fields(body.get("additionalModelRequestFields"))
        or _effort_from_thinking_map(body.get("thinking"))
    )


def _pre_api_request(ctx: Any, payload: Mapping[str, Any], tracker: _PendingRunTracker) -> None:
    """Record the model, provider, and effort on a mapped child Run's first API request only."""
    if not tracker.has_pending():
        return
    session = _text(payload.get("session_id"))
    if not session:
        return
    pending = tracker.take(_storage_scope(ctx), session)
    if pending is None:
        return
    model = _normalize_model_id(payload.get("model"))
    if model is None:
        return
    provider = _extract_request_provider(payload.get("provider"))
    effort = _extract_request_effort(
        payload.get("request"),
        api_mode=_text(payload.get("api_mode")).lower(),
        provider=provider,
    )
    _run_optional_write(
        ctx,
        lambda board: board.record_run_request_model(
            pending.swarm_id,
            run_id=pending.run_id,
            model=model,
            provider=provider,
            reasoning_effort=effort,
        ),
    )


MAX_RESULT_CHARS = 1_000_000  # a delegate_task result larger than this is not parsed


def _result_object(result: Any) -> Mapping[str, Any] | None:
    if isinstance(result, Mapping):
        return result
    if not isinstance(result, str) or len(result) > MAX_RESULT_CHARS:
        return None
    try:
        decoded = json.loads(result)
    except ValueError:
        return None
    return decoded if isinstance(decoded, Mapping) else None


def _is_int(value: Any) -> TypeGuard[int]:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_accepted_result(result: Mapping[str, Any]) -> bool:
    return bool(
        _text(result.get("delegation_id"))
        or isinstance(result.get("subagent_ids"), list)
        or isinstance(result.get("results"), list)
    )


def _task_specs(args: Any) -> list[tuple[str, str | None]]:
    """Extract ordered ``(goal, option)`` pairs from spawn ``delegate_task`` args; ignore non-spawn."""
    if not isinstance(args, Mapping):
        return []
    raw_action = args.get("action")
    if raw_action is not None and (
        not isinstance(raw_action, str) or raw_action.strip().lower() not in ("", "spawn")
    ):
        return []
    raw_tasks = args.get("tasks")
    if isinstance(raw_tasks, str):
        try:
            decoded = json.loads(raw_tasks)
        except ValueError:
            decoded = None
        raw_tasks = decoded if isinstance(decoded, list) else None
    if isinstance(raw_tasks, list) and raw_tasks:
        return [
            (
                item["goal"] if isinstance(item, Mapping) and isinstance(item.get("goal"), str) else "",
                normalize_route_name(item.get("option")) if isinstance(item, Mapping) else None,
            )
            for item in raw_tasks
        ]
    goal = args.get("goal")
    return [(goal, None)] if isinstance(goal, str) and goal.strip() else []


def _task_goals(args: Any) -> list[str]:
    """Extract ordered task goals from spawn ``delegate_task`` args; ignore non-spawn actions."""
    return [goal for goal, _ in _task_specs(args)]


def _correlate_sync(
    n: int, results: list[Any], batch_id: str | None
) -> dict[int, tuple[str | None, str | None]] | None:
    if len(results) != n:
        return None
    mapped: dict[int, tuple[str | None, str | None]] = {}
    for entry in results:
        if not isinstance(entry, Mapping):
            return None
        idx = entry.get("task_index")
        if not _is_int(idx) or idx < 0 or idx >= n or idx in mapped:
            return None
        mapped[idx] = (_text(entry.get("subagent_id")) or None, batch_id)
    return mapped if len(mapped) == n else None


def _parse_refused_indexes(n: int, result: Mapping[str, Any]) -> set[int] | None:
    if "refused" not in result or result["refused"] is None:
        return set()
    raw_refused = result["refused"]
    if not isinstance(raw_refused, list):
        return None
    refused: set[int] = set()
    for entry in raw_refused:
        if not isinstance(entry, Mapping):
            return None
        idx = entry.get("task_index")
        if not _is_int(idx) or idx < 0 or idx >= n:
            return None
        refused.add(idx)
    return refused


def _parse_unit_map(
    n: int, result: Mapping[str, Any], non_refused: list[int], batch_id: str | None
) -> dict[int, str | None] | None:
    raw_units = result.get("units")
    if raw_units is None or raw_units == []:
        return {}
    if not isinstance(raw_units, list):
        return None
    unit_by_index: dict[int, str | None] = {}
    for unit in raw_units:
        if not isinstance(unit, Mapping) or not isinstance(unit.get("task_indexes"), list):
            return None
        unit_id = _text(unit.get("delegation_id")) or batch_id
        for idx in unit["task_indexes"]:
            if not _is_int(idx) or idx < 0 or idx >= n or idx in unit_by_index:
                return None
            unit_by_index[idx] = unit_id
    return unit_by_index if sorted(unit_by_index) == non_refused else None


def _correlate_background(
    n: int, result: Mapping[str, Any], batch_id: str | None
) -> dict[int, tuple[str | None, str | None]] | None:
    result_goals = result.get("goals")
    if isinstance(result_goals, list) and len(result_goals) != n:
        return None
    refused_set = _parse_refused_indexes(n, result)
    if refused_set is None:
        return None
    non_refused = [i for i in range(n) if i not in refused_set]
    unit_by_index = _parse_unit_map(n, result, non_refused, batch_id)
    if unit_by_index is None:
        return None
    built_indexes = sorted(unit_by_index) if unit_by_index else non_refused
    mapped: dict[int, tuple[str | None, str | None]] = {}
    if "subagent_ids" in result:
        subagent_ids = result["subagent_ids"]
        if not isinstance(subagent_ids, list) or len(subagent_ids) != len(built_indexes):
            return None
        for idx, raw_sa in zip(built_indexes, subagent_ids, strict=True):
            mapped[idx] = (_text(raw_sa) or None, unit_by_index.get(idx, batch_id))
        for idx in refused_set:
            mapped[idx] = (None, batch_id)
    else:
        for idx in range(n):
            mapped[idx] = (None, unit_by_index.get(idx, batch_id))
    return mapped


def _correlate_dispatches(
    swarm_id: str,
    goals: Sequence[str],
    result: Mapping[str, Any],
    options: Sequence[str | None] | None = None,
) -> list[MemberDispatch]:
    """Correlate spawn ``goals`` against an accepted ``delegate_task`` result for ``swarm_id``."""
    if not goals:
        return []
    batch_id = _text(result.get("delegation_id")) or None
    raw_results = result.get("results")
    mapped = (
        _correlate_sync(len(goals), raw_results, batch_id)
        if isinstance(raw_results, list)
        else _correlate_background(len(goals), result, batch_id)
    )
    if mapped is None:
        return []
    dispatches: list[MemberDispatch] = []
    for idx, goal in enumerate(goals):
        match = MARKER_RE.search(goal)
        if match is None or match.group(1) != swarm_id:
            continue
        sa_id, del_id = mapped[idx]
        option = (
            normalize_route_name(options[idx])
            if sa_id is not None and options is not None and idx < len(options)
            else None
        )
        dispatches.append(
            MemberDispatch(member=match.group(2), subagent_id=sa_id, delegation_id=del_id, option=option)
        )
    return dispatches


def _unit_delegations(units: list[Any], subagent_ids: list[Any]) -> dict[str, list[str]] | None:
    """Per-unit ids under ``independent_completions``; ``subagent_ids`` follows task order."""
    unit_indexes: list[tuple[str, list[int]]] = []
    for u in units:
        if not isinstance(u, Mapping):
            continue
        raw = u.get("task_indexes")
        indexes = [i for i in raw if _is_int(i)] if isinstance(raw, list) else []
        unit_indexes.append((_text(u.get("delegation_id")), indexes))
    ordered = sorted({i for _, indexes in unit_indexes for i in indexes})
    if len(ordered) != len(subagent_ids):
        return None
    position = {task_index: k for k, task_index in enumerate(ordered)}
    found: dict[str, list[str]] = {}
    for unit_id, indexes in unit_indexes:
        ids = [subagent_ids[position[i]] for i in indexes]
        found.setdefault(unit_id, []).extend(s.strip() for s in ids if isinstance(s, str) and s.strip())
    found.pop("", None)
    return {unit_id: ids for unit_id, ids in found.items() if ids}


def delegations_of(result: Mapping[str, Any]) -> dict[str, list[str]]:
    """``{delegation_id: [subagent_id, ...]}`` from any delegate_task result shape.

    Background dispatch: ``delegation_id`` + ``subagent_ids`` (+ ``units`` when
    ``independent_completions`` splits the batch). Synchronous fallback: ``delegation_id`` +
    ``results[].subagent_id``. ``continue`` answers like a single-unit background dispatch.
    """
    batch_id = _text(result.get("delegation_id"))
    subagent_ids = result.get("subagent_ids")
    units = result.get("units")
    if isinstance(subagent_ids, list) and isinstance(units, list) and units:
        per_unit = _unit_delegations(units, subagent_ids)
        if per_unit is not None:
            return per_unit
    if not batch_id:
        return {}
    ids: list[str] = []
    if isinstance(subagent_ids, list):
        ids += [s.strip() for s in subagent_ids if isinstance(s, str) and s.strip()]
    results = result.get("results")
    if isinstance(results, list):
        ids += [_text(r.get("subagent_id")) for r in results if isinstance(r, Mapping)]
    ids = [s for s in dict.fromkeys(ids) if s]
    return {batch_id: ids} if ids else {}


def _opt_str(value: Any) -> str | None:
    return value if isinstance(value, str) and value.strip() else None


def _extract_run_models(result: Mapping[str, Any]) -> list[RunModelReport]:
    """Extract reported child model metadata from delegate_task results[] or action=list subagents[]."""
    reports: list[RunModelReport] = []
    raw_results = result.get("results")
    if isinstance(raw_results, list):
        for entry in raw_results:
            if not isinstance(entry, Mapping):
                continue
            sa_id = _text(entry.get("subagent_id"))
            if not sa_id:
                continue
            route = entry.get("route")
            route_map: Mapping[str, Any] = route if isinstance(route, Mapping) else {}
            if route_map.get("refused") is True:
                continue
            model = _opt_str(entry.get("model")) or _opt_str(route_map.get("model"))
            if model is None:
                continue
            provider = _opt_str(route_map.get("provider")) or _opt_str(entry.get("provider"))
            effort = _opt_str(route_map.get("reasoning_effort")) or _opt_str(entry.get("reasoning_effort"))
            reports.append(
                RunModelReport(
                    subagent_id=sa_id,
                    model=model,
                    provider=provider,
                    reasoning_effort=effort,
                )
            )
        return reports
    if result.get("action") == "list" and isinstance(raw_subagents := result.get("subagents"), list):
        for entry in raw_subagents:
            if not isinstance(entry, Mapping):
                continue
            sa_id = _text(entry.get("subagent_id"))
            model = _opt_str(entry.get("model"))
            if not (sa_id and model):
                continue
            reports.append(
                RunModelReport(
                    subagent_id=sa_id,
                    model=model,
                    provider=_opt_str(entry.get("provider")),
                    reasoning_effort=_opt_str(entry.get("reasoning_effort")),
                )
            )
    return reports


def _record_list_model_reports(ctx: Any, session: str, reports: Sequence[RunModelReport]) -> None:
    valid_reports = [report for report in reports if _normalize_model_id(report.model) is not None]
    if not valid_reports:
        return

    def _write(board: SwarmBoard) -> None:
        swarm = board.get_active_swarm_for_lead(session)
        if swarm is not None:
            board.record_run_models(swarm.id, valid_reports)

    _run_optional_write(ctx, _write)


def _post_tool_call(ctx: Any, payload: Mapping[str, Any]) -> None:
    if payload.get("tool_name") != "delegate_task":
        return
    session = _text(payload.get("session_id"))
    specs = _task_specs(payload.get("args"))
    goals = [goal for goal, _ in specs]
    options = [option for _, option in specs]
    matched_markers = [
        (match.group(1), match.group(2)) for goal in goals if (match := MARKER_RE.search(goal)) is not None
    ]
    if session and matched_markers:
        clear_settled_routes(_storage_scope(ctx), session, matched_markers)
    result = _result_object(payload.get("result")) if session else None
    if result is None:
        return
    accepted = _is_accepted_result(result)
    model_reports = _extract_run_models(result)
    if not accepted:
        if model_reports:
            _record_list_model_reports(ctx, session, model_reports)
        return
    has_marker = bool(matched_markers)
    found = delegations_of(result)
    if not found and not has_marker and not model_reports:
        return
    board = _existing_board(ctx)
    swarm = board.get_active_swarm_for_lead(session) if board is not None else None
    if board is None or swarm is None:
        return
    if has_marker:
        dispatches = _correlate_dispatches(swarm.id, goals, result, options=options)
        if dispatches:
            board.record_member_dispatches(swarm.id, dispatches)
    for delegation_id, subagent_ids in found.items():
        board.attach_delegation_id(swarm.id, delegation_id=delegation_id, subagent_ids=subagent_ids)
    if model_reports:
        board.record_run_models(swarm.id, model_reports)


LEAD_SUMMARY_MAX_CHARS = 800
_NOT_DISPATCHED_ACTION = "Send the task again with its marker, or retire the Member"


def _needs_continue(snapshot: SwarmSnapshot) -> list[MemberRecord]:
    """Stopped Members that ended with, or still have, unread mentions."""
    pending: list[MemberRecord] = []
    for member in snapshot.members:
        if member.name == COORDINATOR_NAME or member.run_state != "stopped":
            continue
        facts = snapshot.facts[member.name]
        run = facts.latest_finished_run
        if facts.unread_mentions > 0 or (run is not None and run.ended_with_unread):
            pending.append(member)
    return pending


def _continue_hint(member: MemberRecord, handoff_seq: int | None = None) -> str:
    label = f"@{member.name} #{handoff_seq}" if handoff_seq is not None else f"@{member.name}"
    if not member.subagent_id:
        return label
    return f'{label}: delegate_task(action="continue", subagent_id="{member.subagent_id}")'


def _stall_step(
    snapshot: SwarmSnapshot,
    overview: Sequence[MemberOverview],
    stall: StallInfo,
    cause_member: str | None,
) -> str:
    reason = stall.reason or "unknown"
    fallback = "cause not proven; read the Board and each Member's delegate_task result"
    unconfirmed = next(
        (row.name for row in overview if row.name != COORDINATOR_NAME and row.reason == "run_unconfirmed"),
        None,
    )
    open_run_members = {run.member for run in snapshot.runs if run.ended_at is None}
    if stall.next_actor in (None, COORDINATOR_NAME):
        question_step = "answer it on the Board"
    elif stall.next_actor in open_run_members:
        question_step = f"@{stall.next_actor} has to answer"
    else:
        question_step = f"dispatch or resume @{stall.next_actor} first so it can answer"
    resume_step = (
        f"resume @{cause_member} with the continue call below"
        if cause_member is not None
        else "resume the Member listed below"
    )
    member_state = {m.name: m.run_state for m in snapshot.members}
    retired_open_run = any(
        run.ended_at is None and member_state.get(run.member) == "killed" for run in snapshot.runs
    )
    steps: dict[str, str] = {
        "unanswered_question": question_step,
        "ended_with_unread": resume_step,
        "stopped_with_handoff": resume_step,
        "run_unconfirmed": (
            f"@{unconfirmed}'s Run is open but silent (unconfirmed); read its delegate_task result"
            if unconfirmed is not None
            else fallback
        ),
        "no_activity": (
            "check that the retired Member's task has stopped before dispatching a writer"
            if retired_open_run
            else "dispatch the queued Wave"
        ),
        "not_dispatched": _NOT_DISPATCHED_ACTION,
        "unknown": fallback,
    }
    return steps.get(reason, fallback)


def lead_summary(snapshot: SwarmSnapshot, *, now: int, stall_minutes: int) -> str | None:
    """What needs the Lead now, in at most LEAD_SUMMARY_MAX_CHARS, or None when nothing does."""
    unread = snapshot.facts[COORDINATOR_NAME].unread_mentions if COORDINATOR_NAME in snapshot.facts else 0
    overview = derive_overview(snapshot, now=now, stall_minutes=stall_minutes)
    stall = detect_stall(snapshot, now=now, stall_minutes=stall_minutes, overview=overview)
    not_dispatched = [
        row.name for row in overview if row.name != COORDINATOR_NAME and row.rule == "not_dispatched"
    ]
    resume = _needs_continue(snapshot)
    if not (unread or not_dispatched or stall.stalled or resume):
        return None
    lines = [f"[swarm-board] Swarm {snapshot.swarm.id} needs you:"]
    if unread:
        lines.append(f"- {unread} unread @coordinator mention(s); read them with swarm_read.")
    if not_dispatched:
        shown_names = ", ".join(f"@{name}" for name in not_dispatched[:5])
        overflow = f" (+{len(not_dispatched) - 5} more)" if len(not_dispatched) > 5 else ""
        lines.append(
            f"- Not dispatched (no subagent came back): {shown_names}{overflow}. {_NOT_DISPATCHED_ACTION}."
        )
    cause_member: str | None = None
    if stall.stalled:
        running = (
            "no Member confirmed running"
            if any(row.rule == "run_unconfirmed" for row in overview)
            else "no Member running"
        )
        lines.append(
            f"- Stall: unfinished work, {running}, no Board post or Run end for "
            f"{stall.idle_seconds // 60} min."
        )
        reason = stall.reason or "unknown"
        evidence = f" #{stall.evidence_seq}" if stall.evidence_seq is not None else ""
        if reason in ("ended_with_unread", "stopped_with_handoff"):
            cause_member = next(
                (
                    row.name
                    for row in overview
                    if row.name != COORDINATOR_NAME
                    and row.reason == reason
                    and row.evidence_seq == stall.evidence_seq
                ),
                None,
            )
        step = _stall_step(snapshot, overview, stall, cause_member)
        lines.append(f"- Why: {reason}{evidence}; next: {step}.")
    if resume:
        if cause_member is not None:
            resume = sorted(resume, key=lambda member: member.name != cause_member)
        head = "- Stopped with unread mentions; resume with "
        budget = LEAD_SUMMARY_MAX_CHARS - len("\n".join(lines)) - 1 - len(head)
        shown: list[str] = []
        for k, member in enumerate(resume):
            hint = _continue_hint(member, snapshot.facts[member.name].first_unread_mention_seq)
            rest = len(resume) - k - 1
            tail = f"; (+{rest} more)" if rest else ""
            if len("; ".join([*shown, hint])) + len(tail) > budget:
                break
            shown.append(hint)
        hidden = len(resume) - len(shown)
        lines.append(head + "; ".join(shown) + (f"; (+{hidden} more)" if hidden else ""))
    return "\n".join(lines)[:LEAD_SUMMARY_MAX_CHARS]


def _pre_llm_call(
    ctx: Any,
    payload: Mapping[str, Any],
    directives: PendingDirectiveTracker,
) -> dict[str, str] | None:
    """Lead-only, read-only: never moves the Lead's Cursor."""
    if payload.get("platform") == "subagent" or _text(payload.get("parent_session_id")):
        return None
    session = _text(payload.get("session_id"))
    scope = _storage_scope(ctx)
    if session:
        directives.begin_turn(scope, session, _text(payload.get("turn_id")) or None)
    remember_lead_model(scope, session, _text(payload.get("model")) or None)
    board = _existing_board(ctx) if session else None
    swarm = board.get_active_swarm_for_lead(session) if board is not None else None
    if board is None or swarm is None:
        return None
    snapshot = read_snapshot(board.db, swarm.id)
    if snapshot is None:
        return None
    text = lead_summary(snapshot, now=_now(ctx), stall_minutes=read_settings(ctx).stall_minutes)
    return {"context": text} if text else None


def _append_directives(response_text: str, directives: Sequence[str]) -> str | None:
    present = {line.strip() for line in response_text.splitlines()}
    missing = [line for line in directives if line not in present]
    if not missing:
        return None
    if response_text.endswith("\n\n"):
        sep = ""
    elif response_text.endswith("\n"):
        sep = "\n"
    else:
        sep = "\n\n"
    return f"{response_text}{sep}" + "\n".join(missing)


def _transform_llm_output(
    ctx: Any,
    payload: Mapping[str, Any],
    directives: PendingDirectiveTracker,
) -> str | None:
    if payload.get("platform") == "subagent":
        return None
    response_text = payload.get("response_text")
    if not isinstance(response_text, str) or not response_text:
        return None
    session = _text(payload.get("session_id"))
    if not session:
        return None
    pending = directives.consume(
        _storage_scope(ctx),
        session,
        turn_id=_text(payload.get("turn_id")) or None,
    )
    if not pending:
        return None
    return _append_directives(response_text, pending)


PROMPT_SECTION_ID = "swarm-board.protocol"
_LEAD_PROMPT_LINES: dict[str, str] = {
    "en": "Swarm Board: name Members in English; keep Swarm content and replies in the chat language.",
    "pt-BR": "Swarm Board: name Members in Portuguese; keep Swarm content and replies in the chat language.",
}
# Frozen into the subagent's system prompt once per session: only the Swarm id varies, so the
# text is byte-stable for a given Swarm (no timestamps, counters or roster).
PROTOCOL_TEMPLATE = """\
## Swarm Board
Your parent conversation runs Swarm {swarm_id}. If your brief names you with a \
[swarm:{swarm_id} member:<name>] marker, you are that Member: coordinate through the swarm_post \
and swarm_read tools.
- The tools may be deferred: load them with tool_describe(names=["swarm_post", "swarm_read"]) and \
call them through tool_call.
- Your identity comes from the runtime, never from arguments. If a tool answers not_bound, claim \
your slot once with swarm_read(action="checkin", swarm_id="{swarm_id}", member="<name from your \
marker>"). Only subagents the Lead started directly can check in.
- Post [checkpoint] when you reach a milestone and [done] when your slice is finished; cite \
earlier posts as #seq and address Members as @name.
- Do not poll: read the Board when you start and before you finish, never in a wait loop. When \
your work is done, post [done] and end your turn."""


def _protocol_section(ctx: Any, info: Mapping[str, Any]) -> str:
    if info.get("platform") != "subagent":
        return ""
    conversation = _text(info.get("conversation_id"))
    board = _existing_board(ctx) if conversation else None
    swarm = board.get_active_swarm_for_conversation(conversation) if board is not None else None
    return PROTOCOL_TEMPLATE.format(swarm_id=swarm.id) if swarm is not None else ""


def _lead_section(ctx: Any) -> str:
    return _LEAD_PROMPT_LINES.get(read_resolved_language(ctx), _LEAD_PROMPT_LINES["en"])


def prompt_section(ctx: Any) -> Callable[[Mapping[str, Any]], str]:
    """System prompt section: a static Member-naming line for Leads, or the protocol for Swarm subagents."""

    def render(info: Mapping[str, Any]) -> str:
        is_subagent = False
        try:
            is_subagent = isinstance(info, Mapping) and info.get("platform") == "subagent"
            if is_subagent:
                return _protocol_section(ctx, info)
            return _lead_section(ctx)
        except Exception:
            logger.debug("swarm-board prompt section failed", exc_info=True)
            return "" if is_subagent else _LEAD_PROMPT_LINES["en"]

    return render


def hook_callbacks(
    ctx: Any,
    *,
    pending_directives: PendingDirectiveTracker | None = None,
) -> tuple[tuple[str, Hook], ...]:
    """The hook callbacks to register; building them touches no disk, database or thread."""
    tracker = _PendingRunTracker()
    directives = pending_directives if pending_directives is not None else PendingDirectiveTracker()
    return (
        ("subagent_start", _fail_open("subagent_start", lambda **p: _subagent_start(ctx, p, tracker))),
        ("subagent_stop", _fail_open("subagent_stop", lambda **p: _subagent_stop(ctx, p, tracker))),
        ("post_tool_call", _fail_open("post_tool_call", lambda **p: _post_tool_call(ctx, p))),
        ("pre_llm_call", _fail_open("pre_llm_call", lambda **p: _pre_llm_call(ctx, p, directives))),
        ("pre_api_request", _fail_open("pre_api_request", lambda **p: _pre_api_request(ctx, p, tracker))),
        (
            "transform_llm_output",
            _fail_open("transform_llm_output", lambda **p: _transform_llm_output(ctx, p, directives)),
        ),
    )
