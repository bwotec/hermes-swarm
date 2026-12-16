"""Read-only HTTP handlers returning JSON-ready DTOs and status codes (pure stdlib).

Reads never create a missing database or mutate Swarm state; the one exception is that the
first access to an existing empty file or one below the current schema version initialises
or migrates it.

`dispatch` is the single entry point: the dashboard shim forwards every GET request here, so
tests exercise the full routing, validation, and DTO contract without FastAPI or Hermes.
"""

from __future__ import annotations

import dataclasses
import hashlib
import json
import re
import sqlite3
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any, cast

from ..core.board import (
    SwarmBoard,
    _latest_member_dispatches_from_events,
    _latest_run_models_from_events,
    _latest_run_request_models_from_events,
    _settled_run_ids_from_events,
)
from ..core.db import SCHEMA_VERSION, JournalPolicy, SwarmDB
from ..core.member_models import DEFAULT_MODE, MODES, resolve_member_route
from ..core.models import (
    COORDINATOR_NAME,
    MAX_READ_LIMIT,
    NotFoundError,
    SwarmBoardError,
    SwarmState,
)
from ..core.projection import (
    DEFAULT_STALL_MINUTES,
    OVERVIEW_STATUSES,
    MemberOverview,
    StallInfo,
    SwarmSnapshot,
    derive_overview,
    detect_stall,
    read_message_page,
    read_snapshot,
    read_snapshots,
)

PLUGIN_NAME = "swarm-board"
LIST_LIMIT = 100
MAX_TAIL = 200
MAX_ACTIVITY_LIMIT = 200
DEFAULT_ACTIVITY_LIMIT = 100
LANGUAGES = ("auto", "en", "pt-BR")
_PLUGIN_ROOT = Path(__file__).resolve().parents[2]
_TRUE = frozenset({"true", "1", "yes", "on"})
_FALSE = frozenset({"false", "0", "no", "off", ""})

ConfigReader = Callable[[], Mapping[str, Any] | None]
# Given a Hermes session ID: True when Hermes recorded the session's end, False when it is open,
# None when unknown (no such session). It may raise; a failure also means unknown.
SessionEndReader = Callable[[str], bool | None]
Query = Mapping[str, str | None]


def _no_config() -> Mapping[str, Any] | None:
    return None


@dataclass(frozen=True, slots=True)
class ApiContext:
    """Per-request dependencies: where the database lives, how to read config, what time it is,
    the journal-mode policy for a read that has to initialise the database (Hermes: plugin_db),
    and how to look up, read-only, whether Hermes recorded a session's end."""

    db_path: Path
    config_reader: ConfigReader = _no_config
    clock: Callable[[], float] = time.time
    journal_policy: JournalPolicy | None = None
    session_end_reader: SessionEndReader | None = None


@dataclass(frozen=True, slots=True)
class ApiResponse:
    """HTTP status plus JSON-ready body."""

    status: int
    body: dict[str, Any]


class _HttpError(Exception):
    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


def _error(status: int, code: str, message: str) -> ApiResponse:
    return ApiResponse(status, {"error": {"code": code, "message": message}})


def _json_ready(value: Any) -> Any:
    if dataclasses.is_dataclass(value) and not isinstance(value, type):
        return {f.name: _json_ready(getattr(value, f.name)) for f in dataclasses.fields(value)}
    if isinstance(value, Mapping):
        return {str(k): _json_ready(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_json_ready(v) for v in value]
    return value


# -- config diagnostics ----------------------------------------------------------------------


def _section(raw: Any, *keys: str) -> Mapping[str, Any]:
    node = raw
    for key in keys:
        node = node.get(key) if isinstance(node, Mapping) else None
    return node if isinstance(node, Mapping) else {}


def _flag(section: Mapping[str, Any], key: str) -> bool | None:
    value = section.get(key, False)
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, str)):
        text = str(value).strip().lower()
        if text in _TRUE:
            return True
        if text in _FALSE:
            return False
    return None


def _read_config(ctx: ApiContext) -> Mapping[str, Any] | None:
    try:
        raw = ctx.config_reader()
    except Exception:
        return None
    return raw if isinstance(raw, Mapping) else None


def _non_empty_str(value: Any) -> str | None:
    if isinstance(value, str):
        text = value.strip()
        if text:
            return text
    return None


def _configured_lead_model(raw: Mapping[str, Any]) -> str | None:
    model = raw.get("model")
    if isinstance(model, Mapping):
        default_val = model.get("default")
        if isinstance(default_val, Mapping):
            return _non_empty_str(default_val.get("model")) or _non_empty_str(default_val.get("default"))
        return _non_empty_str(default_val) or _non_empty_str(model.get("model"))
    return _non_empty_str(model)


def _detail_runs(snapshot: SwarmSnapshot) -> list[dict[str, Any]]:
    reported_models = _latest_run_models_from_events(snapshot.audit_events)
    request_models = _latest_run_request_models_from_events(snapshot.audit_events)
    settled_ids = _settled_run_ids_from_events(snapshot.audit_events)
    runs: list[dict[str, Any]] = _json_ready(snapshot.runs)
    for run in runs:
        run_id = int(run["id"])
        run["route_settled"] = (run["requested_option"] is not None) or (run_id in settled_ids)
        model_info = reported_models.get(run_id) or request_models.get(run_id)
        run["model"] = model_info.model if model_info is not None else None
        run["provider"] = model_info.provider if model_info is not None else None
        run["reasoning_effort"] = model_info.reasoning_effort if model_info is not None else None
    return runs


def _detail_members(
    snapshot: SwarmSnapshot,
    raw_config: Mapping[str, Any] | None,
    config: Mapping[str, Any],
) -> list[dict[str, Any]]:
    dispatches = _latest_member_dispatches_from_events(snapshot.audit_events)
    members: list[dict[str, Any]] = _json_ready(snapshot.members)
    delegation = None if raw_config is None else _section(raw_config, "delegation")
    lead_model = None if raw_config is None else _configured_lead_model(raw_config)
    for member in members:
        name = str(member["name"])
        if name == COORDINATOR_NAME:
            member.update(
                option=None,
                dispatch_recorded=False,
                dispatch_option=None,
            )
            continue
        planned = (
            None
            if raw_config is None
            else resolve_member_route(
                config["member_models"], delegation, lead_model, member["option_hint"], member=name
            ).option
        )
        dispatch_rec = dispatches.get(name)
        member_sa = _non_empty_str(member.get("subagent_id"))
        dispatch_recorded = (
            dispatch_rec is not None and dispatch_rec.subagent_id == member_sa
            if member_sa is not None
            else dispatch_rec is not None and dispatch_rec.subagent_id is not None
        )
        member.update(
            option=planned,
            dispatch_recorded=dispatch_recorded,
            dispatch_option=dispatch_rec.option if dispatch_recorded and dispatch_rec is not None else None,
        )
    return members


def config_diagnostics(raw: Mapping[str, Any] | None) -> dict[str, Any]:
    """Read-only view of the Hermes flags and plugin settings Swarm Board depends on."""
    entry = _section(raw, "plugins", "entries", PLUGIN_NAME)
    settings = _section(entry, "settings")
    stall = settings.get("stall_minutes")
    language = settings.get("language")
    member_models = settings.get("member_models")
    delegation = _section(raw, "delegation")
    display_language = _section(raw, "display").get("language")
    hermes_language = display_language.strip() or None if isinstance(display_language, str) else None
    known = raw is not None
    return {
        "independent_completions": _flag(delegation, "independent_completions") if known else None,
        "worktree_isolation": _flag(delegation, "worktree_isolation") if known else None,
        "allow_gateway_injection": _flag(entry, "allow_gateway_injection") if known else None,
        "stall_minutes": stall
        if isinstance(stall, int) and not isinstance(stall, bool) and stall >= 1
        else DEFAULT_STALL_MINUTES,
        "language": language if language in LANGUAGES else "auto",
        "hermes_language": hermes_language,
        "member_models": member_models
        if isinstance(member_models, str) and member_models in MODES
        else DEFAULT_MODE,
    }


def _plugin_version() -> str | None:
    try:
        manifest = (_PLUGIN_ROOT / "plugin.yaml").read_text(encoding="utf-8")
    except OSError:
        return None
    match = re.search(r"""^version:\s*["']?([^"'\s]+)""", manifest, re.MULTILINE)
    return match.group(1) if match else None


# -- projections -----------------------------------------------------------------------------


def _overview_dto(rows: tuple[MemberOverview, ...]) -> dict[str, Any]:
    counts = dict.fromkeys(OVERVIEW_STATUSES, 0)
    for row in rows:
        if row.name != COORDINATOR_NAME:
            counts[row.status] += 1
    return {"members": _json_ready(rows), "counts": counts}


def _project(
    snapshot: SwarmSnapshot, *, now: int, stall_minutes: int
) -> tuple[tuple[MemberOverview, ...], StallInfo]:
    rows = derive_overview(snapshot, now=now, stall_minutes=stall_minutes)
    return rows, detect_stall(snapshot, now=now, stall_minutes=stall_minutes, overview=rows)


def _swarm_dto(snapshot: SwarmSnapshot) -> dict[str, Any]:
    swarm = _json_ready(snapshot.swarm)
    swarm.pop("plan", None)
    return cast(dict[str, Any], swarm)


def _session_ended(ctx: ApiContext, session_id: str) -> bool | None:
    """Whether Hermes recorded the session's end: fail-open, so no reader, a failure or an answer
    that is not a bool all mean unknown (None)."""
    reader = ctx.session_end_reader
    if reader is None:
        return None
    try:
        ended = reader(session_id)
    except Exception:
        return None
    return ended if isinstance(ended, bool) else None


def _lead_ended(ctx: ApiContext, snapshot: SwarmSnapshot, stall: StallInfo) -> bool | None:
    """True only for a stalled active Swarm with no open Run outside the Lead whose stored Lead
    session Hermes recorded as ended; None when that lookup was not possible. Only stalled active
    Swarms are looked up, and a session Hermes reopens reads as not ended again."""
    if snapshot.swarm.state != "active" or not stall.stalled:
        return False
    if any(run.ended_at is None and run.member != COORDINATOR_NAME for run in snapshot.runs):
        return False
    return _session_ended(ctx, snapshot.swarm.lead_session_id)


def _stall_episode(snapshot: SwarmSnapshot, stall: StallInfo) -> str | None:
    """A short opaque key for one Stall episode: its last activity, newest Member Run, reason and
    evidence post. A Run start ends any Stall without being activity, so the newest Run ID tells a
    later Stall apart. Idle time, Cursors and other writes leave it unchanged; None when not stalled."""
    if not stall.stalled:
        return None
    newest_run = max((run.id for run in snapshot.runs), default=None)
    raw = json.dumps(
        [stall.last_activity_at, newest_run, stall.reason, stall.evidence_seq], separators=(",", ":")
    )
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


def _swarm_summary(
    ctx: ApiContext, snapshot: SwarmSnapshot, *, now: int, stall_minutes: int
) -> dict[str, Any]:
    rows, stall = _project(snapshot, now=now, stall_minutes=stall_minutes)
    workers = [row for row in rows if row.name != COORDINATOR_NAME]
    swarm = snapshot.swarm
    return {
        "id": swarm.id,
        "title": swarm.title,
        "state": swarm.state,
        "head_seq": swarm.head_seq,
        "rev": swarm.rev,
        "running_count": sum(1 for row in workers if row.run_state == "running"),
        "member_count": len(workers),
        "stalled": stall.stalled,
        "reason": stall.reason,
        "next_actor": stall.next_actor,
        "needs_you": stall.needs_you,
        "stall_episode": _stall_episode(snapshot, stall),
        "lead_ended": _lead_ended(ctx, snapshot, stall),
        "needs_attention": sum(1 for row in workers if row.status == "needs_attention"),
        "created_at": swarm.created_at,
        "updated_at": swarm.updated_at,
        "closed_at": swarm.closed_at,
    }


# -- query parsing ---------------------------------------------------------------------------


def _int_param(query: Query, name: str, *, minimum: int, maximum: int | None = None) -> int | None:
    raw = query.get(name)
    if raw is None or raw == "":
        return None
    try:
        value = int(raw)
    except ValueError:
        raise _HttpError(400, "bad_request", f"{name} must be an integer") from None
    if value < minimum or (maximum is not None and value > maximum):
        upper = f" and <= {maximum}" if maximum is not None else ""
        raise _HttpError(400, "bad_request", f"{name} must be >= {minimum}{upper}")
    return value


def _state_param(query: Query) -> SwarmState | None:
    raw = query.get("state") or "all"
    if raw == "all":
        return None
    if raw not in ("active", "closed", "abandoned"):
        raise _HttpError(400, "bad_request", "state must be one of active, closed, abandoned, all")
    return cast(SwarmState, raw)


# -- routes ----------------------------------------------------------------------------------


def _db(ctx: ApiContext) -> SwarmDB | None:
    """The database, or None when it does not exist yet (reads never create it)."""
    db = SwarmDB(ctx.db_path, journal_policy=ctx.journal_policy)
    return db if db.exists() else None


def _not_found(swarm_id: str) -> _HttpError:
    return _HttpError(404, "not_found", f"Swarm {swarm_id!r} not found")


def _existing_db(ctx: ApiContext, swarm_id: str) -> SwarmDB:
    db = _db(ctx)
    if db is None:
        raise _not_found(swarm_id)
    return db


def _health(ctx: ApiContext, query: Query) -> dict[str, Any]:
    _ = query
    health = SwarmDB(ctx.db_path).inspect_health()
    raw_config = _read_config(ctx)
    config = config_diagnostics(raw_config)
    if raw_config is None:
        effective: str | None = None
        avail: bool | None = None
        reason: str | None = None
        message: str | None = None
        default_route: str | None = None
        model_routes: bool | None = None
        values: Mapping[str, str | None] | None = None
    else:
        route = resolve_member_route(
            config["member_models"],
            _section(raw_config, "delegation"),
            _configured_lead_model(raw_config),
        )
        effective = route.effective_mode
        avail = route.available
        reason = route.reason
        message = route.warning or route.info
        default_route = route.default_route
        model_routes = route.backend == "model_map"
        values = route.values
    unconfirmed = 0
    if health.active_swarms > 0:
        db_conn = _db(ctx)
        if db_conn is not None:
            now = int(ctx.clock())
            stall_minutes = int(config["stall_minutes"])
            for snapshot in read_snapshots(db_conn, state="active", limit=LIST_LIMIT):
                unconfirmed += sum(
                    1
                    for row in derive_overview(snapshot, now=now, stall_minutes=stall_minutes)
                    if row.rule == "run_unconfirmed"
                )
            if health.user_version != SCHEMA_VERSION:
                health = db_conn.inspect_health()
    db = _json_ready(health)
    db.pop("path", None)
    return {
        "ok": True,
        "plugin": PLUGIN_NAME,
        "version": _plugin_version(),
        "db": db,
        "config": config,
        "unconfirmed_runs": unconfirmed,
        "member_models_effective": effective,
        "member_models_available": avail,
        "member_models_reason": reason,
        "member_models_message": message,
        "default_route": default_route,
        "model_routes": model_routes,
        "member_models_values": dict(values) if values is not None else None,
    }


def _list_swarms(ctx: ApiContext, query: Query) -> dict[str, Any]:
    state = _state_param(query)
    db = _db(ctx)
    snapshots = read_snapshots(db, state=state, limit=LIST_LIMIT) if db is not None else ()
    now = int(ctx.clock())
    stall_minutes = config_diagnostics(_read_config(ctx))["stall_minutes"]
    summaries = [_swarm_summary(ctx, s, now=now, stall_minutes=stall_minutes) for s in snapshots]
    fingerprint = json.dumps(
        [
            state,
            [
                [s["id"], s["rev"], s["stalled"], s["needs_attention"], s["lead_ended"], s["stall_episode"]]
                for s in summaries
            ],
        ],
        separators=(",", ":"),
    )
    token = hashlib.sha256(fingerprint.encode("utf-8")).hexdigest()[:16]
    if query.get("rev") == token:
        return {"rev": token, "unchanged": True}
    return {"rev": token, "unchanged": False, "state": state or "all", "swarms": summaries}


def _swarm_detail(ctx: ApiContext, query: Query, swarm_id: str) -> dict[str, Any]:
    rev = _int_param(query, "rev", minimum=0)
    since = _int_param(query, "since", minimum=0)
    tail_param = _int_param(query, "tail", minimum=0)
    tail = MAX_TAIL if tail_param is None else min(tail_param, MAX_TAIL)
    db = _existing_db(ctx, swarm_id)
    snapshot = read_snapshot(db, swarm_id, tail=tail, since=since, include_audit=True)
    if snapshot is None:
        raise _not_found(swarm_id)
    now = int(ctx.clock())
    raw_config = _read_config(ctx)
    config = config_diagnostics(raw_config)
    stall_minutes = config["stall_minutes"]
    rows, stall = _project(snapshot, now=now, stall_minutes=stall_minutes)
    swarm = snapshot.swarm
    head = {"id": swarm_id, "rev": swarm.rev}
    derived = {
        "overview": _overview_dto(rows),
        "stall": _json_ready(stall),
        "stall_episode": _stall_episode(snapshot, stall),
        "lead_ended": _lead_ended(ctx, snapshot, stall),
    }
    # Unchanged only when the client has every post too, so a capped delta can always page on.
    if rev == swarm.rev and (since is None or since >= swarm.head_seq):
        return {**head, "unchanged": True, **derived}
    if since is not None and since > swarm.head_seq:
        # The client is ahead of this Board: resend the full newest window.
        return _swarm_detail(ctx, {"tail": str(tail)}, swarm_id)
    # Full and delta carry the same roster, Plan, and Runs; only the message window differs:
    # delta = posts after `since`, oldest first; full = the newest `tail` posts.
    runs = _detail_runs(snapshot)
    members = _detail_members(snapshot, raw_config, config)
    return {
        **head,
        "unchanged": False,
        "mode": "full" if since is None else "delta",
        "head_seq": swarm.head_seq,
        "swarm": _swarm_dto(snapshot),
        "plan": _json_ready(swarm.plan),
        **derived,
        "members": members,
        "runs": runs,
        "messages": _json_ready(snapshot.messages),
        "has_more": snapshot.has_more,
    }


def _swarm_messages(ctx: ApiContext, query: Query, swarm_id: str) -> dict[str, Any]:
    before_seq = _int_param(query, "before_seq", minimum=1)
    limit = _int_param(query, "limit", minimum=1, maximum=MAX_READ_LIMIT) or MAX_READ_LIMIT
    page = read_message_page(_existing_db(ctx, swarm_id), swarm_id, before_seq=before_seq, limit=limit)
    if page is None:
        raise _not_found(swarm_id)
    return {
        "id": swarm_id,
        "rev": page.swarm.rev,
        "head_seq": page.swarm.head_seq,
        "before_seq": before_seq,
        "limit": limit,
        "messages": _json_ready(page.messages),
        "has_more": page.has_more,
        "next_before_seq": page.messages[0].seq if page.has_more and page.messages else None,
    }


def _swarm_raw(ctx: ApiContext, query: Query, swarm_id: str) -> dict[str, Any]:
    _ = query
    snapshot = read_snapshot(_existing_db(ctx, swarm_id), swarm_id, tail=None, include_audit=True)
    if snapshot is None:
        raise _not_found(swarm_id)
    return {
        "id": swarm_id,
        "exported_at": int(ctx.clock()),
        "swarm": _swarm_dto(snapshot),
        "plan": _json_ready(snapshot.swarm.plan),
        "members": _json_ready(snapshot.members),
        "runs": _json_ready(snapshot.runs),
        "cursors": _json_ready(snapshot.cursors),
        "messages": _json_ready(snapshot.messages),
        "audit_events": _json_ready(snapshot.audit_events),
    }


def _activity(ctx: ApiContext, query: Query) -> dict[str, Any]:
    swarm_id = query.get("swarm_id") or None
    limit = _int_param(query, "limit", minimum=1, maximum=MAX_ACTIVITY_LIMIT) or DEFAULT_ACTIVITY_LIMIT
    db = _db(ctx)
    if db is None:
        if swarm_id is not None:
            raise _not_found(swarm_id)
        return {"swarm_id": None, "limit": limit, "events": []}
    board = SwarmBoard(db, clock=ctx.clock)
    if swarm_id is not None and board.get_swarm(swarm_id) is None:
        raise _not_found(swarm_id)
    events = board.list_audit_events(swarm_id=swarm_id, limit=limit, order="desc")
    return {"swarm_id": swarm_id, "limit": limit, "events": _json_ready(events)}


Handler = Callable[[ApiContext, Query], dict[str, Any]]
SwarmHandler = Callable[[ApiContext, Query, str], dict[str, Any]]

_STATIC_ROUTES: dict[tuple[str, ...], Handler] = {
    (): _health,
    ("health",): _health,
    ("swarms",): _list_swarms,
    ("activity",): _activity,
}
# /swarms/{id}[/<suffix>]
_SWARM_ROUTES: dict[str, SwarmHandler] = {
    "": _swarm_detail,
    "messages": _swarm_messages,
    "raw": _swarm_raw,
}


def _resolve(parts: tuple[str, ...]) -> Handler | None:
    static = _STATIC_ROUTES.get(parts)
    if static is not None:
        return static
    if len(parts) in (2, 3) and parts[0] == "swarms":
        swarm_handler = _SWARM_ROUTES.get(parts[2] if len(parts) == 3 else "")
        if swarm_handler is not None:
            swarm_id = parts[1]
            return lambda ctx, query: swarm_handler(ctx, query, swarm_id)
    return None


def dispatch(ctx: ApiContext, method: str, path: str, query: Query) -> ApiResponse:
    """Route one request. Only GET exists; every write method is 405."""
    if method.upper() not in ("GET", "HEAD"):
        return _error(405, "method_not_allowed", "The Swarm Board API is read-only")
    parts = tuple(p for p in path.split("/") if p)
    handler = _resolve(parts)
    if handler is None:
        return _error(404, "not_found", f"No route for /{'/'.join(parts)}")
    try:
        return ApiResponse(200, handler(ctx, query))
    except _HttpError as exc:
        return _error(exc.status, exc.code, exc.message)
    except NotFoundError as exc:
        return _error(404, "not_found", str(exc))
    except (SwarmBoardError, sqlite3.Error) as exc:
        return _error(503, "db_unavailable", f"{type(exc).__name__}: {exc}")


__all__ = ["ApiContext", "ApiResponse", "ConfigReader", "config_diagnostics", "dispatch"]
