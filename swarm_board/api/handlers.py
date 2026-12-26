"""HTTP handlers returning JSON-ready DTOs and status codes (pure stdlib).

Every route reads, except the one that records what the operator sends about Decisions (ADR 0010).
No route creates a missing database. Reads never mutate Swarm state; the one exception is that
the first access to an existing empty file or one below the current schema version initialises
or migrates it.

`dispatch` is the single entry point: the dashboard shim forwards every request here, so tests
exercise the full routing, validation, and DTO contract without FastAPI or Hermes.
"""

from __future__ import annotations

import base64
import dataclasses
import functools
import hashlib
import json
import re
import sqlite3
import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from functools import partial
from pathlib import Path
from typing import Any, cast

from ..core.board import (
    SwarmBoard,
    _latest_run_models_from_events,
    _latest_run_request_models_from_events,
    _settled_run_ids_from_events,
    has_run_to_wait_for,
    named_models,
)
from ..core.db import SCHEMA_VERSION, JournalPolicy, SwarmDB
from ..core.decisions import (
    CHECK_CHOICE,
    CONTEXT_CHOICE,
    MAX_NOTE_CHARS,
    AnswerItem,
    CheckItem,
    ContextItem,
    DecisionRecord,
    ImageFile,
    load_body,
    load_decision,
    load_decisions,
    load_image,
    require_number,
)
from ..core.job_options import settled_option
from ..core.kept_reads import KeptReads
from ..core.lead_activity import LeadActivity, current_activity
from ..core.live_file import folder_of
from ..core.member_models import DEFAULT_MODE, MODES, resolve_member_route, route_map
from ..core.models import (
    COORDINATOR_NAME,
    MAX_READ_LIMIT,
    ConflictError,
    MessageRecord,
    NotFoundError,
    SwarmBoardError,
    SwarmState,
    ThreadEventRecord,
    ValidationError,
)
from ..core.plan_state import derive_plan
from ..core.post_pictures import PostPicture, load_picture
from ..core.projection import (
    DEFAULT_STALL_MINUTES,
    OVERVIEW_STATUSES,
    MemberOverview,
    StallInfo,
    SwarmSnapshot,
    _read_transaction,
    confirmed_running,
    derive_overview,
    detect_stall,
    interrupted_members,
    last_actions,
    live_actions,
    read_message_page,
    read_open_swarm,
    read_snapshot,
    read_snapshots,
    silent_after_seconds,
    undelivered_failures,
)
from ..core.settings import on_by_default
from ..core.task_counts import counts_in_plan
from ..core.work_refs import (
    SwarmTexts,
    WorkRef,
    brief_refs,
    load_texts,
    located,
    member_refs,
    web_address,
)
from ..core.work_state import IssueFact, PullFact, WorkFact, settled
from ..host_start import host_start_reader
from ..pane_news import tell_panes
from .github import GitHubWord, ask_github
from .parts import SEPARATOR, changed_parts, detail_parts, token_of
from .repository import github_repository

PLUGIN_NAME = "swarm-board"
LIST_LIMIT = 100
MAX_TAIL = 200
MAX_ACTIVITY_LIMIT = 200
DEFAULT_ACTIVITY_LIMIT = 100
# For the reads that the pane polls. Enough for the two lists and, of three open Swarms, detail and Decisions.
_KEPT = KeptReads(limit=8, swarms=200)
LANGUAGES = ("auto", "en", "pt-BR")
_PLUGIN_ROOT = Path(__file__).resolve().parents[2]
_TRUE = frozenset({"true", "1", "yes", "on"})
_FALSE = frozenset({"false", "0", "no", "off", ""})

ConfigReader = Callable[[], Mapping[str, Any] | None]
# Given a Hermes session ID: True when Hermes recorded the session's end, False when it is open,
# None when unknown (no such session). It may raise; a failure also means unknown.
SessionEndReader = Callable[[str], bool | None]
# Given a Hermes session ID: the git root Hermes recorded for it, or None. It may raise; that means None.
SessionRootReader = Callable[[str], str | None]
# Given Hermes session IDs: their titles, None for a session without one or that Hermes does not know.
# It may raise; a failure means no titles. A title is the operator's private text: it goes into the
# answer for the pane, and never into a post, the plugin's store or a log.
SessionTitlesReader = Callable[[Sequence[str]], Mapping[str, str | None]]
Query = Mapping[str, str | None]


def _no_config() -> Mapping[str, Any] | None:
    return None


@dataclass(frozen=True, slots=True)
class ApiContext:
    """Per-request dependencies: where the database lives, how to read config, what time it is,
    the journal-mode policy for a write, or a read that has to initialise the database (Hermes:
    plugin_db), how to look up, read-only, whether Hermes recorded a session's end, in which git root
    it ran and the titles of sessions, and which GitHub repository such a root belongs to."""

    db_path: Path
    config_reader: ConfigReader = _no_config
    clock: Callable[[], float] = time.time
    journal_policy: JournalPolicy | None = None
    session_end_reader: SessionEndReader | None = None
    session_root_reader: SessionRootReader | None = None
    repository_reader: Callable[[str], str | None] = github_repository
    session_titles_reader: SessionTitlesReader | None = None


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


@functools.cache
def _field_names(kind: type) -> tuple[str, ...] | None:
    """The fields of the record type `kind`, or None when it is no record."""
    return tuple(f.name for f in dataclasses.fields(kind)) if dataclasses.is_dataclass(kind) else None


_PLAIN = frozenset({str, int, float, bool, type(None)})


def _json_ready(value: Any) -> Any:
    if value is None or isinstance(value, (str, int, float)):
        return value
    # What is plain needs no call of its own: a detail holds more than ten thousand such values.
    names = _field_names(value.__class__)
    if names is not None:
        pairs = zip(names, [getattr(value, name) for name in names], strict=True)
        return {k: v if v.__class__ in _PLAIN else _json_ready(v) for k, v in pairs}
    if value.__class__ is dict or isinstance(value, Mapping):
        return {str(k): v if v.__class__ in _PLAIN else _json_ready(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [v if v.__class__ in _PLAIN else _json_ready(v) for v in value]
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


def _run_rows(snapshot: SwarmSnapshot) -> list[dict[str, Any]]:
    """Every Run without its action kind, which only a working row of the Overview may show, and without
    what the engine alone waits for."""
    runs: list[dict[str, Any]] = _json_ready(snapshot.runs)
    for run in runs:
        del run["last_action_kind"], run["awaits_stop"]
    return runs


def _detail_runs(snapshot: SwarmSnapshot) -> list[dict[str, Any]]:
    reported_models = _latest_run_models_from_events(snapshot.audit_events)
    request_models = _latest_run_request_models_from_events(snapshot.audit_events)
    names = named_models((event.action, event.detail) for event in snapshot.audit_events)
    settled_ids = _settled_run_ids_from_events(snapshot.audit_events)
    runs = _run_rows(snapshot)
    for run in runs:
        run_id = int(run["id"])
        run["route_settled"] = (run["requested_option"] is not None) or (run_id in settled_ids)
        model_info = reported_models.get(run_id) or request_models.get(run_id)
        run["model"] = model_info.model if model_info is not None else None
        run["provider"] = model_info.provider if model_info is not None else None
        run["reasoning_effort"] = model_info.reasoning_effort if model_info is not None else None
        if run_id in names:
            run["models"] = names[run_id]  # by who gave the name, which `model` does not say
    return runs


def _detail_members(
    snapshot: SwarmSnapshot,
    raw_config: Mapping[str, Any] | None,
    config: Mapping[str, Any],
) -> list[dict[str, Any]]:
    members: list[dict[str, Any]] = _json_ready(snapshot.members)
    routes = route_map(_section(raw_config, "delegation"))
    lead_model = None if raw_config is None else _configured_lead_model(raw_config)
    for member in members:
        name = str(member["name"])
        if member["manager"] is None:
            del member["manager"]  # the Lead leads it, as in the answer of older handlers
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
                config["member_models"],
                routes,
                lead_model,
                settled_option(routes, member["option_hint"]),
                member=name,
            ).option
        )
        dispatch_rec = snapshot.dispatches.get(name)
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


def _with_board_facts(snapshot: SwarmSnapshot, members: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [
        {
            **m,
            "brief_title": snapshot.brief_titles.get(m["brief_seq"]),
            "post_count": snapshot.post_counts.get(m["name"], 0),
            # Only who asked has it, so the row of any other Member is that of older handlers.
            **({"advice": _json_ready(snapshot.advice[m["name"]])} if m["name"] in snapshot.advice else {}),
        }
        for m in members
    ]


def _group_rows(snapshot: SwarmSnapshot) -> dict[str, Any]:
    """The Groups with their titles, each Member once. No word of them while each has one Member: then the
    roster says it all."""
    if all(len(group.members) == 1 for group in snapshot.groups):
        return {}
    return {"member_groups": _json_ready(snapshot.groups)}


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
    members: list[dict[str, Any]] = _json_ready(rows)
    for member in members:
        del member["done_ends_running"]
        if member["acting"] == COORDINATOR_NAME:
            del member["acting"]  # the pane has the Lead for a row without it
    return {"members": members, "counts": counts}


def _add_last_actions(
    overview: dict[str, Any], snapshot: SwarmSnapshot, rows: tuple[MemberOverview, ...]
) -> None:
    """Say that the setting is on, and give each working row its last action."""
    overview["actions"] = True
    actions = last_actions(snapshot, rows)
    for member in overview["members"]:
        if (action := actions.get(member["name"])) is not None:
            member["last_action"] = _json_ready(action)


def _live_actions_dto(
    ctx: ApiContext, snapshot: SwarmSnapshot, rows: tuple[MemberOverview, ...], now: int
) -> dict[str, Any]:
    """What the Members with an open Run do now, beside the rows: it changes each second, and they do not."""
    actions = live_actions(snapshot, rows, folder_of(ctx.db_path), now=now)
    return {"live_actions": actions} if actions else {}


def _add_failure_kinds(overview: dict[str, Any], snapshot: SwarmSnapshot) -> None:
    kinds = undelivered_failures(snapshot)
    for member in overview["members"]:
        if member["name"] in kinds:
            member["failure_kind"] = kinds[member["name"]]


def _add_silence(overview: dict[str, Any], stall: StallInfo) -> None:
    """Give the row of each silent Member the time that its mark stands for."""
    for member in overview["members"]:
        if member["state_reason"] == "silent_run":
            member["silent_after_seconds"] = silent_after_seconds(stall.threshold_seconds)


def _project(
    snapshot: SwarmSnapshot, *, now: int, stall_minutes: int
) -> tuple[tuple[MemberOverview, ...], StallInfo]:
    rows = derive_overview(snapshot, now=now, stall_minutes=stall_minutes)
    stall = detect_stall(snapshot, now=now, stall_minutes=stall_minutes, overview=rows)
    # While the Lead has its turn, or waits in a form that says so itself, the Stall asks for no message.
    activity = _lead_activity(snapshot)
    if stall.needs_you and activity is not None and activity.state != "idle":
        stall = replace(stall, needs_you=False)
    return rows, stall


def _lead_activity(snapshot: SwarmSnapshot) -> LeadActivity | None:
    record = snapshot.lead_record
    return current_activity(record, snapshot.host_started_at) if record is not None else None


def _lead_activity_dto(snapshot: SwarmSnapshot) -> dict[str, Any]:
    """The key is only there when it is known, so the other answers are those of older handlers."""
    activity = _lead_activity(snapshot)
    return {} if activity is None else {"lead_activity": _json_ready(activity)}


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


def _session_titles(ctx: ApiContext, session_ids: Sequence[str]) -> dict[str, str]:
    """The title of each session that has one, in one question: fail-open, as `_session_ended`."""
    reader = ctx.session_titles_reader
    if reader is None or not session_ids:
        return {}
    try:
        titles = dict(reader(session_ids))
    except Exception:
        return {}
    return {key: title for key, title in titles.items() if isinstance(title, str) and title.strip()}


def _lead_ended(ctx: ApiContext, snapshot: SwarmSnapshot, stall: StallInfo) -> bool | None:
    """True only for a stalled active Swarm with no Run to wait for whose stored Lead session
    Hermes recorded as ended; None when that lookup was not possible. Only stalled active
    Swarms are looked up, and a session Hermes reopens reads as not ended again."""
    if snapshot.swarm.state != "active" or not stall.stalled:
        return False
    if has_run_to_wait_for(snapshot.runs, snapshot.members):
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


def _event_times(events: Sequence[ThreadEventRecord]) -> dict[str, Any] | None:
    if not events:
        return None
    start = next((event.at for event in events if event.kind == "start"), None)
    end = next((event.at for event in reversed(events) if event.kind == "end"), None)
    return {
        "start": start,
        "end": end,
        "reopened": any(event.kind == "reopen" for event in events),
    }


def _thread_times(snapshot: SwarmSnapshot) -> dict[str, Any]:
    """Times per current Plan thread/task identity: first start, last end and reopened flag."""
    derived = derive_plan(snapshot.swarm.plan)
    thread_rows = {row.position: row for row in snapshot.plan_keys if row.task_key == ""}
    task_rows = {(row.thread_key, row.position): row for row in snapshot.plan_keys if row.task_key != ""}
    events_by_key: dict[tuple[str, str], list[ThreadEventRecord]] = {}
    for event in snapshot.thread_events:
        events_by_key.setdefault((event.thread_key, event.task_key), []).append(event)

    result: dict[str, Any] = {}
    for thread in derived:
        if not thread.included or thread.identity is None:
            continue
        if not thread.has_derived_state:
            result[thread.identity] = None
            continue
        tasks_times: dict[str, Any] = {}
        thread_row = thread_rows.get(thread.position)
        thread_key = thread_row.thread_key if thread_row is not None else None
        for task in thread.tasks:
            if not task.included or task.identity is None:
                continue
            task_row = task_rows.get((thread_key, task.position)) if thread_key is not None else None
            events = (
                events_by_key.get((thread_key, task_row.task_key), [])
                if thread_key is not None and task_row is not None
                else []
            )
            tasks_times[task.identity] = _event_times(events)
        thread_value = (
            _event_times(events_by_key.get((thread_key, ""), [])) if thread_key is not None else None
        )
        if thread_value is None and all(value is None for value in tasks_times.values()):
            result[thread.identity] = None
        else:
            base = (
                thread_value if thread_value is not None else {"start": None, "end": None, "reopened": False}
            )
            result[thread.identity] = {**base, "tasks": tasks_times}
    return result


def _swarm_summary(
    ctx: ApiContext, snapshot: SwarmSnapshot, *, now: int, stall_minutes: int
) -> dict[str, Any]:
    rows, stall = _project(snapshot, now=now, stall_minutes=stall_minutes)
    workers = [row for row in rows if row.name != COORDINATOR_NAME]
    swarm = snapshot.swarm
    interrupted = len(interrupted_members(rows))
    # Both counts speak for the Lead, so a step that a manager takes now is in none of them.
    managed = {r.name for r in workers if r.acting != COORDINATOR_NAME and r.next_actor in (None, r.acting)}
    return {
        "id": swarm.id,
        "title": swarm.title,
        "state": swarm.state,
        "lead_session_id": swarm.lead_session_id,
        "head_seq": swarm.head_seq,
        "rev": swarm.rev,
        "running_count": sum(1 for row in workers if confirmed_running(row)),
        "member_count": len(workers),
        "stalled": stall.stalled,
        "reason": stall.reason,
        "next_actor": stall.next_actor,
        "needs_you": stall.needs_you,
        "stall_episode": _stall_episode(snapshot, stall),
        "lead_ended": _lead_ended(ctx, snapshot, stall),
        "open_decisions": snapshot.open_decisions,
        "needs_attention": sum(
            1 for row in workers if row.status == "needs_attention" and row.name not in managed
        ),
        "failed_members": len(undelivered_failures(snapshot).keys() - managed),
        "created_at": swarm.created_at,
        "updated_at": swarm.updated_at,
        "closed_at": swarm.closed_at,
        **({"interrupted_count": interrupted} if interrupted else {}),
        **_lead_activity_dto(snapshot),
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


def _held_tokens(query: Query) -> list[str] | None:
    """The tokens of the parts that the client holds; None for one without parts, as an older pane."""
    named = query.get("parts")
    return None if named is None else named.split(SEPARATOR)


def _state_param(query: Query) -> SwarmState | None:
    raw = query.get("state") or "all"
    if raw == "all":
        return None
    if raw not in ("active", "closed", "abandoned"):
        raise _HttpError(400, "bad_request", "state must be one of active, closed, abandoned, all")
    return cast(SwarmState, raw)


# As a pane writes it. It is kept with what was read, so a client cannot make it long.
_ROUND = re.compile(r"[a-z0-9]{0,8}\.[0-9]{1,12}")


def _round_param(query: Query) -> str | None:
    """The poll that a request belongs to; what no pane writes counts as none."""
    raw = query.get("round")
    return raw if raw is not None and _ROUND.fullmatch(raw) else None


# -- routes ----------------------------------------------------------------------------------


def _db(ctx: ApiContext) -> SwarmDB | None:
    """The database, or None when it does not exist yet (reads never create it)."""
    db = SwarmDB(
        ctx.db_path,
        journal_policy=ctx.journal_policy,
        host_start=host_start_reader(ctx.db_path),
        on_commit=tell_panes,
    )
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
            for snapshot in read_snapshots(db_conn, state="active", limit=LIST_LIMIT, kept=_KEPT):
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
        # Tells the pane that `GET /swarms/{id}` takes `parts`; an older engine would ignore them.
        "detail_parts": True,
    }


def _list_swarms(ctx: ApiContext, query: Query) -> dict[str, Any]:
    state = _state_param(query)
    db = _db(ctx)
    asked = _round_param(query)
    snapshots = (
        read_snapshots(db, state=state, limit=LIST_LIMIT, kept=_KEPT, round_id=asked)
        if db is not None
        else ()
    )
    now = int(ctx.clock())
    raw_config = _read_config(ctx)
    stall_minutes = config_diagnostics(raw_config)["stall_minutes"]
    # Only when they are off, so the usual answer and its token are those of older handlers. A pane holds
    # posts that it read under the setting of then, and this is how it learns to read them again.
    pictures = {} if _shows_pictures(raw_config) else {"work_pictures": False}
    titles = _session_titles(ctx, list(dict.fromkeys(s.swarm.lead_session_id for s in snapshots)))
    summaries = [
        {
            **_swarm_summary(ctx, s, now=now, stall_minutes=stall_minutes),
            "lead_session_title": titles.get(s.swarm.lead_session_id),
        }
        for s in snapshots
    ]
    fingerprint = json.dumps(
        [
            state,
            [
                [
                    s["id"],
                    s["rev"],
                    s["stalled"],
                    s["needs_attention"],
                    s["lead_ended"],
                    s["stall_episode"],
                    s["needs_you"],
                    # Each only when there is one, so without them the token is that of older handlers.
                    *([s["lead_session_title"]] if s["lead_session_title"] else []),
                    *([s["failed_members"]] if s["failed_members"] else []),
                    # A restart writes nothing, so no other value here says that these stopped running.
                    *([s["interrupted_count"]] if "interrupted_count" in s else []),
                    # A turn moves no revision either.
                    *([s["lead_activity"]] if "lead_activity" in s else []),
                ]
                for s in summaries
            ],
            *pictures,
        ],
        separators=(",", ":"),
    )
    token = hashlib.sha256(fingerprint.encode("utf-8")).hexdigest()[:16]
    if query.get("rev") == token:
        return {"rev": token, "unchanged": True}
    return {"rev": token, "unchanged": False, "state": state or "all", "swarms": summaries, **pictures}


def _shows_pictures(raw: Mapping[str, Any] | None) -> bool:
    settings = _section(raw, "plugins", "entries", PLUGIN_NAME, "settings")
    return on_by_default(settings.get("work_pictures"))


def _post_dtos(posts: Sequence[MessageRecord], pictures: Sequence[PostPicture]) -> list[dict[str, Any]]:
    """The posts, each with the caption of its picture under `picture`. A post without one has no such key."""
    captions = {picture.seq: picture.caption for picture in pictures}
    rows: list[dict[str, Any]] = _json_ready(posts)
    for row in rows:
        if row["seq"] in captions:
            row["picture"] = captions[row["seq"]]
    return rows


def _swarm_detail(ctx: ApiContext, query: Query, swarm_id: str) -> dict[str, Any]:
    rev = _int_param(query, "rev", minimum=0)
    since = _int_param(query, "since", minimum=0)
    tail_param = _int_param(query, "tail", minimum=0)
    tail = MAX_TAIL if tail_param is None else min(tail_param, MAX_TAIL)
    held = _held_tokens(query)
    db = _existing_db(ctx, swarm_id)
    raw_config = _read_config(ctx)
    snapshot = read_open_swarm(
        db,
        swarm_id,
        _KEPT,
        tail=tail,
        since=since,
        include_pictures=_shows_pictures(raw_config),
        round_id=_round_param(query),
    )
    if snapshot is None:
        raise _not_found(swarm_id)
    now = int(ctx.clock())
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
        "open_decisions": snapshot.open_decisions,
        **_lead_activity_dto(snapshot),
    }
    _add_failure_kinds(derived["overview"], snapshot)
    _add_silence(derived["overview"], stall)
    settings = _section(raw_config, "plugins", "entries", PLUGIN_NAME, "settings")
    if on_by_default(settings.get("show_last_action")):
        _add_last_actions(derived["overview"], snapshot, rows)
        derived.update(_live_actions_dto(ctx, snapshot, rows, now))
    # Unchanged only when the client has every post too, so a capped delta can always page on.
    same_rev = rev == swarm.rev and (since is None or since >= swarm.head_seq)
    if same_rev and held is None:
        return {**head, "unchanged": True, **derived}
    is_ahead = since is not None and since > swarm.head_seq
    # After a restore the revision can be the one that the client knows, so with parts either one tells.
    went_back = held is not None and (is_ahead or (rev is not None and rev > swarm.rev))
    if went_back or (is_ahead and not same_rev):
        # The client is ahead of this Board: resend the full newest window.
        again = {"tail": str(tail), "parts": None if held is None else "", "round": query.get("round")}
        return _swarm_detail(ctx, again, swarm_id)
    # Full and delta carry the same roster, Plan, and Runs; only the message window differs:
    # delta = posts after `since`, oldest first; full = the newest `tail` posts.
    runs = _detail_runs(snapshot)
    members = _with_board_facts(snapshot, _detail_members(snapshot, raw_config, config))
    sections = {
        "plan": _json_ready(swarm.plan),
        **derived,
        "thread_times": _thread_times(snapshot),
        "verdicts": _json_ready(snapshot.verdicts),
        "members": members,
        "runs": runs,
        **_group_rows(snapshot),
    }
    if counts := counts_in_plan(swarm.plan, snapshot.plan_keys, snapshot.task_counts):
        sections["task_counts"] = counts
    if snapshot.pictures:
        kept = [picture for picture in snapshot.pictures if picture.kept]
        sections["pictures"] = [{"seq": p.seq, "caption": p.caption, "at": p.at} for p in kept]
    if held is not None:
        parts = detail_parts(swarm_id, sections)
        del derived["overview"]
        if same_rev and held == list(parts):
            return {**head, "unchanged": True, **derived}
        sections = {**derived, "parts": changed_parts(parts, held)}
    return {
        **head,
        "unchanged": False,
        "mode": "full" if since is None else "delta",
        "head_seq": swarm.head_seq,
        "swarm": _swarm_dto(snapshot),
        **sections,
        "messages": _post_dtos(snapshot.messages, snapshot.pictures),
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
        "messages": _post_dtos(page.messages, page.pictures if _shows_pictures(_read_config(ctx)) else ()),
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
        "runs": _run_rows(snapshot),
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
    events = _json_ready(board.list_audit_events(swarm_id=swarm_id, limit=limit, order="desc"))
    for event in events:
        if event["action"] == "run_start":
            event["detail"].pop("process", None)  # a random name that tells an operator nothing
    return {"swarm_id": swarm_id, "limit": limit, "events": events}


def _decision_dto(record: DecisionRecord, lead_cursor: int) -> dict[str, Any]:
    decision = cast(dict[str, Any], _json_ready(record))
    del decision["swarm_id"]
    if not record.images:
        del decision["images"]  # only a Decision that has images names them
    if record.subject is None:
        del decision["subject"]  # nor a subject
    request = decision.pop("context")
    if record.context is not None:
        del request["batch"], request["earlier"]
        decision["context"] = {**request, "lead_read": lead_cursor >= record.context.seq}
    check = decision.pop("check")
    if record.check is not None:
        del check["batch"], check["earlier"]
        decision["check"] = {**check, "lead_read": lead_cursor >= record.check.seq}
    return {
        **decision,
        "id": f"D{record.n}",
        "lead_read": record.answer_seq is not None and lead_cursor >= record.answer_seq,
    }


@dataclass(frozen=True, slots=True)
class _DecisionsRead:
    """The Decisions of a Swarm at one revision; without `records` when the reader knew that revision."""

    rev: int
    lead_session_id: str
    state: str
    lead_cursor: int
    records: tuple[DecisionRecord, ...] | None


def _load_swarm_decisions(
    conn: sqlite3.Connection, *, swarm_id: str, known_rev: int | None
) -> _DecisionsRead:
    with _read_transaction(conn):
        swarm = conn.execute(
            "SELECT s.rev, s.lead_session_id, s.state, COALESCE(c.last_read_seq, 0) AS lead_cursor "
            "FROM swarms s LEFT JOIN cursors c ON c.swarm_id = s.id AND c.member = ? WHERE s.id = ?",
            (COORDINATOR_NAME, swarm_id),
        ).fetchone()
        if swarm is None:
            raise _not_found(swarm_id)
        # A Cursor move raises the Swarm revision too, so `unchanged` never hides a new `lead_read`.
        records = None if known_rev == swarm["rev"] else tuple(load_decisions(conn, swarm_id))
        return _DecisionsRead(**dict(swarm), records=records)


def _swarm_decisions(ctx: ApiContext, query: Query, swarm_id: str) -> dict[str, Any]:
    rev = _int_param(query, "rev", minimum=0)
    db = _existing_db(ctx, swarm_id)
    load = partial(_load_swarm_decisions, swarm_id=swarm_id)
    found = _KEPT.find(db, load)
    if found is None or (found.records is None and found.rev != rev):
        new, stamp = db.read_stamped(partial(load, known_rev=rev))
        _KEPT.keep(db, load, stamp, new)
        found = new
    head = {"swarm_id": swarm_id, "rev": found.rev}
    if rev == found.rev or found.records is None:
        return {**head, "unchanged": True}
    body = {
        "lead_session_id": found.lead_session_id,
        "state": found.state,
        "note_max_chars": MAX_NOTE_CHARS,  # a pane takes 500 when the engine does not say
        "decisions": [_decision_dto(record, found.lead_cursor) for record in found.records],
    }
    known = query.get("token")  # None for a client that does not know it, as an older pane
    if known is None:
        return {**head, **body}
    # Any write raises the revision, so the token says whether these Decisions are still the ones known.
    token = token_of(swarm_id, body)
    return {**head, "unchanged": True} if known == token else {**head, "token": token, **body}


def _decision_details(ctx: ApiContext, swarm_id: str, raw_n: str) -> dict[str, Any]:
    n = require_number(_int_param({"n": raw_n}, "n", minimum=1) or 0)

    def _read(conn: sqlite3.Connection) -> dict[str, Any]:
        with _read_transaction(conn):
            record = load_decision(conn, swarm_id, n)
            return {"n": n, "rev": record.rev, "markdown": load_body(conn, swarm_id, n)[1]}

    return _existing_db(ctx, swarm_id).read(_read)


def _base64(image: ImageFile) -> str:
    return base64.b64encode(image.data).decode("ascii")


def _decision_image(ctx: ApiContext, swarm_id: str, raw_n: str, raw_k: str) -> dict[str, Any]:
    """One stored image, in base64: the Desktop's plugin REST call parses every answer as JSON."""
    numbers = {"n": raw_n, "k": raw_k}
    n, k = (_int_param(numbers, name, minimum=1, maximum=2**63 - 1) or 0 for name in numbers)

    def _read(conn: sqlite3.Connection) -> dict[str, Any]:
        with _read_transaction(conn):
            rev = load_decision(conn, swarm_id, n).rev
            image = load_image(conn, swarm_id, n, k)
        return {"n": n, "rev": rev, "k": k, "mime": image.mime, "data": _base64(image)}

    return _existing_db(ctx, swarm_id).read(_read)


def _post_picture(ctx: ApiContext, swarm_id: str, raw_seq: str) -> dict[str, Any]:
    """The picture of one post, in base64 as the image of a Decision is."""
    seq = _int_param({"seq": raw_seq}, "seq", minimum=1, maximum=2**63 - 1) or 0
    if not _shows_pictures(_read_config(ctx)):
        raise _HttpError(404, "not_found", "Pictures on posts are turned off")
    picture = _existing_db(ctx, swarm_id).read(lambda conn: load_picture(conn, swarm_id, seq))
    return {"seq": seq, "mime": picture.mime, "data": _base64(picture)}


def _shows_work_links(raw: Mapping[str, Any] | None) -> bool:
    settings = _section(raw, "plugins", "entries", PLUGIN_NAME, "settings")
    return settings.get("show_work_links") is not False


def _work_repository(ctx: ApiContext, sessions: Sequence[str | None]) -> str | None:
    """The GitHub repository of the bare numbers of a Swarm: the one of the git root that all `sessions` ran
    in. Fail-open: a session or a root that says nothing means no repository, never an error."""
    reader = ctx.session_root_reader
    if reader is None or None in sessions:
        return None
    try:
        roots = {reader(session) for session in sessions if session is not None}
        root = roots.pop() if len(roots) == 1 else None
        return ctx.repository_reader(root) if root else None
    except Exception:
        return None


def _work_dto(ref: WorkRef) -> dict[str, Any]:
    repo = cast(str, ref.repo)
    commit = ref.kind == "commit"
    return {
        "kind": ref.kind,
        "sha" if commit else "number": ref.value,
        "repo": repo,
        "url": web_address(ref.kind, ref.value, repo),
        "state": None,
        "title": None,
        # A post can name a commit before it is pushed, and then its address opens an error page.
        **({"confirmed": False} if commit else {}),
    }


def _work_fact_dto(fact: WorkFact) -> dict[str, Any]:
    """An item that GitHub answered about: the plain one, with more fields. Its address is built here too."""
    known = {"title": fact.title, "author": fact.author, "at": fact.at}
    if isinstance(fact, PullFact):
        plain = _work_dto(WorkRef("pull_request", fact.number, fact.repo))
        known |= {"head": fact.head, "base": fact.base}
        return {
            **plain,
            "state": fact.state,
            **known,
            "additions": fact.additions,
            "deletions": fact.deletions,
        }
    linked = fact.pulls[0] if fact.pulls else None
    known["pull_request"] = linked.number if linked is not None and linked.repo == fact.repo else None
    if isinstance(fact, IssueFact):
        return {**_work_dto(WorkRef("issue", fact.number, fact.repo)), "state": fact.state, **known}
    plain = _work_dto(WorkRef("commit", fact.sha, fact.repo))
    return {**plain, "state": "pushed", "confirmed": True, **known}


def _swarm_work(ctx: ApiContext, query: Query, swarm_id: str) -> dict[str, Any]:
    """The issues, pull requests and commits each Member worked on. With `github=1` GitHub is asked for their
    state, after the store is closed; what it answers goes into this answer and nowhere else."""
    asks = _int_param(query, "github", minimum=0, maximum=1) == 1
    enabled = _shows_work_links(_read_config(ctx))

    def _read(conn: sqlite3.Connection) -> tuple[int, SwarmTexts]:
        with _read_transaction(conn):
            swarm = conn.execute("SELECT rev FROM swarms WHERE id = ?", (swarm_id,)).fetchone()
            if swarm is None:
                raise _not_found(swarm_id)
            return swarm["rev"], load_texts(conn, swarm_id) if enabled else SwarmTexts((), ())

    rev, texts = _existing_db(ctx, swarm_id).read(_read)
    roster = [member.name for member in texts.members]
    work = {member.name: member_refs(member, roster=roster) for member in texts.members}
    bare = any(ref.repo is None for refs in work.values() for ref in refs)
    repository = _work_repository(ctx, texts.sessions) if bare else None
    placed = {name: located(refs, repository) for name, refs in work.items()}
    word: GitHubWord = "not_asked"
    items: Mapping[str, Sequence[WorkRef | WorkFact]] = placed
    if asks and enabled:
        newest_first = sorted(texts.members, key=lambda member: -member.joined_at)
        answer = ask_github([ref for member in newest_first for ref in placed[member.name]], repository)
        word = answer.word
        items = {
            member.name: settled(
                placed[member.name],
                answer.facts,
                brief=located(brief_refs(member), repository),
                role=member.role,
                joined_at=member.joined_at,
            )
            for member in texts.members
        }
    return {
        "id": swarm_id,
        "rev": rev,
        "enabled": enabled,
        "github": word,
        "members": {
            name: [_work_dto(item) if isinstance(item, WorkRef) else _work_fact_dto(item) for item in line]
            for name, line in items.items()
            if line
        },
    }


def _object(value: Any, name: str, keys: Sequence[str]) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise ValidationError(f"{name} must be an object")
    for key in value:
        if key not in keys:
            # repr: a key that is not valid UTF-8 text must still fit in the JSON answer.
            raise ValidationError(f"Unknown key {key!r} in {name}; allowed: {', '.join(keys)}")
    return value


def _answer_item(value: Any, index: int) -> AnswerItem:
    keys = ("n", "rev", "choice", "note")  # in AnswerItem's own order
    raw = _object(value, f"items[{index}]", keys)
    values: list[Any] = [raw.get(key) for key in keys]
    return AnswerItem(*values)


def _context_item(items: Any) -> ContextItem | None:
    """The request for context a Send carries, which is then its only item; None for a Send of answers."""
    if not isinstance(items, list):
        return None
    if not any(isinstance(item, dict) and item.get("choice") == CONTEXT_CHOICE for item in items):
        return None
    if len(items) != 1:
        raise ValidationError("A request for context must be the only item of its Send")
    raw = _object(items[0], "items[0]", ("n", "rev", "choice", "wants", "note"))
    values: list[Any] = [raw.get(key) for key in ("n", "rev", "wants", "note")]
    return ContextItem(*values)


def _check_items(items: Any) -> list[CheckItem] | None:
    """The Decisions a Send wants checked, when it is such a request; None for any other Send."""
    if not isinstance(items, list):
        return None
    checks = [isinstance(item, dict) and item.get("choice") == CHECK_CHOICE for item in items]
    if not any(checks):
        return None
    if not all(checks):
        raise ValidationError("A Send that asks for a check must hold nothing else")
    raw = [_object(item, f"items[{index}]", ("n", "rev", "choice")) for index, item in enumerate(items)]
    return [CheckItem(cast(int, item.get("n")), cast(int, item.get("rev"))) for item in raw]


def _answer_decisions(ctx: ApiContext, swarm_id: str, body: bytes) -> dict[str, Any]:
    """Record one Send: answers, one request for context, or one request to check some Decisions.

    The Board checks every value; this checks only the shape of the JSON.
    """
    try:
        payload = json.loads(body)
    except (ValueError, RecursionError):
        raise ValidationError("The body is not valid JSON") from None
    send = _object(payload, "body", ("batch", "items"))
    items, batch = send.get("items"), cast(str, send.get("batch"))
    request = _context_item(items)
    checks = _check_items(items) if request is None else None
    if request is None and checks is None and isinstance(items, list):
        items = [_answer_item(value, index) for index, value in enumerate(items)]
    board = SwarmBoard(_existing_db(ctx, swarm_id), clock=ctx.clock)
    if request is not None:
        result = board.request_context(swarm_id, batch, request)
    elif checks is not None:
        result = board.request_checks(swarm_id, batch, checks)
    else:
        result = board.answer_decisions(swarm_id, batch, cast(list[AnswerItem], items))
    return {
        "batch": result.batch,
        "answer_seq": result.answer_seq,
        "replayed": result.replayed,
        "results": _json_ready(result.outcomes),
    }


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
    "decisions": _swarm_decisions,
    "work": _swarm_work,
}


# What a caller got wrong. Any other error of the core or SQLite means the store is unavailable.
_REFUSALS: tuple[tuple[type[SwarmBoardError], int, str], ...] = (
    (ValidationError, 400, "bad_request"),
    (NotFoundError, 404, "not_found"),
    (ConflictError, 409, "conflict"),
)


def _resolve(parts: tuple[str, ...]) -> Handler | None:
    static = _STATIC_ROUTES.get(parts)
    if static is not None:
        return static
    if len(parts) in (2, 3) and parts[0] == "swarms":
        swarm_handler = _SWARM_ROUTES.get(parts[2] if len(parts) == 3 else "")
        if swarm_handler is not None:
            swarm_id = parts[1]
            return lambda ctx, query: swarm_handler(ctx, query, swarm_id)
    if len(parts) == 5 and (parts[0], parts[2], parts[4]) == ("swarms", "decisions", "details"):
        return lambda ctx, query: _decision_details(ctx, parts[1], parts[3])
    if len(parts) == 6 and (parts[0], parts[2], parts[4]) == ("swarms", "decisions", "images"):
        return lambda ctx, query: _decision_image(ctx, parts[1], parts[3], parts[5])
    if len(parts) == 4 and (parts[0], parts[2]) == ("swarms", "pictures"):
        return lambda ctx, query: _post_picture(ctx, parts[1], parts[3])
    return None


def _resolve_write(method: str, parts: tuple[str, ...], body: bytes) -> Handler | None:
    """The one write (ADR 0010): POST /swarms/{id}/decisions/answers."""
    if method == "POST" and len(parts) == 4 and (parts[0], *parts[2:]) == ("swarms", "decisions", "answers"):
        return lambda ctx, query: _answer_decisions(ctx, parts[1], body)
    return None


def dispatch(ctx: ApiContext, method: str, path: str, query: Query, body: bytes = b"") -> ApiResponse:
    """Route one request. `body` is optional because a router loaded before an update calls without it."""
    parts = tuple(p for p in path.split("/") if p)
    reads = method.upper() in ("GET", "HEAD")
    handler = _resolve(parts) if reads else _resolve_write(method.upper(), parts, body)
    if handler is None:
        if reads:
            return _error(404, "not_found", f"No route for /{'/'.join(parts)}")
        return _error(405, "method_not_allowed", "This route is read-only")
    try:
        return ApiResponse(200, handler(ctx, query))
    except _HttpError as exc:
        return _error(exc.status, exc.code, exc.message)
    except (SwarmBoardError, sqlite3.Error) as exc:
        for refusal, status, code in _REFUSALS:
            if isinstance(exc, refusal):
                return _error(status, code, str(exc))
        return _error(503, "db_unavailable", f"{type(exc).__name__}: {exc}")


__all__ = ["ApiContext", "ApiResponse", "ConfigReader", "config_diagnostics", "dispatch"]
