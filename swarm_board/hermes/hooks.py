"""Lifecycle hooks: bind and close Member Runs from Hermes' subagent events.

Every hook is fail-open (it never raises) and touches the database only when the event belongs to
an active Swarm: with no ``swarm.db`` on disk it returns before opening anything, so unrelated
sessions never create the file.
"""

from __future__ import annotations

import json
import logging
import os
import re
import secrets
import sys
import threading
from collections import OrderedDict
from collections.abc import Callable, Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Literal, TypeGuard

from ..core import (
    COORDINATOR_NAME,
    BusyTimeoutError,
    EndStatus,
    MemberDispatch,
    MemberRecord,
    RunBinding,
    SwarmBoard,
    SwarmRecord,
)
from ..core.actions import action_kind
from ..core.board import (
    RUN_REQUEST_MODEL_ACTION,
    RUN_TURN_MODEL_ACTION,
    RunModelInfo,
    RunModelReport,
    SettledRoute,
    _normalize_effort_id,
    _normalize_model_id,
    _normalize_provider_id,
    began_with,
)
from ..core.decisions import MAX_NAMED_DECISIONS, name_decisions
from ..core.failures import RunFailure, SeenFailure, classify_failure, seen_failure
from ..core.jobs import is_review_route, job_slug, member_job, next_member_name
from ..core.lead_wake import without_post, woken_post
from ..core.member_groups import lane_leads
from ..core.member_models import normalize_route_name
from ..core.plan_identity import thread_identity
from ..core.plan_threads import ownerless_tasks, plan_has_threads, thread_labels
from ..core.projection import (
    MemberOverview,
    StallInfo,
    SwarmSnapshot,
    derive_overview,
    detect_stall,
    hold_calls,
    interrupted_for_lead,
    leave_to_managers,
    load_blocked_posts,
    read_snapshot,
)
from ..core.run_worktree import RunWorktree, reported_worktree
from ..live_actions import wake_soon
from ..pane_news import tell_panes
from .config import (
    PLUGIN_ID,
    SwarmSettings,
    read_auto_resume,
    read_resolved_language,
    read_settings,
    read_show_last_action,
    remember_lead_model,
)
from .config import _scope_key as _scope_key  # noqa: PLC0414 - explicit re-export for mypy --strict
from .failure_notice import failure_texts
from .group_lines import group_texts, progress_text
from .open_request_notice import (
    LeadTurns,
    blocked_texts,
    candidate_text,
    later_requests,
    later_texts,
    stall_candidate,
    turn_line,
)
from .tools import (
    BRIEF_TO_WRITE,
    DB_FILENAME,
    PendingDirectiveTracker,
    _clock,
    _now,
    _open_board,
    resolve_caller,
)
from .tools import _storage_scope as _storage_scope  # noqa: PLC0414 - explicit re-export for mypy --strict
from .unchecked_notice import Unchecked, find_unchecked, unchecked_texts
from .unfinished_notice import LIST_CALL, UNCONFIRMED_STEP

logger = logging.getLogger(__name__)

Hook = Callable[..., Any]

# The marker swarm_admin puts at the head of every brief envelope: [swarm:<id> member:<name>].
MARKER_RE = re.compile(r"\[swarm:(sw_[0-9a-f]{1,64}) member:([a-z0-9][a-z0-9_-]{0,23})\]")

_MAX_SETTLED_ROUTES = 512
_MAX_SETTLED_SCOPES = 64
_SETTLED_ROUTES_LOCK = threading.Lock()
_SETTLED_ROUTES: OrderedDict[str, OrderedDict[tuple[str, str, str], SettledRoute]] = OrderedDict()

_MAX_ACTIVITY_ENTRIES = 512
_OPTIONAL_WRITE_BUSY_TIMEOUT_MS = 50
_OPTIONAL_WRITE_MAX_RETRIES = 0
_OPTIONAL_WRITES_LOCK = threading.Lock()
_OPTIONAL_WRITES_STATS: dict[str, int] = {"skipped": 0}
_EFFORT_DISABLED = frozenset({"none", "false", "disabled"})


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def remember_settled_routes(  # noqa: PLR0913 - the binding, and what was settled for it
    scope: str,
    session_id: str,
    swarm_id: str,
    settled: Mapping[str, str | None],
    *,
    discard: Sequence[str] = (),
    models: Mapping[str, str | None] | None = None,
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
                bucket[key] = SettledRoute(normalize_route_name(option), (models or {}).get(member))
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


def _optional_board(ctx: Any, wait_ms: int = _OPTIONAL_WRITE_BUSY_TIMEOUT_MS) -> SwarmBoard | None:
    """Configure a short busy wait and zero retries without opening the database."""
    db_path = _optional_db_path(ctx)
    if db_path is None or not db_path.is_file():
        return None
    from ..core.db import SwarmDB  # noqa: PLC0415 - lazy construction on optional hook call

    db = SwarmDB(
        db_path,
        busy_timeout_ms=wait_ms,
        max_retries=_OPTIONAL_WRITE_MAX_RETRIES,
        on_commit=tell_panes,
    )
    return SwarmBoard(db, clock=_clock(ctx))


def _existing_optional_board(ctx: Any, wait_ms: int = _OPTIONAL_WRITE_BUSY_TIMEOUT_MS) -> SwarmBoard | None:
    board = _optional_board(ctx, wait_ms)
    return board if board is not None and board.db.open_if_initialized() else None


def member_activity(ctx: Any, session: str, task: str) -> _Activity | None:
    """The entry of this runtime task. Only a Member has one, so any other conversation ends here."""
    scope = _storage_scope(ctx)
    entry = _ACTIVITY.get((scope, session))
    if entry is None and task.startswith("sa-"):  # a compaction gave it a new session
        entry = next((e for (at, _), e in list(_ACTIVITY.items()) if at == scope and e.task == task), None)
    return entry if entry is not None and entry.task == task else None


def _run_optional_write(
    ctx: Any, fn: Callable[[SwarmBoard], Any], wait_ms: int = _OPTIONAL_WRITE_BUSY_TIMEOUT_MS
) -> bool:
    """Run an optional metadata write with a short wait. False when the store was busy, which is counted."""
    try:
        board = _existing_optional_board(ctx, wait_ms)
        if board is not None:
            fn(board)
    except BusyTimeoutError:
        _record_optional_write_skipped()
        return False
    return True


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


def _process_name() -> str | None:
    """A random name for this Hermes process: Hermes fires the stop of a Run in the process of its start.

    It is kept on the interpreter, because a reload of the plugin replaces its modules while Runs go on. The
    plugin host has none: Hermes can start that process again while its own Runs go on.
    """
    if os.environ.get("HERMES_PLUGIN_HOST_PROCESS") == "1":
        return None
    name: str = vars(sys).setdefault("_swarm_board_process", secrets.token_hex(8))
    return name


def _host_starts(ctx: Any, session: str) -> dict[int, bool]:
    """The last starts of a session that this Hermes process saw, and whether a Run came of each.

    Kept on the interpreter, like the name of the process.
    """
    kept: dict[tuple[str, str], dict[int, bool]] = vars(sys).setdefault("_swarm_board_starts", {})
    key = (_storage_scope(ctx), session)
    starts = kept[key] = kept.pop(key, {})
    if len(kept) > _MAX_ACTIVITY_ENTRIES:
        del kept[next(iter(kept))]
    if len(starts) > 8:
        del starts[next(iter(starts))]
    return starts


def start_without_run(ctx: Any, session: str) -> int | None:
    """When the host started the execution that is at work in this session, if no Run came of it yet."""
    with _ACTIVITY_LOCK:
        at, has_run = next(reversed(_host_starts(ctx, session).items()), (None, True))
    return None if has_run else at


def _is_leaf(payload: Mapping[str, Any]) -> bool:
    """Whether Hermes built this subagent without the tool that starts others."""
    return payload.get("child_role") == "leaf"


def _start_by_its_manager(ctx: Any, board: SwarmBoard, payload: Mapping[str, Any]) -> bool:
    """Bind a Member that the Member which leads it started. False when the parent is anybody else.

    The marker only names the slot. Who leads it is a fact of the store, and who started it one of the host.
    """
    task = _text(payload.get("child_subagent_id"))
    session = _text(payload.get("child_session_id"))
    manager_task = _text(payload.get("parent_subagent_id"))
    goal = payload.get("child_goal")
    found = MARKER_RE.search(goal) if isinstance(goal, str) else None
    if found is None or not (session and manager_task):
        return False
    swarm_id, member = found.group(1), found.group(2)
    if not board.record_managed_child(swarm_id, member, task, session, manager_task):
        return False
    binding = RunBinding(
        task, session, process=_process_name(), manager_task=manager_task, is_leaf=_is_leaf(payload)
    )
    scope = _storage_scope(ctx)
    route = take_settled_route(scope, _text(payload.get("parent_session_id")), swarm_id, member)
    run = board.bind_member_run(swarm_id, member, binding, supersede_open=True, settled_route=route)
    register_activity(scope, session, task, swarm_id, (run.id, _clock(ctx)()), first="turn")
    return True


def _start_below_the_lead(ctx: Any, board: SwarmBoard, payload: Mapping[str, Any]) -> bool:
    """Bind a Member that its manager started, or note the child of a Swarm's task. True when a Run came."""
    if _start_by_its_manager(ctx, board, payload):
        return True
    # The first parent seen decides. A subagent started by a Member that does not lead it (or by any
    # task in a Swarm's tree) is recorded as member_child now, so a later delegate_task(action="continue")
    # by the Lead, which re-fires subagent_start with the Lead as parent and the original goal, never
    # makes it a direct child. Outside every Swarm's tree this is reads only.
    # Known limit: this depends on the first start being recorded. If that write fails (e.g. the
    # database stays locked past the retry budget), a later continue by the Lead records the
    # task as a direct child.
    board.record_member_child(
        parent_session_id=_text(payload.get("parent_session_id")),
        subagent_id=_text(payload.get("child_subagent_id")),
        parent_subagent_id=_text(payload.get("parent_subagent_id")) or None,
        child_session_id=_text(payload.get("child_session_id")) or None,
    )
    return False


def _subagent_start(ctx: Any, payload: Mapping[str, Any]) -> None:
    parent = _text(payload.get("parent_session_id"))
    task = _text(payload.get("child_subagent_id"))
    session = _text(payload.get("child_session_id"))
    if not (parent and task):
        return
    board = _existing_board(ctx)
    if board is None:
        return
    with _ACTIVITY_LOCK:
        # What follows is no turn of the earlier Run of this session, also when the Board refuses this start.
        _ACTIVITY.pop((_storage_scope(ctx), session), None)
        starts = _host_starts(ctx, session)
        starts[began := _now(ctx)] = False
    if board.get_active_swarm_for_lead(parent) is None:
        starts[began] = _start_below_the_lead(ctx, board, payload)
        return
    goal = payload.get("child_goal")
    found = MARKER_RE.search(goal) if isinstance(goal, str) else None
    if found is None and isinstance(goal, str) and "[swarm:outside]" in goal:
        return
    swarm_id = board.record_lead_child(
        parent_session_id=parent,
        subagent_id=task,
        child_session_id=session or None,
        marker=(found.group(1), found.group(2)) if found else None,
    )
    if swarm_id is None or not session:
        return
    scope = _storage_scope(ctx)
    if found is not None and found.group(1) == swarm_id:
        member = found.group(2)
        settled_route = take_settled_route(scope, parent, swarm_id, member)
    else:
        # A continue re-fires subagent_start with the original goal: a Member that entered by
        # Check-in may have no marker, so it is resumed through the slot its task already owns.
        owned = board.find_member_by_runtime_id(subagent_id=task)
        if owned is None or owned[0].id != swarm_id or owned[1].run_state == "killed":
            return
        member = owned[1].name
        settled_route = None
    run = board.bind_member_run(
        swarm_id,
        member,
        RunBinding(
            task, session, parent_session_id=parent, process=_process_name(), is_leaf=_is_leaf(payload)
        ),
        supersede_open=True,
        settled_route=settled_route,
    )
    starts[began] = True
    if session != parent:
        register_activity(scope, session, task, swarm_id, (run.id, _clock(ctx)()), first="turn")


# Hermes child result statuses (agent/subagents/child_run.py) onto member_runs.end_status.
END_STATUS_BY_CHILD_STATUS: dict[str, EndStatus] = {
    "completed": "completed",
    "failed": "failed",
    "error": "failed",
    "interrupted": "interrupted",
    "timeout": "stale",
}


def _why_failed(ctx: Any, entry: _Activity | None) -> RunFailure | None:
    """What the host said of the failure of this Run, to store with its end."""
    failure = classify_failure(entry.failure) if entry is not None and entry.failure is not None else None
    if failure is not None and failure.host_retry and not read_auto_resume(ctx):
        failure = replace(failure, host_retry=False)
    return failure


def _subagent_stop(ctx: Any, payload: Mapping[str, Any]) -> None:
    """Close the Run, or confirm its own end, by child_session_id (no subagent or delegation id comes).

    No summary is stored: ``child_summary`` is dropped on purpose (``summary_redacted`` stays NULL).
    The Run is closed even when the Lead already closed the Swarm; the Swarm itself is untouched.
    """
    session = _text(payload.get("child_session_id"))
    if not session:
        return
    board = _existing_board(ctx)
    if board is None or not board.has_pending_stop(session):
        return
    status = payload.get("child_status")
    end_status = END_STATUS_BY_CHILD_STATUS.get(status, "unknown") if isinstance(status, str) else "unknown"
    duration = payload.get("duration_ms")
    duration_ms = duration if type(duration) is int else 0
    scope = _storage_scope(ctx)
    now = _now(ctx)
    with _ACTIVITY_LOCK:
        entry = _ACTIVITY.get((scope, session))
        starts = _host_starts(ctx, session)
        refused = next(
            (at for at, ran in starts.items() if not ran and began_with(at, now, duration_ms)), None
        )
        if refused is not None:
            del starts[refused]
    closed = board.finish_member_run(
        session,
        end_status=end_status,
        duration_ms=duration_ms,
        failure=_why_failed(ctx, entry) if end_status == "failed" else None,
        process=_process_name(),
        has_no_run=refused is not None,
    )
    if closed is None:
        return
    with _ACTIVITY_LOCK:
        # The Member can already be at work in a later Run, which keeps its entry.
        if (
            entry is not None
            and entry.run_id in (None, closed.id)
            and _ACTIVITY.get((scope, session)) is entry
        ):
            del _ACTIVITY[scope, session]


def _open_run(ctx: Any, payload: Mapping[str, Any]) -> _Activity | None:
    """What is known about the open Run of this session. Any other session ends at this lookup."""
    # One lookup without the lock: another thread can hold that during a read of the store.
    entry = _ACTIVITY.get((_storage_scope(ctx), _text(payload.get("session_id"))))
    return entry if entry is not None and entry.task == _text(payload.get("task_id")) else None


def _note_run_failure(ctx: Any, payload: Mapping[str, Any], reason: Any, resets_at: Any = None) -> None:
    """Replace what is known about why the open Run of this session fails."""
    entry = _open_run(ctx, payload)
    if entry is not None:
        entry.failure = seen_failure(reason, resets_at)


def _names_its_model(payload: Mapping[str, Any]) -> bool:
    """Whether ``response_model`` comes from the provider.

    On its other API modes, and for a local program behind ``acp://`` or ``process://``, the host fills it
    with the name that it asked for.
    """
    scheme, has_scheme, _ = _text(payload.get("base_url")).lower().partition("://")
    return payload.get("api_mode") in ("chat_completions", "anthropic_messages") and (
        not has_scheme or scheme in ("http", "https")
    )


def _answer_names(payload: Mapping[str, Any]) -> dict[str, str]:
    """The model names that came with an answer, by who gave them. A blank or malformed one is left out."""
    named = {"reported_by_host": _normalize_model_id(payload.get("model"))}
    if _names_its_model(payload):
        named["named_by_provider"] = _normalize_model_id(payload.get("response_model"))
    return {source: name for source, name in named.items() if name is not None}


def _asked_by_an_earlier_run(entry: _Activity, payload: Mapping[str, Any]) -> bool:
    """Whether the request of this answer began before the open Run of the same session."""
    began = payload.get("started_at")
    return entry.since is not None and isinstance(began, (int, float)) and began < entry.since


def _note_answer_names(ctx: Any, entry: _Activity, payload: Mapping[str, Any]) -> None:
    """Keep a first or a changed model name. This runs on every request, so it compares in memory."""
    run_id = entry.run_id
    names = _answer_names(payload)
    if run_id is None or names.items() <= entry.names.items():
        return

    def _write(board: SwarmBoard) -> None:
        session = _text(payload.get("session_id"))
        board.record_answer_names(entry.swarm_id, entry.task, session, names, run_id=run_id)
        entry.names |= names

    _run_optional_write(ctx, _write)


def _api_request_error(ctx: Any, payload: Mapping[str, Any]) -> None:
    """Keep the reason of the last failed attempt of a Member, never its message or address."""
    if payload.get("reason"):
        _note_run_failure(ctx, payload, payload["reason"])


def _post_api_request(ctx: Any, payload: Mapping[str, Any]) -> None:
    """An answered attempt means that the Run recovered, and says which model the host has active."""
    entry = _open_run(ctx, payload)
    if entry is None or _asked_by_an_earlier_run(entry, payload):
        return
    entry.failure = None
    _note_answer_names(ctx, entry, payload)
    _store_asked_model(ctx, entry)


def _on_session_end(ctx: Any, payload: Mapping[str, Any]) -> None:
    """End the Run of a Member when its own turn ends: `subagent_stop` waits for the whole dispatch.

    Another turn of the same Run takes it back. The reason of a failure has the end of a limit here; Hermes
    1.0.0 does not send it.
    """
    entry = _open_run(ctx, payload)
    if entry is None:
        return
    failed = payload.get("failed") is True
    if failed and payload.get("failure_class"):
        entry.failure = seen_failure(payload["failure_class"], payload.get("failure_resets_at"))
    board = _existing_board(ctx) if entry.run_id is not None else None
    if board is None or entry.run_id is None:
        return
    outcome: EndStatus = (
        "interrupted" if payload.get("interrupted") is True else "failed" if failed else "completed"
    )
    failure = _why_failed(ctx, entry) if outcome == "failed" else None
    ended = board.end_member_run(entry.run_id, outcome, failure)
    if ended is not None:  # a second event of the same end keeps what the first one wrote
        entry.ended = ended


def _take_end_back(ctx: Any, entry: _Activity) -> None:
    """The Member goes on in the Run that its last turn ended. When the store refuses, a later event tries."""
    board = _existing_board(ctx) if entry.ended is not None else None
    if board is None or entry.run_id is None or entry.ended is None:
        return
    board.reopen_member_run(entry.run_id, entry.ended)
    entry.ended = None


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


def _store_asked_model(ctx: Any, entry: _Activity | None, wait_ms: int = 0) -> None:
    """Store the name that the open Run still waits to have stored. One that the store refuses stays.

    A later event tries again without a wait, so that it holds the Member no longer than its own work does.
    """
    asked = entry.asked if entry is not None else None
    if entry is None or asked is None or entry.run_id is None:
        return
    run_id = entry.run_id

    def _write(board: SwarmBoard) -> None:
        board.record_first_model(entry.swarm_id, run_id, *asked)
        if entry.asked is asked:
            entry.asked = None

    try:
        _run_optional_write(ctx, _write, wait_ms)
    except Exception:
        logger.debug("The model of a Run could not be stored; a later event tries again", exc_info=True)


def _pre_api_request(ctx: Any, payload: Mapping[str, Any]) -> None:
    """Record the model, provider, and effort on a mapped child Run's first API request only."""
    entry = _ACTIVITY.get((_storage_scope(ctx), _text(payload.get("session_id"))))
    if entry is None:
        return
    if entry.task == _text(payload.get("task_id")):
        _take_end_back(ctx, entry)
    is_first, entry.first = entry.first is not None, None
    model = _normalize_model_id(payload.get("model")) if is_first else None
    if model is None:
        _store_asked_model(ctx, entry)
        return
    provider = _extract_request_provider(payload.get("provider"))
    effort = _extract_request_effort(
        payload.get("request"),
        api_mode=_text(payload.get("api_mode")).lower(),
        provider=provider,
    )
    entry.asked = (RUN_REQUEST_MODEL_ACTION, RunModelInfo(model, provider, effort))
    _store_asked_model(ctx, entry, _OPTIONAL_WRITE_BUSY_TIMEOUT_MS)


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


def _extract_run_worktrees(result: Mapping[str, Any]) -> dict[str, RunWorktree]:
    """What Hermes saw in its own worktree. Only an inline result has it."""
    entries = result.get("results")
    if not isinstance(entries, list):
        return {}
    found: dict[str, RunWorktree] = {}
    for entry in entries:
        if not isinstance(entry, Mapping):
            continue
        subagent_id, seen = _text(entry.get("subagent_id")), reported_worktree(entry.get("worktree"))
        if subagent_id and seen is not None:
            found[subagent_id] = seen
    return found


def _record_list_model_reports(ctx: Any, session: str, reports: Sequence[RunModelReport]) -> None:
    valid_reports = [report for report in reports if _normalize_model_id(report.model) is not None]
    if not valid_reports:
        return

    def _write(board: SwarmBoard) -> None:
        swarm = board.get_active_swarm_for_lead(session)
        if swarm is not None:
            board.record_run_models(swarm.id, valid_reports)

    _run_optional_write(ctx, _write)


@dataclass(slots=True)
class _Activity:
    task: str
    swarm_id: str
    next_write: float = 0
    failure: SeenFailure | None = None  # of the open Run; a new Run and the end of this one drop it
    names: dict[str, str] = field(default_factory=dict)  # the latest model names that the store has
    run_id: int | None = None  # None, like the next one, when the store has no open Run of this binding
    since: float | None = None
    # The first event that is still to come and names the model of this Run. None when it is past, or when
    # this process did not see the Run start: a name from the middle of a Run can be a fallback.
    first: Literal["turn", "request"] | None = None
    asked: tuple[str, RunModelInfo] | None = None  # that name and its History action, until the store has it
    # The last turn ended the Run and no other one has begun: the times of the Plan that this end wrote.
    ended: tuple[int, ...] | None = None


_ACTIVITY_LOCK = threading.Lock()
_ACTIVITY: OrderedDict[tuple[str, str], _Activity] = OrderedDict()
_ACTIVITY_RETRY_AT: dict[str, float] = {}


def _restore_activity(ctx: Any, scope: str) -> None:
    """Under _ACTIVITY_LOCK, rebuild once per profile without resetting live throttles."""
    now = _clock(ctx)()
    if not scope or now < _ACTIVITY_RETRY_AT.get(scope, 0):
        return
    try:
        board = _optional_board(ctx)
        if board is None:
            return
        _ACTIVITY_RETRY_AT[scope] = now + 60
        runs = board.open_activity_runs()
        if runs is None:
            return
    except Exception:
        logger.debug("Activity lookup failed; retry on a later miss", exc_info=True)
        return
    for run in runs:
        entry = _Activity(run.task, run.swarm_id, run_id=run.id, since=run.started_at)
        _ACTIVITY.setdefault((scope, run.session), entry)
    _ACTIVITY_RETRY_AT[scope] = float("inf")


def register_checkin(ctx: Any, board: SwarmBoard, session: str | None, task: str, swarm_id: str) -> None:
    """Only after a validated Check-in, which stands even when its open Run cannot be read."""
    if not session:
        return
    with _ACTIVITY_LOCK:
        if starts := _host_starts(ctx, session):
            starts[next(reversed(starts))] = True
    run: tuple[int, float] | None = None
    try:
        for found in board.open_activity_runs(session) or ():
            if (found.task, found.swarm_id) == (task, swarm_id):
                run = (found.id, found.started_at)
                break
    except Exception:
        logger.debug("The open Run of a Check-in could not be read", exc_info=True)
    register_activity(_storage_scope(ctx), session, task, swarm_id, run)


def register_activity(  # noqa: PLR0913 - the binding of one Run
    scope: str,
    session: str,
    task: str,
    swarm_id: str,
    run: tuple[int, float] | None,
    *,
    first: Literal["turn"] | None = None,
) -> None:
    """Only after binding or validated Check-in. Repeated Check-in keeps the current throttle.

    ``run`` has the id and the start of the open Run. A later Run replaces an earlier one.
    """
    if not scope:
        return
    key = (scope, session)
    run_id, since = run or (None, None)
    with _ACTIVITY_LOCK:
        old = _ACTIVITY.get(key)
        same = old is not None and (old.task, old.swarm_id) == (task, swarm_id)
        if old is None or not same or (run_id is not None and (old.run_id is None or old.run_id < run_id)):
            _ACTIVITY[key] = _Activity(task, swarm_id, run_id=run_id, since=since, first=first)
        _ACTIVITY.move_to_end(key)
        while len(_ACTIVITY) > _MAX_ACTIVITY_ENTRIES:
            _ACTIVITY.popitem(last=False)


def _record_activity(ctx: Any, payload: Mapping[str, Any]) -> None:
    session = _text(payload.get("session_id"))
    task = _text(payload.get("task_id"))
    if not session or not task:
        return
    key = (_storage_scope(ctx), session)
    with _ACTIVITY_LOCK:
        if key not in _ACTIVITY:
            _restore_activity(ctx, key[0])
        entry = _ACTIVITY.get(key)
        if entry is None or entry.task != task:
            return
        now = _clock(ctx)()
        if now < entry.next_write:
            return
        entry.next_write = now + 60
        _ACTIVITY.move_to_end(key)
    kind = action_kind(payload.get("tool_name")) if read_show_last_action(ctx) else None

    def _write(board: SwarmBoard) -> None:
        changed = board.record_tool_activity(entry.swarm_id, task, session, kind)
        if changed and (kind is None or entry.run_id is None):  # else the live action follows, and wakes them
            wake_soon()

    if not _run_optional_write(ctx, _write, 0):
        entry.next_write = now  # no wait for another writer: the next event tries again


def _swarm_of_dispatch(
    board: SwarmBoard, session: str, payload: Mapping[str, Any]
) -> tuple[SwarmRecord, Collection[str] | None] | None:
    """The Swarm for which the caller of delegate_task starts Members: all of them (None) for its Lead,
    those that it leads for a Member."""
    swarm = board.get_active_swarm_for_lead(session)
    if swarm is not None:
        return swarm, None
    return board.lane_of(_text(payload.get("task_id")))


def _is_queued(result: Mapping[str, Any]) -> bool:
    """Hermes took a steer."""
    return result.get("action") == "steer" and result.get("status") == "queued"


def _tell_sub_coordinator(ctx: Any, session: str, args: Any, *, accepted: bool) -> None:
    """After a steer or a continue of the Lead to a Member of a Lane, one post for who judges its result."""
    if not accepted or not isinstance(args, Mapping):
        return
    if str(args.get("action") or "").strip().lower() not in ("steer", "continue"):
        return
    board = _existing_board(ctx)
    found = board.find_member_by_runtime_id(subagent_id=_text(args.get("subagent_id"))) if board else None
    if board is None or found is None or found[1].manager is None or found[0].lead_session_id != session:
        return
    board.record_lead_instruction(found[0].id, found[1].name)


def _post_tool_call(ctx: Any, payload: Mapping[str, Any]) -> None:
    _record_activity(ctx, payload)
    _store_asked_model(ctx, _open_run(ctx, payload))
    if payload.get("tool_name") != "delegate_task":
        return
    session = _text(payload.get("session_id"))
    specs = _task_specs(payload.get("args"))
    matched_markers = [
        (match.group(1), match.group(2)) for goal, _ in specs if (match := MARKER_RE.search(goal)) is not None
    ]
    if session and matched_markers:
        clear_settled_routes(_storage_scope(ctx), session, matched_markers)
    result = _result_object(payload.get("result")) if session else None
    if result is None:
        return
    accepted = _is_accepted_result(result)
    _record_dispatch(ctx, session, payload, result, specs if matched_markers else ())
    # Last: a failure of this post takes none of the records above with it.
    _tell_sub_coordinator(ctx, session, payload.get("args"), accepted=accepted or _is_queued(result))


def _record_dispatch(
    ctx: Any,
    session: str,
    payload: Mapping[str, Any],
    result: Mapping[str, Any],
    marked: Sequence[tuple[str, str | None]],
) -> None:
    """What an answer of `delegate_task` says about the Runs that it started. `marked` has the goal and the
    option of each task when one of them is of a Member."""
    model_reports = _extract_run_models(result)
    if not _is_accepted_result(result):
        if model_reports:
            _record_list_model_reports(ctx, session, model_reports)
        return
    found = delegations_of(result)
    worktrees = _extract_run_worktrees(result)
    if not (found or marked or model_reports or worktrees):
        return
    board = _existing_board(ctx)
    found_swarm = _swarm_of_dispatch(board, session, payload) if board is not None else None
    if board is None or found_swarm is None:
        return
    swarm, led = found_swarm
    if marked:
        goals, options = [goal for goal, _ in marked], [option for _, option in marked]
        dispatches = _correlate_dispatches(swarm.id, goals, result, options=options)
        dispatches = [item for item in dispatches if led is None or item.member in led]
        if dispatches:
            board.record_member_dispatches(swarm.id, dispatches)
    for delegation_id, subagent_ids in found.items():
        board.attach_delegation_id(swarm.id, delegation_id=delegation_id, subagent_ids=subagent_ids)
    if model_reports:
        board.record_run_models(swarm.id, model_reports)
    board.record_run_worktrees(swarm.id, worktrees)


LEAD_SUMMARY_MAX_CHARS = 800
_MAX_RESUME_CALLS = 6  # more never fit
_NOT_DISPATCHED_ACTION = "Send the task again with its marker, or retire the Member"


def _needs_continue(snapshot: SwarmSnapshot) -> list[MemberRecord]:
    """Stopped Members that ended with, or still have, unread mentions."""
    pending: list[MemberRecord] = []
    for member in snapshot.members:
        if member.name == COORDINATOR_NAME or member.run_state != "stopped" or member.name in snapshot.held:
            continue
        facts = snapshot.facts[member.name]
        if facts.done:
            continue
        run = facts.latest_finished_run
        if facts.first_unread_mention_seq is not None or (run is not None and run.ended_with_unread):
            pending.append(member)
    return pending


def _continue_hint(member: MemberRecord, handoff_seq: int | None, note: str = "") -> str:
    label = f"@{member.name} #{handoff_seq}" if handoff_seq is not None else f"@{member.name}"
    label += note
    if not member.subagent_id:
        return label
    return (
        f'{label}: delegate_task(action="continue", subagent_id="{member.subagent_id}", '
        'message="<next instruction>")'
    )


def _stall_step(
    snapshot: SwarmSnapshot,
    overview: Sequence[MemberOverview],
    stall: StallInfo,
    cause_member: str | None,
) -> str:
    reason = stall.reason or "unknown"
    candidate = stall_candidate(snapshot, stall)
    fallback = "cause not proven; read the Board and each Member's delegate_task result"
    unconfirmed = next((row for row in overview if row.reason == "run_unconfirmed"), None)
    question_step = (
        "answer it on the Board"
        if stall.next_actor in (None, COORDINATOR_NAME)
        else f"dispatch or resume @{stall.next_actor} first so it can answer"
    )
    resume_step = (
        f"resume @{cause_member} with the continue call below"
        if cause_member is not None
        else "resume the Member listed below"
    )
    member_state = {m.name: m.run_state for m in snapshot.members}
    retired_open_run = any(
        run.ended_at is None and member_state.get(run.member) == "killed" for run in snapshot.runs
    )
    retired_step = "check that the retired Member's task has stopped before dispatching a writer"
    steps: dict[str, str] = {
        "unanswered_question": question_step,
        "ended_with_unread": resume_step,
        "stopped_with_handoff": resume_step,
        "run_unconfirmed": (
            fallback
            if unconfirmed is None
            else "follow the line about the restart"
            if unconfirmed.state_reason == "interrupted"
            else f"@{unconfirmed.name}'s Run is open but silent (unconfirmed); {UNCONFIRMED_STEP}"
        ),
        "no_activity": retired_step if retired_open_run else "dispatch the queued Wave",
        "not_dispatched": _NOT_DISPATCHED_ACTION,
        "awaiting_decision": (
            "the operator answers in the Decisions tab; go on with work that does not depend on it, "
            f"or end your turn{f'; {retired_step}' if retired_open_run else ''}"
        ),
        "unknown": candidate_text(candidate) if candidate is not None else fallback,
    }
    return steps.get(reason, fallback)


def _decision_lines(snapshot: SwarmSnapshot, named: int, *, brief: bool = False) -> list[str]:
    """What the operator sent about Decisions and the Lead has not read, with at most `named` ids per list.

    `brief` leaves out how to handle each kind of news, which the coordinator skill has too.
    """
    lines: list[str] = []
    answers = snapshot.unread_answers
    if answers:
        notes = "" if brief else ', notes in swarm_admin(action="status")'
        lines.append(
            f"- {len(answers)} decision answer(s) from the operator: "
            f"{name_decisions(answers, snapshot.unread_discards, named)}; "
            f"read them with swarm_read{notes}."
        )
    asks = (
        ("a question", snapshot.unread_questions),
        ("for more context", snapshot.unread_requests),
        ("for other options", snapshot.unread_option_requests),
    )
    if any(numbers for _, numbers in asks):
        wanted = " and ".join(
            f"{what} on {name_decisions(numbers, limit=named)}" for what, numbers in asks if numbers
        )
        answer_first = (
            "; for a question, put the answer first in summary" if snapshot.unread_questions else ""
        )
        new_ones = "; for other options, write new ones" if snapshot.unread_option_requests else ""
        how = (
            "revise them with ask"
            if brief
            else 'the full request is in swarm_admin(action="status"); '
            f"revise the Decision with ask and its id{answer_first}{new_ones}"
        )
        lines.append(f"- The operator asks {wanted} before answering; {how}.")
    checks = snapshot.unread_checks
    if checks:
        how = (
            ""
            if brief
            else ": check each with a read-only subagent, "
            "then record the result in check with ask or withdraw"
        )
        lines.append(
            f"- The operator asks whether {name_decisions(checks, limit=named)} "
            f"still {'hold' if len(checks) > 1 else 'holds'}{how}."
        )
    return lines


def _not_dispatched_texts(names: Sequence[str]) -> list[str]:
    if not names:
        return [""]
    shown = ", ".join(f"@{name}" for name in names[:5])
    overflow = f" (+{len(names) - 5} more)" if len(names) > 5 else ""
    others = f" (+{len(names) - 1} more)" if len(names) > 1 else ""
    return [
        f"- Not dispatched (no subagent came back): {shown}{overflow}. {_NOT_DISPATCHED_ACTION}.",
        f"- Not dispatched: @{names[0]}{others}.",
    ]


def _restart_texts(names: Sequence[str]) -> list[str]:
    """One line for every Run that a restart of Hermes cut. It says what is known: no sign of life since."""
    if not names:
        return [""]

    def line(shown: int) -> str:
        hidden = len(names) - shown
        listed = ", ".join(f"@{name}" for name in names[:shown])
        more = f" (+{hidden} more)" if hidden > 0 else ""
        return f"- No sign of life since Hermes started again: {listed}{more}"

    return [
        *(f"{line(shown)}; {UNCONFIRMED_STEP}." for shown in (5, 1)),
        f"{line(1)}; call {LIST_CALL} once.",
    ]


def _stall_texts(
    snapshot: SwarmSnapshot,
    overview: Sequence[MemberOverview],
    stall: StallInfo,
    cause_member: str | None,
    *,
    has_line: bool = False,
) -> list[str]:
    if not stall.stalled:
        return [""]
    running = (
        "no Member confirmed running"
        if any(row.rule == "run_unconfirmed" for row in overview)
        else "no Member running"
    )
    minutes = stall.idle_seconds // 60
    cause: str = stall.reason or "unknown"
    failed_names = {item.name for item in snapshot.failed_members}
    if failed_names and (cause_member in failed_names or cause == "unknown"):
        step = "follow the failure line above"
    elif has_line and cause in ("unknown", "no_activity"):
        step = "follow the line about the checks"
    else:
        step = _stall_step(snapshot, overview, stall, cause_member)
    if cause_member is not None and snapshot.facts[cause_member].unread_reject_seq is not None:
        cause = "delivery rejected"
    if stall.evidence_seq is not None:
        cause = f"{cause} #{stall.evidence_seq}"
    return [
        f"- Stall: unfinished work, {running}, no Board post or Run end for {minutes} min.\n"
        f"- Why: {cause}; next: {step}.",
        f"- Stall for {minutes} min: {cause}; next: {step}.",
        f"- Stall for {minutes} min: {cause}.",
    ]


def _resume_texts(snapshot: SwarmSnapshot, resume: Sequence[MemberRecord]) -> list[str]:
    if not resume:
        return [""]
    rejects = {m.name: snapshot.facts[m.name].unread_reject_seq for m in resume}
    rejected = [name for name, seq in rejects.items() if seq is not None]
    cause = "Stopped with unread mentions"
    if rejected:
        cause = "Delivery rejected" if len(rejected) == len(resume) else f"{cause} or a rejected delivery"
    note = " (rejected)" if len(rejected) < len(resume) else ""
    texts: list[str] = []
    for count in range(min(len(resume), _MAX_RESUME_CALLS), 0, -1):
        shown = "; ".join(
            _continue_hint(m, snapshot.facts[m.name].handoff_seq, note if m.name in rejected else "")
            for m in resume[:count]
        )
        hidden = len(resume) - count
        texts.append(f"- {cause}; resume with {shown}{f'; (+{hidden} more)' if hidden else ''}")
    others = f" (+{len(resume) - 1} more)" if len(resume) > 1 else ""
    first = resume[0].name
    label = f"@{first} #{rejects[first]}{note}" if first in rejected else f"@{first}"
    return [*texts, f"- {cause}: {label}{others}."]


def _fit(parts: Sequence[Sequence[str]], steps: Iterable[tuple[int, int]], room: int) -> str:
    """Join one wording of each part, given longest first. Each starts at its last one.

    A step is a part and the first of its wordings that it may take now: the first that fits is taken, so an
    earlier step gets the room before a later one. No wording is ever cut.
    """
    chosen = [part[-1] for part in parts]
    spare = room - sum(len(text) + 1 for text in chosen if text) + 1
    for index, first in steps:
        for text in parts[index][first:]:
            more = len(text) - len(chosen[index]) + (not chosen[index])  # an empty one had no line break
            if more <= spare:
                chosen[index] = text
                spare -= more
                break
    return "\n".join(text for text in chosen if text)


def lead_summary(
    snapshot: SwarmSnapshot, *, now: int, stall_minutes: int, unchecked: Sequence[Unchecked] = ()
) -> str | None:
    """What needs the Lead now, in at most LEAD_SUMMARY_MAX_CHARS, or None when nothing does.

    Rendered from the pre-acknowledgement Stall, so a second Lead turn inside the window keeps
    the same heading instead of turning `needs you` into `needs attention` by itself.
    """
    unread = snapshot.facts[COORDINATOR_NAME].unread_mentions if COORDINATOR_NAME in snapshot.facts else 0
    pre_ack = replace(snapshot, lead_turn_at=None)
    overview = derive_overview(pre_ack, now=now, stall_minutes=stall_minutes)
    stall = detect_stall(pre_ack, now=now, stall_minutes=stall_minutes, overview=overview)
    not_dispatched = [
        row.name
        for row in overview
        if row.name != COORDINATOR_NAME and row.rule == "not_dispatched" and row.acting == COORDINATOR_NAME
    ]
    failed = snapshot.failed_members
    failed_names = {item.name for item in failed}
    resume = [member for member in _needs_continue(snapshot) if member.name not in failed_names]
    interrupted = interrupted_for_lead(snapshot, overview)
    decisions = _decision_lines(snapshot, 1)
    later = later_requests(snapshot)
    nothing = not (
        unread or decisions or not_dispatched or stall.stalled or resume or failed or snapshot.blocked
    )
    if nothing and not interrupted and not later and not unchecked:
        return None
    needs_lead = (
        bool(unread or decisions or not_dispatched or resume or snapshot.blocked or unchecked)
        or (stall.stalled and stall.needs_you)
        or any(not item.failure.host_retry for item in failed)
    )
    cause_member: str | None = None
    if stall.stalled and stall.reason in ("ended_with_unread", "stopped_with_handoff"):
        cause_member = next(
            (
                row.name
                for row in overview
                if row.name != COORDINATOR_NAME
                and row.reason == stall.reason
                and row.evidence_seq == stall.evidence_seq
            ),
            None,
        )
    if cause_member is not None:
        resume = sorted(resume, key=lambda member: member.name != cause_member)
    decision_texts = [
        "\n".join(_decision_lines(snapshot, named)) for named in range(MAX_NAMED_DECISIONS, 0, -1)
    ]
    rich, plain = failure_texts(failed)
    mentions = f"- {unread} unread @coordinator mention(s)"
    parts = [
        [f"[swarm-board] Swarm {snapshot.swarm.id} {'needs you' if needs_lead else 'needs attention'}:"],
        [*decision_texts, "\n".join(_decision_lines(snapshot, 1, brief=True))],
        [*rich, *plain],
        [f"{mentions}; read them with swarm_read.", f"{mentions}."] if unread else [""],
        _not_dispatched_texts(not_dispatched),
        _restart_texts(interrupted),
        _stall_texts(snapshot, overview, stall, cause_member, has_line=bool(unchecked)),
        _resume_texts(snapshot, resume),
        later_texts(later),
        group_texts(snapshot, overview),
        blocked_texts(snapshot.blocked),
        unchecked_texts(unchecked),
    ]
    # Decisions and the advice about each failure first, then the other parts; exact calls get what is left,
    # and the Groups, which ask nothing, what is left after those.
    steps = [(1, 0), (2, len(rich)), (10, 0), (5, 0), (3, 0), (4, 0), (11, 0), (6, 0), (2, 0), (7, 0)]
    steps += [(8, 0), (9, 0)]
    text = _fit(parts, steps, LEAD_SUMMARY_MAX_CHARS)
    if len(text) > LEAD_SUMMARY_MAX_CHARS:
        logger.warning(
            "swarm-board: the summary for the Lead was cut at %d characters", LEAD_SUMMARY_MAX_CHARS
        )
    return text[:LEAD_SUMMARY_MAX_CHARS]


def _cut_line(board: SwarmBoard, task: str) -> str | None:
    """What a manager reads when it begins again after Hermes ended: who was cut off, and how to go on."""
    me = board.find_member_by_runtime_id(subagent_id=task)
    cut = board.cut_members(me[0].id, me[1].name) if me is not None else ()
    if not cut:
        return None
    if me is not None and me[1].role == "worker" and all(member.role != "worker" for member in cut):
        return (
            "[swarm-board] Hermes ended while your checkers were at work, and their Runs are over: "
            f"{', '.join(f'@{member.name}' for member in cut)}. "
            "Call swarm_read: lane has the calls that go on with them."
        )
    if me is not None and me[1].role == "scout":
        return (
            "[swarm-board] Hermes ended while Members of your Lane were at work, and their Runs are over: "
            f"{', '.join(f'@{member.name}' for member in cut)}. "
            "Call swarm_read: lane has the calls that go on with them."
        )
    calls = "; ".join(_continue_hint(member, None) for member in cut[:_MAX_RESUME_CALLS])
    rest = cut[_MAX_RESUME_CALLS:]
    more = f" (+{len(rest)} more: {', '.join(f'@{member.name}' for member in rest)})" if rest else ""
    return (
        "[swarm-board] Hermes ended while Members that you lead were at work, and their Runs are over. "
        f"Look at what each one left, then continue it; do not start it again. {calls}{more}."
    )


def _member_turn(ctx: Any, payload: Mapping[str, Any]) -> dict[str, str] | None:
    """A Member: the model of its first turn, whom a crash cut off, and the open requests of a continued one.

    Any other subagent ends at the list of open Runs in memory.
    """
    session, task = _text(payload.get("session_id")), _text(payload.get("task_id"))
    key = (_storage_scope(ctx), session)
    with _ACTIVITY_LOCK:
        if key not in _ACTIVITY:
            _restore_activity(ctx, key[0])  # once for each profile and process
        entry = _ACTIVITY.get(key)
    if entry is None or entry.task != task:
        return None
    _take_end_back(ctx, entry)
    is_first_turn = entry.first == "turn"
    if is_first_turn:
        entry.first = "request"
        model = _normalize_model_id(payload.get("model"))
        entry.asked = (RUN_TURN_MODEL_ACTION, RunModelInfo(model)) if model is not None else None
    _store_asked_model(ctx, entry)
    board = _existing_optional_board(ctx)
    if board is None:
        return None
    lines = [_cut_line(board, task) if is_first_turn else None, turn_line(board, task, session)]
    text = "\n\n".join(line for line in lines if line)
    return {"context": text} if text else None


def _pre_llm_call(
    ctx: Any,
    payload: Mapping[str, Any],
    directives: PendingDirectiveTracker,
    guard: DispatchGuard,
    turns: LeadTurns,
) -> dict[str, str] | None:
    """The Lead's summary, with one Lead turn recorded while a Stall needs you, or a Member's one line."""
    if payload.get("platform") == "subagent":
        return _member_turn(ctx, payload)
    if _text(payload.get("parent_session_id")):
        return None
    session = _text(payload.get("session_id"))
    scope = _storage_scope(ctx)
    if session:
        directives.begin_turn(scope, session, _text(payload.get("turn_id")) or None)
    remember_lead_model(scope, session, _text(payload.get("model")) or None)
    board = _existing_board(ctx) if session else None
    swarm = board.get_active_swarm_for_lead(session) if board is not None else None
    guard.remember(scope, session, swarm is not None)
    if board is None or swarm is None:
        return None
    snapshot = read_snapshot(board.db, swarm.id, include_briefs=True, include_requests=True)
    if snapshot is None:
        return None
    turns.begin(scope, session, swarm.id, snapshot.swarm.head_seq)
    now = _now(ctx)
    stall_minutes = read_settings(ctx).stall_minutes
    snapshot = hold_calls(snapshot, now=now, stall_minutes=stall_minutes)
    snapshot = leave_to_managers(snapshot, now=now, stall_minutes=stall_minutes)
    snapshot = turns.without_said(scope, session, snapshot)
    posts = board.db.read(lambda conn: load_blocked_posts(conn, swarm.id))
    snapshot = replace(snapshot, blocked=turns.new_blocked(scope, session, swarm.id, posts))
    if (woken := woken_post(payload.get("user_message"))) is not None:
        before = snapshot
        snapshot = board.db.read(lambda conn: without_post(conn, before, woken))
    text = lead_summary(
        snapshot, now=now, stall_minutes=stall_minutes, unchecked=find_unchecked(board, snapshot)
    )
    if not text and lane_leads(snapshot.members):
        overview = derive_overview(snapshot, now=now, stall_minutes=stall_minutes)
        text = turns.progress(
            scope,
            session,
            swarm.id,
            lambda told: progress_text(snapshot, overview, told, LEAD_SUMMARY_MAX_CHARS),
        )
    elif text:
        turns.said(scope, session, snapshot, text)
        stall = detect_stall(snapshot, now=now, stall_minutes=stall_minutes)
        if stall.stalled and stall.needs_you:
            observed = snapshot.last_activity_at
            threshold = stall_minutes * 60
            _run_optional_write(
                ctx,
                lambda target: target.record_lead_turn(
                    swarm.id,
                    lead_session_id=session,
                    observed_activity_at=observed,
                    cause=(stall.reason, stall.evidence_seq, stall.next_actor),
                    threshold_seconds=threshold,
                ),
            )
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
- Post [checkpoint] for a checked result and [done] only when all of your slice is finished; cite \
earlier posts as #seq. A call by @name asks somebody to act, so name only who must act. Post no \
greeting and no receipt.
- A refused command, path or policy: stop it in every form, tell @coordinator what is blocked, \
finish the rest that is allowed, and do not post [done] for the whole.
- A Member that needs help asks @coordinator for a named colleague and starts no subagent of its \
own.
- Do not poll: read the Board when you start and before you finish, never in a wait loop. After \
your last post, end your turn.
- Exception: a verifier on an independent first pass reads only the posts its task names and ends \
with a [checkpoint] saying comparison pending, with no verdict and no [done]."""


# What the protocol says instead when a Member of the Swarm leads others.
_LANE_PROTOCOL = {
    "Only subagents the Lead started directly can check in.": (
        "Only subagents that the Lead or the leader of that Member started can check in."
    ),
    "for a named colleague and starts no subagent of its own.": (
        "for a named colleague. The only subagents that it starts are Members that it leads, each with "
        "[swarm:{swarm_id} member:<name>] in its goal."
    ),
}


def _protocol_section(ctx: Any, info: Mapping[str, Any]) -> str:
    if info.get("platform") != "subagent":
        return ""
    conversation = _text(info.get("conversation_id"))
    board = _existing_board(ctx) if conversation else None
    swarm = board.get_active_swarm_for_conversation(conversation) if board is not None else None
    if board is None or swarm is None:
        return ""
    text = PROTOCOL_TEMPLATE
    if any(member.manager for member in board.list_members(swarm.id)):
        for direct, lane in _LANE_PROTOCOL.items():
            text = text.replace(direct, lane)
    return text.format(swarm_id=swarm.id)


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


class DispatchGuard:
    """Registration-local hints skip unrelated sessions. Only the Board can confirm a Lead."""

    def __init__(self, ctx: Any) -> None:
        self.ctx = ctx
        self.leads: set[tuple[str, str]] = set()

    def remember(self, scope: str, session: str, active: bool) -> None:
        if active:
            self.leads.add((scope, session))
        else:
            self.leads.discard((scope, session))

    def track(self, handler: Callable[..., str]) -> Callable[..., str]:
        def admin(args: Any, **runtime: Any) -> str:
            result = handler(args, **runtime)
            try:
                if json.loads(result).get("ok"):
                    self.remember(
                        _storage_scope(self.ctx), runtime["session_id"], args.get("action") != "close"
                    )
            except Exception:
                logger.debug("Could not track Lead session", exc_info=True)
            return result

        return admin

    def check(self, **payload: Any) -> dict[str, str] | None:
        if payload.get("tool_name") != "delegate_task":
            return None
        from . import lane_guard  # noqa: PLC0415 - it uses hook helpers
        from .middleware import _spawn_tasks  # noqa: PLC0415 - middleware uses hook helpers

        caller = resolve_caller(self.ctx, payload)
        if caller.is_child:
            return lane_guard.check(self.ctx, payload)
        tasks = _spawn_tasks(payload.get("args"))
        session = caller.session_id
        if not tasks or not session or (_storage_scope(self.ctx), session) not in self.leads:
            return None
        board = _existing_optional_board(self.ctx)
        if board is None:
            return None
        # WAL readers can see a stale roster during a write. Probe the writer slot
        # without changing any rows, releasing it before reading or formatting.
        board.db.write_transaction(lambda _conn: None)
        swarm = board.get_active_swarm_for_lead(session)
        if swarm is None:
            self.remember(_storage_scope(self.ctx), session, False)
            return None
        return self._check_tasks(tasks, swarm.id, board.list_members(swarm.id), swarm.plan)

    def _check_tasks(
        self, tasks: list[Any], swarm_id: str, roster: Sequence[MemberRecord], plan: Mapping[str, Any]
    ) -> dict[str, str] | None:
        live = {(swarm_id, m.name) for m in roster if m.killed_at is None and m.role != COORDINATOR_NAME}
        from .middleware import _task_markers  # noqa: PLC0415 - middleware uses hook helpers

        markers = _task_markers(tasks)
        missing = {
            i: task.get("option")
            for i, task in enumerate(tasks)
            if isinstance(task, Mapping)
            and markers.get(i) not in live
            and "[swarm:outside]" not in task.get("goal", "")
        }
        if not missing:
            return None
        taken = {m.name for m in roster}
        choices = {}
        if plan_has_threads(plan):
            choices = {"thread": thread_labels(plan), "task": ownerless_tasks(plan, taken)}
        members = []
        for option in missing.values():
            job = member_job("worker", option=option)
            role = "verifier" if is_review_route(option) else "worker"
            name = next_member_name(job_slug(job), taken, role=role)
            taken.add(name)
            member = {"name": name, "role": role}
            if option:
                member["option"] = option
            if choices and role == "worker":
                member["thread"] = thread_identity(plan["threads"][0]) or "#1"
            member["brief"] = BRIEF_TO_WRITE
            members.append(member)
        indexes = ", ".join(f"tasks[{i}]" for i in missing)
        call = f'swarm_admin(action="enlist", members={json.dumps(members)})'
        pt = read_resolved_language(self.ctx) == "pt-BR"
        message = (
            f"Nenhuma tarefa enviada. Inclua primeiro {indexes}:\n{call}\n"
            "Escreva cada brief, que é público no Board. "
            "Reenvie a chamada começando cada objetivo com o cabeçalho do envelope retornado. "
            "Use [swarm:outside] apenas para trabalho não relacionado."
            if pt
            else f"No tasks dispatched. Enlist {indexes} first:\n{call}\n"
            "Write each brief, which is public on the Board. "
            "Resend the call with each goal starting with the returned envelope header. "
            "For unrelated work only, use [swarm:outside]."
        )
        if choices:
            message += (
                "\nEscolha thread e, se quiser, task entre as tarefas sem responsável: "
                if pt
                else "\nChoose thread and optionally task from these threads and ownerless tasks: "
            ) + json.dumps(choices, ensure_ascii=False)
        return {"action": "block", "message": message}


def hook_callbacks(
    ctx: Any,
    *,
    guard: DispatchGuard | None = None,
    pending_directives: PendingDirectiveTracker | None = None,
    lead_turns: LeadTurns | None = None,
) -> tuple[tuple[str, Hook], ...]:
    """The hook callbacks to register; building them touches no disk, database or thread."""
    dispatch = guard or DispatchGuard(ctx)
    directives = pending_directives if pending_directives is not None else PendingDirectiveTracker()
    turns = lead_turns if lead_turns is not None else LeadTurns()
    return (
        ("subagent_start", _fail_open("subagent_start", lambda **p: _subagent_start(ctx, p))),
        ("subagent_stop", _fail_open("subagent_stop", lambda **p: _subagent_stop(ctx, p))),
        ("pre_tool_call", _fail_open("pre_tool_call", dispatch.check)),
        ("post_tool_call", _fail_open("post_tool_call", lambda **p: _post_tool_call(ctx, p))),
        (
            "pre_llm_call",
            _fail_open("pre_llm_call", lambda **p: _pre_llm_call(ctx, p, directives, dispatch, turns)),
        ),
        ("pre_api_request", _fail_open("pre_api_request", lambda **p: _pre_api_request(ctx, p))),
        ("post_api_request", _fail_open("post_api_request", lambda **p: _post_api_request(ctx, p))),
        ("api_request_error", _fail_open("api_request_error", lambda **p: _api_request_error(ctx, p))),
        ("on_session_end", _fail_open("on_session_end", lambda **p: _on_session_end(ctx, p))),
        (
            "transform_llm_output",
            _fail_open("transform_llm_output", lambda **p: _transform_llm_output(ctx, p, directives)),
        ),
    )
