"""Tool-request middleware applying Member models at ``delegate_task`` dispatch."""

from __future__ import annotations

import json
import logging
from collections import Counter
from collections.abc import Mapping
from typing import Any

from ..core import COORDINATOR_NAME, BusyTimeoutError, MemberRecord, SwarmRecord, member_models
from ..core.job_options import settled_option
from . import lane_guard
from .config import _mapping, _read_config, _setting, read_divides, resolve_lead_model
from .hooks import MARKER_RE, _existing_board, _fail_open, _storage_scope, remember_settled_routes
from .tools import resolve_caller

logger = logging.getLogger(__name__)

SOURCE = "swarm-board"
MAX_REASON_CHARS = 300
_STATE: dict[str, bool] = {"missing": False}


def dispatch_enforcement_missing() -> bool:
    """True when ``register(ctx)`` found no usable ``register_middleware`` on Hermes."""
    return _STATE["missing"]


def register_route_middleware(ctx: Any) -> bool:
    """Register the ``tool_request`` middleware on ``ctx`` (inert: zero I/O)."""
    try:
        registrar = getattr(ctx, "register_middleware", None)
        if not callable(registrar):
            _STATE["missing"] = True
            return False
        registrar("tool_request", _fail_open("tool_request", lambda **p: apply_request(ctx, p)))
    except Exception:
        logger.debug("swarm-board tool_request middleware registration failed; ignored", exc_info=True)
        _STATE["missing"] = True
        return False
    _STATE["missing"] = False
    return True


def _spawn_tasks(args: Any) -> list[Any] | None:
    if not isinstance(args, Mapping):
        return None
    action = args.get("action")
    if action is not None and (not isinstance(action, str) or action.strip().lower() not in ("", "spawn")):
        return None
    raw_tasks = args.get("tasks")
    if isinstance(raw_tasks, str):
        try:
            decoded = json.loads(raw_tasks)
        except ValueError:
            return None
        return decoded if isinstance(decoded, list) and decoded else None
    return raw_tasks if isinstance(raw_tasks, list) and raw_tasks else None


def _task_markers(tasks: list[Any]) -> dict[int, tuple[str, str]]:
    found: dict[int, tuple[str, str]] = {}
    for idx, item in enumerate(tasks):
        if isinstance(item, Mapping) and isinstance(goal := item.get("goal"), str):
            match = MARKER_RE.search(goal)
            if match is not None:
                found[idx] = (match.group(1), match.group(2))
    return found


def _resolve_target(
    mode_route: member_models.MemberRoute,
    delegation: member_models.RouteMap,
    lead_model: str | None,
    raw_option: Any,
    member: MemberRecord,
) -> str | None:
    if mode_route.effective_mode in ("subagents", "main"):
        return mode_route.option
    if not mode_route.available:
        return None
    for candidate in (member_models.normalize_route_name(raw_option), member.option_hint):
        if candidate is None:
            continue
        res = member_models.resolve_member_route(
            mode_route.mode, delegation, lead_model, settled_option(delegation, candidate), member=member.name
        )
        if res.effective_mode == "routes" and res.reason == "route" and res.option is not None:
            return res.option
    return None


def _rewrite_task(
    item: Any,
    member: MemberRecord | None,
    mode_route: member_models.MemberRoute,
    delegation: member_models.RouteMap,
    lead_model: str | None,
) -> tuple[Any, str | None, str | None]:
    if member is None or not isinstance(item, Mapping):
        return item, None, None
    has_option, raw_option = "option" in item, item.get("option")
    target = _resolve_target(mode_route, delegation, lead_model, raw_option, member)
    before = (
        "none"
        if not has_option or raw_option is None
        else (member_models.normalize_route_name(raw_option) or "invalid")
    )
    if target is None:
        if not has_option or raw_option is None:
            return item, None, None
        return {k: v for k, v in item.items() if k != "option"}, f"@{member.name} {before} -> none", None
    if has_option and isinstance(raw_option, str) and raw_option == target:
        return item, None, target
    return {**item, "option": target}, f"@{member.name} {before} -> {target}", target


def _mode_label(mode: str, effective_mode: str) -> str:
    return f"{mode} ({effective_mode})" if mode == "auto" else mode


def _format_reason(mode: str, effective_mode: str, changes: list[str]) -> str:
    prefix = f"Member models '{_mode_label(mode, effective_mode)}': "
    shown: list[str] = []
    for idx, change in enumerate(changes):
        rest = len(changes) - idx - 1
        tail = f" (+{rest} more)" if rest else ""
        if len(prefix) + len(", ".join([*shown, change])) + len(tail) > MAX_REASON_CHARS:
            break
        shown.append(change)
    hidden = len(changes) - len(shown)
    if not shown:
        return f"{prefix}(+{hidden} more)"[:MAX_REASON_CHARS]
    body = ", ".join(shown)
    return f"{prefix}{body} (+{hidden} more)" if hidden else f"{prefix}{body}"


def _active_members(
    ctx: Any, payload: Mapping[str, Any], markers: Mapping[int, tuple[str, str]]
) -> tuple[SwarmRecord, dict[str, MemberRecord], str] | None:
    """The Swarm of the caller, the Members that it may start, and its session."""
    caller = resolve_caller(ctx, payload)
    if not caller.session_id:
        return None
    board = _existing_board(ctx)
    if board is None:
        return None
    if caller.is_child:
        lane = board.lane_of(caller.task_id)
        if lane is None:
            return None
        swarm, roster = lane[0], list(lane[1].values())
    else:
        led = board.get_active_swarm_for_lead(caller.session_id)
        if led is None or not any(sid == led.id for sid, _ in markers.values()):
            return None
        swarm, roster = led, list(board.list_members(led.id))
    members = {m.name: m for m in roster if m.killed_at is None and m.role != COORDINATOR_NAME}
    if not any(sid == swarm.id and name in members for sid, name in markers.values()):
        return None
    return swarm, members, caller.session_id


def apply_request(ctx: Any, payload: Mapping[str, Any]) -> dict[str, Any] | None:
    """The text of the plugin in the calls of a producer to its checkers, then the route of each Member."""
    if payload.get("tool_name") != "delegate_task":
        return None
    try:
        whole = lane_guard.fill(ctx, payload)
    except BusyTimeoutError:
        return None if read_divides(ctx) else _apply_member_route(ctx, payload)
    if whole is None:
        return _apply_member_route(ctx, payload)
    routed = _apply_member_route(ctx, {**payload, "args": whole})
    return routed or {"args": whole, "source": SOURCE, "reason": "The task text of the plugin"}


def _apply_member_route(ctx: Any, payload: Mapping[str, Any]) -> dict[str, Any] | None:
    args = payload.get("args")
    tasks = _spawn_tasks(args)
    markers = _task_markers(tasks) if tasks is not None else {}
    if tasks is None or not markers:
        return None
    active = _active_members(ctx, payload, markers)
    if active is None:
        return None
    raw_config = _read_config(ctx)
    if not raw_config:
        return None
    swarm, members, session_id = active
    swarm_id = swarm.id
    delegation = member_models.route_map(_mapping(raw_config.get("delegation")))
    raw_mode = _setting(ctx, "member_models", member_models.DEFAULT_MODE)
    mode = raw_mode if isinstance(raw_mode, str) else member_models.DEFAULT_MODE
    scope = _storage_scope(ctx)
    lead_model = resolve_lead_model(scope, swarm.lead_session_id, raw_config.get("model"))
    mode_route = member_models.resolve_member_route(mode, delegation, lead_model)
    member_counts = Counter(
        tagged[1] for tagged in markers.values() if tagged[0] == swarm_id and tagged[1] in members
    )
    settled: dict[str, str | None] = {}
    models: dict[str, str | None] = {}
    ambiguous: list[str] = []
    new_tasks: list[Any] = []
    changes: list[str] = []
    for idx, item in enumerate(tasks):
        tagged = markers.get(idx)
        member = members.get(tagged[1]) if tagged is not None and tagged[0] == swarm_id else None
        updated, change, target = _rewrite_task(item, member, mode_route, delegation, lead_model)
        new_tasks.append(updated)
        if change is not None:
            changes.append(change)
        if member is not None:
            if member_counts[member.name] == 1:
                settled[member.name] = target
                models[member.name] = member_models.configured_model(delegation, target)
            elif member.name not in ambiguous:
                ambiguous.append(member.name)
    if settled or ambiguous:
        remember_settled_routes(scope, session_id, swarm_id, settled, discard=ambiguous, models=models)
    if not changes:
        return None
    assert isinstance(args, Mapping)
    return {
        "args": {**args, "tasks": new_tasks},
        "source": SOURCE,
        "reason": _format_reason(mode_route.mode, mode_route.effective_mode, changes),
    }
