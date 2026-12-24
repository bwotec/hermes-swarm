"""The three Swarm Board tools: ``swarm_admin`` (Lead), ``swarm_post`` and ``swarm_read``."""

from __future__ import annotations

import json
import threading
import time
from collections import Counter, OrderedDict
from collections.abc import Callable, Mapping, Sequence
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from typing import Any, cast

from ..core import (
    COORDINATOR_NAME,
    DEFAULT_READ_LIMIT,
    MAX_POST_BYTES,
    MAX_READ_LIMIT,
    AuthorizationError,
    BusyTimeoutError,
    CheckinRequest,
    ConflictError,
    MemberRecord,
    MemberRole,
    MemberSpec,
    MessageDraft,
    MessageRecord,
    NotFoundError,
    ReadQuery,
    SwarmBoard,
    SwarmBoardError,
    SwarmRecord,
    SwarmSpec,
    ValidationError,
    WorkspacePolicy,
)
from ..core.db import JournalPolicy
from ..core.member_models import MemberRoute, resolve_member_route
from ..core.projection import derive_overview, detect_stall, read_snapshot
from ..core.verdicts import RejectRound
from ..core.write_sets import git_owner as write_set_git_owner
from .config import (
    PLUGIN_ID,
    SwarmSettings,
    _scope_key,
    read_presets_path,
    read_resolved_language,
    read_routing_config,
    read_settings,
    resolve_lead_model,
)
from .presets import MemberPreset, load_presets, merge_preset

TOOLSET = "swarm_board"

_MEMBER_ITEM: dict[str, Any] = {
    "type": "object",
    "properties": {
        "name": {"type": "string", "description": "Member handle, ^[a-z0-9][a-z0-9_-]{0,23}$"},
        "preset": {
            "type": "string",
            "description": (
                'A Member preset from swarm_admin(action="presets"): its role, option, '
                "workspace_policy, owned_paths and brief fill the fields left unset here; the Member "
                "takes the preset's name unless name is set"
            ),
        },
        "role": {"type": "string", "enum": ["worker", "verifier", "scout"]},
        "option": {"type": "string", "description": "Suggested delegate_task option route"},
        "workspace_policy": {"type": "string", "enum": ["inherit", "paths", "worktree"]},
        "owned_paths": {"type": "array", "items": {"type": "string"}},
        "brief": {"type": "string", "description": "Optional Board-safe public brief (max 4096 UTF-8 bytes)"},
    },
}
_PRESET_REF: dict[str, Any] = {
    "type": "string",
    "maxLength": 24,
    "description": "A Member preset name: the Member takes its name and definition",
}

_MEMBER_ITEMS: dict[str, Any] = {"anyOf": [_MEMBER_ITEM, _PRESET_REF]}


SWARM_ADMIN_SCHEMA: dict[str, Any] = {
    "name": "swarm_admin",
    "description": (
        "Lead-only Swarm administration. start: create the Swarm, Plan and Wave 1 Members in one call "
        "and get brief envelopes to paste into delegate_task goals. enlist: add Members for a later Wave. "
        "Members may be a preset name, or an object with a preset plus overrides (see presets). "
        "Optional public briefs are posted on the Board. "
        "plan: replace the structured Plan. status: roster, Run states, unread counts, stall. "
        "presets: the reusable Member definitions this profile defines. "
        "kill: retire a Member for good. close: post [done] and close the Swarm."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "action": {
                "type": "string",
                "enum": ["start", "enlist", "plan", "status", "presets", "kill", "close"],
            },
            "title": {"type": "string", "description": "start: short Swarm title"},
            "goal": {"type": "string", "description": "start: overall goal"},
            "plan": {"type": "object", "description": "start/plan: structured Plan (no status fields)"},
            "members": {
                "type": "array",
                "items": _MEMBER_ITEMS,
                "description": "start/enlist: Wave Members",
            },
            "preset": {
                "type": "string",
                "description": "presets: one preset's full definition, brief included",
            },
            "member": {"type": "string", "description": "kill: Member handle"},
            "summary": {"type": "string", "description": "close: optional closing summary"},
        },
        "required": ["action"],
        "additionalProperties": False,
    },
}

SWARM_POST_SCHEMA: dict[str, Any] = {
    "name": "swarm_post",
    "description": (
        "Post to the Swarm Board as yourself (identity comes from the runtime, never from arguments). "
        "Use @name / @all mentions and #seq references; [checkpoint] and [done] mark progress."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "text": {"type": "string", "description": "Post text (max 4096 UTF-8 bytes)"},
            "refs": {"type": "array", "items": {"type": "integer", "minimum": 1}},
            "swarm_id": {"type": "string", "description": "Optional guard: must be your own Swarm"},
        },
        "required": ["text"],
        "additionalProperties": False,
    },
}

SWARM_READ_SCHEMA: dict[str, Any] = {
    "name": "swarm_read",
    "description": (
        "read (default): unread Board posts since your Cursor (or since/seqs), advancing the Cursor only "
        "over posts actually returned; status=true adds the roster and unread counts and gives way to "
        "posts when the result would exceed the budget. A post too long for one result comes in parts "
        "(follow partial.next_offset with seqs and offset until it is null). "
        "checkin: delegated children claim their Member slot when automatic binding was missed."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "action": {"type": "string", "enum": ["read", "checkin"]},
            "since": {"type": "integer", "minimum": 0},
            "limit": {"type": "integer", "minimum": 1, "maximum": 100},
            "seqs": {"type": "array", "items": {"type": "integer", "minimum": 1}},
            "offset": {
                "type": "integer",
                "minimum": 0,
                "description": (
                    "Character offset into one post (requires seqs with a single seq); "
                    "pass partial.next_offset to read the next part."
                ),
            },
            "status": {"type": "boolean"},
            "swarm_id": {"type": "string", "description": "checkin: Swarm id from your brief marker"},
            "member": {"type": "string", "description": "checkin: Member handle from your brief marker"},
        },
        "additionalProperties": False,
    },
}

Handler = Callable[..., str]

DB_FILENAME = "swarm.db"
ADMIN_FORBIDDEN = "swarm_admin is restricted to the Lead session"
SPOOFABLE_IDENTITY_KEYS = ("author", "as")
# Delegated children run with task_id == subagent id ("sa-<i>-<hex>", or "subagent-<i>-<hex>"
# before an id is assigned; agent/subagents/child_run.py). A Lead turn gets a random UUID instead
# (agent/turn_context.py), so a non-empty task_id alone does not mean "child".
CHILD_TASK_PREFIXES = ("sa-", "subagent-")
LIVE_RUN_STATES = frozenset({"planned", "starting", "running"})
# Every swarm_read result stays <= 8,000 chars, matching Hermes' per-result floor
# (_MIN_RESULT_SIZE_CHARS = 8_000 in tools/results.py, kept as a constant with no Hermes imports since
# no public context-window size reaches plugin tool handlers). Pending posts win over optional status: if
# envelope + status (+ the first post, when any) exceeds this budget, status is replaced with a short
# status_error. If one post still exceeds the budget (or offset > 0), its text is sliced via partial /
# offset so every serialized result stays within READ_RESULT_BUDGET_CHARS.
# Known limit: Hermes' per-turn batch total floor (16,000 chars across parallel calls) is not covered.
READ_RESULT_BUDGET_CHARS = 8_000
STATUS_BUDGET_CHARS = 20_000
MAX_POST_REFS = 64
_ENVELOPE_SLACK_CHARS = 256  # rev / cursor_after / has_more change after the commit
_MAX_PENDING_DIRECTIVE_SESSIONS = 256
_MAX_DIRECTIVES_PER_TURN = 64


@dataclass(slots=True)
class _PendingTurnDirectives:
    turn_id: str | None
    directives: list[str]


class PendingDirectiveTracker:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._pending: OrderedDict[tuple[str, str], _PendingTurnDirectives] = OrderedDict()

    def begin_turn(self, scope: str, session_id: str, turn_id: str | None) -> None:
        sc = _scope_key(scope)
        sid = _text(session_id)
        tid = _text(turn_id)
        if not (sc and sid and tid):
            return
        key = (sc, sid)
        with self._lock:
            entry = self._pending.get(key)
            if entry is not None and entry.turn_id == tid:
                self._pending.move_to_end(key)
                return
            self._pending[key] = _PendingTurnDirectives(turn_id=tid, directives=[])
            self._pending.move_to_end(key)
            while len(self._pending) > _MAX_PENDING_DIRECTIVE_SESSIONS:
                self._pending.popitem(last=False)

    def record(
        self,
        scope: str,
        session_id: str,
        directive_line: str,
        *,
        turn_id: str | None = None,
    ) -> None:
        sc = _scope_key(scope)
        sid = _text(session_id)
        line = _text(directive_line)
        tid = _text(turn_id) or None
        if not (sc and sid and line):
            return
        key = (sc, sid)
        with self._lock:
            entry = self._pending.get(key)
            if entry is None:
                entry = _PendingTurnDirectives(turn_id=tid, directives=[])
                self._pending[key] = entry
            elif tid is not None:
                if entry.turn_id is None:
                    entry.turn_id = tid
                elif entry.turn_id != tid:
                    entry = _PendingTurnDirectives(turn_id=tid, directives=[])
                    self._pending[key] = entry
            if line not in entry.directives and len(entry.directives) < _MAX_DIRECTIVES_PER_TURN:
                entry.directives.append(line)
            self._pending.move_to_end(key)
            while len(self._pending) > _MAX_PENDING_DIRECTIVE_SESSIONS:
                self._pending.popitem(last=False)

    def consume(self, scope: str, session_id: str, *, turn_id: str | None = None) -> tuple[str, ...]:
        sc = _scope_key(scope)
        sid = _text(session_id)
        if not (sc and sid):
            return ()
        tid = _text(turn_id) or None
        with self._lock:
            entry = self._pending.pop((sc, sid), None)
        if entry is None or not entry.directives:
            return ()
        if tid is not None and entry.turn_id is not None and entry.turn_id != tid:
            return ()
        return tuple(entry.directives)


@dataclass(frozen=True, slots=True)
class ToolSpec:
    name: str
    schema: dict[str, Any]
    handler: Handler
    description: str


class _Refusal(Exception):
    """A structured, expected tool failure returned to the model as ``ok: false``."""

    def __init__(self, code: str, message: str, **extra: Any) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.extra = extra


_ERROR_CODES: tuple[tuple[type[SwarmBoardError], str], ...] = (
    (ValidationError, "validation_error"),
    (ConflictError, "conflict"),
    (NotFoundError, "not_found"),
    (AuthorizationError, "authorization_error"),
    (BusyTimeoutError, "busy"),
)


def _dumps(payload: Mapping[str, Any]) -> str:
    return json.dumps(payload, ensure_ascii=False, default=str)


def _run(body: Callable[[], dict[str, Any]]) -> str:
    """Run a tool body and always return a JSON string; nothing escapes to Hermes."""
    try:
        return _dumps({"ok": True, **body()})
    except _Refusal as refusal:
        return _dumps({"ok": False, "error": refusal.code, "message": refusal.message, **refusal.extra})
    except SwarmBoardError as exc:
        code = next((name for kind, name in _ERROR_CODES if isinstance(exc, kind)), "board_error")
        return _dumps({"ok": False, "error": code, "message": str(exc)})
    except Exception as exc:
        return _dumps(
            {"ok": False, "error": "internal_error", "message": f"{type(exc).__name__}: {exc}"[:500]}
        )


# --- identity -------------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class Caller:
    """Runtime identity of a tool call (Hermes-injected kwargs, never model arguments)."""

    session_id: str
    conversation_id: str
    task_id: str
    is_child: bool


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def resolve_caller(ctx: Any, runtime: Mapping[str, Any]) -> Caller:
    """Classify the caller from ``ctx.in_delegated_child()`` and the runtime ``task_id``."""
    task_id = _text(runtime.get("task_id"))
    helper = getattr(ctx, "in_delegated_child", None)
    try:
        delegated = bool(helper()) if callable(helper) else False
    except Exception:
        delegated = True  # fail closed: an unreadable context is never treated as the Lead
    return Caller(
        session_id=_text(runtime.get("session_id")),
        conversation_id=_text(runtime.get("conversation_id")),
        task_id=task_id,
        is_child=delegated or task_id.startswith(CHILD_TASK_PREFIXES),
    )


# --- argument parsing -----------------------------------------------------------------------


def _invalid(message: str) -> _Refusal:
    return _Refusal("validation_error", message)


def _args(raw: Any) -> Mapping[str, Any]:
    if raw is None:
        return {}
    if not isinstance(raw, Mapping):
        raise _invalid("arguments must be a JSON object")
    spoofed = [key for key in SPOOFABLE_IDENTITY_KEYS if key in raw]
    if spoofed:
        raise _invalid(f"identity comes from the runtime, never from arguments; remove {', '.join(spoofed)}")
    return raw


def _opt_str(args: Mapping[str, Any], key: str) -> str | None:
    value = args.get(key)
    if value is None:
        return None
    if not isinstance(value, str):
        raise _invalid(f"{key} must be a string")
    return value


def _req_str(args: Mapping[str, Any], key: str) -> str:
    value = _opt_str(args, key)
    if value is None or not value.strip():
        raise _invalid(f"{key} is required")
    return value.strip()


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _opt_int(args: Mapping[str, Any], key: str, *, minimum: int, maximum: int | None = None) -> int | None:
    value = args.get(key)
    if value is None:
        return None
    if not _is_int(value) or value < minimum or (maximum is not None and value > maximum):
        bound = f" and <= {maximum}" if maximum is not None else ""
        raise _invalid(f"{key} must be an integer >= {minimum}{bound}")
    return int(value)


def _opt_int_list(args: Mapping[str, Any], key: str) -> tuple[int, ...] | None:
    value = args.get(key)
    if value is None:
        return None
    if not isinstance(value, list) or not all(_is_int(v) and v >= 1 for v in value):
        raise _invalid(f"{key} must be a list of positive integers")
    return tuple(dict.fromkeys(int(v) for v in value))


def _opt_bool(args: Mapping[str, Any], key: str) -> bool:
    value = args.get(key, False)
    if not isinstance(value, bool):
        raise _invalid(f"{key} must be true or false")
    return value


def _opt_mapping(args: Mapping[str, Any], key: str) -> Mapping[str, Any] | None:
    value = args.get(key)
    if value is None:
        return None
    if not isinstance(value, Mapping):
        raise _invalid(f"{key} must be a JSON object")
    return value


def _str_tuple(value: Any, key: str) -> tuple[str, ...]:
    if value is None:
        return ()
    if not isinstance(value, list) or not all(isinstance(v, str) for v in value):
        raise _invalid(f"{key} must be a list of strings")
    return tuple(value)


def _member_specs(
    args: Mapping[str, Any],
    presets: Mapping[str, MemberPreset] | None = None,
    *,
    source: str = "",
    warnings: list[str] | None = None,
) -> tuple[MemberSpec, ...]:
    """The Wave's Member specs. A bare string, or an item with a ``preset``, takes that preset's
    fields; the item's own fields win. An unknown preset is a warning, never a refusal."""
    raw = args.get("members")
    if raw is None:
        return ()
    if not isinstance(raw, list):
        raise _invalid("members must be a list of objects")
    specs: list[MemberSpec] = []
    for raw_entry in raw:
        entry: Mapping[str, Any] = (
            {"preset": raw_entry, "name": raw_entry} if isinstance(raw_entry, str) else raw_entry
        )
        if not isinstance(entry, Mapping):
            raise _invalid("each member must be an object with at least a name")
        item = _expand_preset(entry, presets or {}, source=source, warnings=warnings)
        name = _req_str(item, "name")
        brief = item.get("brief")
        if brief is not None and not isinstance(brief, str):
            raise _invalid(f"brief for member {name!r} must be a string")
        specs.append(
            MemberSpec(
                name=name,
                role=cast(MemberRole, _opt_str(item, "role") or "worker"),
                option_hint=_opt_str(item, "option"),
                workspace_policy=cast(WorkspacePolicy, _opt_str(item, "workspace_policy") or "inherit"),
                owned_paths=_str_tuple(item.get("owned_paths"), "owned_paths"),
                brief=brief,
            )
        )
    return tuple(specs)


def _expand_preset(
    entry: Mapping[str, Any],
    presets: Mapping[str, MemberPreset],
    *,
    source: str,
    warnings: list[str] | None,
) -> Mapping[str, Any]:
    """One ``members`` item with its preset, if any, folded in."""
    key = entry.get("preset")
    if not isinstance(key, str) or not key.strip():
        return entry
    key = key.strip()
    preset = presets.get(key)
    if preset is not None:
        return merge_preset(preset, entry)
    if "name" not in entry:
        raise _invalid(
            f"each member must have a name or a defined preset; Member preset '{key}' is not defined "
            f"in {source}"
        )
    if warnings is not None:
        warnings.append(
            f"Member preset '{key}' is not defined in {source}; @{entry['name']} is enlisted without it"
        )
    return {k: v for k, v in entry.items() if k != "preset"}


# --- runtime --------------------------------------------------------------------------------


def _open_board(ctx: Any, settings: SwarmSettings) -> SwarmBoard:
    """Lazily resolve the profile's database on each call (never cached across profiles).

    The one construction site for Hermes adapters. Inside Hermes the journal mode is
    ``plugin_db``'s choice (no WAL on WAL-reset-bug SQLite builds or filesystems where Hermes refuses
    it, never a WAL downgrade). The policy runs when the call's first access is a write or finds the
    file uninitialised; a call that first reads a ready database skips it.
    """
    from ..core.db import SwarmDB  # noqa: PLC0415 - only this construction site builds a SwarmDB

    path, policy = _storage(ctx)
    db = SwarmDB(path, journal_policy=policy)
    return SwarmBoard(db, clock=_clock(ctx), max_live_members=settings.max_live_members)


def _storage(ctx: Any) -> tuple[Path, JournalPolicy | None]:
    """The profile's database path and the journal-mode policy for it, resolved on each call."""
    path = getattr(ctx, "swarm_board_db_path", None)
    policy = getattr(ctx, "swarm_board_journal_policy", None)
    if path is None:
        from plugins.plugin_storage import plugin_data_dir, plugin_db  # noqa: PLC0415 - Hermes runtime only, lazy

        path = plugin_data_dir(PLUGIN_ID) / DB_FILENAME

        def hermes_journal_policy(_: Path) -> None:
            # plugin_db resolves the same plugin_data_dir(PLUGIN_ID) / DB_FILENAME for this profile.
            plugin_db(PLUGIN_ID, DB_FILENAME).close()

        policy = hermes_journal_policy
    return Path(path), policy


def _presets(ctx: Any) -> tuple[dict[str, MemberPreset], str, list[str]]:
    """The profile's Member presets, their file path and the file's warnings (fail-open)."""
    path = read_presets_path(ctx, _storage(ctx)[0].parent)
    found = load_presets(path)
    return found.presets, str(path), list(found.warnings)


def _clock(ctx: Any) -> Callable[[], float]:
    clock: Callable[[], float] = getattr(ctx, "swarm_board_clock", None) or time.time
    return clock


def _now(ctx: Any) -> int:
    return int(_clock(ctx)())


def _profile(ctx: Any) -> str:
    try:
        name = getattr(ctx, "profile_name", None)
    except Exception:
        name = None
    return name if isinstance(name, str) and name.strip() else "default"


def _storage_scope(ctx: Any) -> str:
    """Zero-I/O storage scope matching ``tools._storage(ctx)`` across profiles."""
    path = getattr(ctx, "swarm_board_db_path", None)
    if path is not None:
        return str(Path(path))
    try:
        from hermes_constants import get_hermes_home  # noqa: PLC0415 - Hermes runtime only, lazy

        return str(get_hermes_home())
    except Exception:
        return _profile(ctx)


def _surface(ctx: Any) -> str | None:
    helper = getattr(ctx, "session_surface", None)
    try:
        surface = helper() if callable(helper) else None
    except Exception:
        return None
    return surface if isinstance(surface, str) and surface else None


# --- views ----------------------------------------------------------------------------------


def directive(swarm_id: str) -> str:
    return f'::swarm-board{{id="{swarm_id}"}}'


def marker(swarm_id: str, member: str) -> str:
    return f"[swarm:{swarm_id} member:{member}]"


def _member_view(member: MemberRecord) -> dict[str, Any]:
    return {
        "name": member.name,
        "role": member.role,
        "option_hint": member.option_hint,
        "workspace_policy": member.workspace_policy,
        "owned_paths": list(member.owned_paths),
        "run_state": member.run_state,
    }


def _git_owner(members: Sequence[MemberRecord]) -> str | None:
    """ADR 0006: the Member whose write set holds ``.git/``, else the Lead; None without ``paths`` Members."""
    writers = [m for m in members if m.workspace_policy == "paths" and m.run_state != "killed"]
    if not writers:
        return None
    return write_set_git_owner([(m.name, m.owned_paths) for m in writers]) or COORDINATOR_NAME


def _git_owner_note(owner: str) -> str:
    claim = "no Member's write set contains .git/" if owner == COORDINATOR_NAME else "its write set has .git/"
    return (
        f"Git owner: @{owner} ({claim}). While any `paths` writer's Run is open, only the git owner runs git "
        "in that checkout; the other `paths` writers run none."
    )


def _write_set_note(name: str, owned_paths: Sequence[str], owner: str) -> str:
    note = (
        f" Your write set: {', '.join(owned_paths)}. Create, change or delete nothing outside it, "
        "generated outputs included."
    )
    if owner == name:
        return (
            f"{note} You are the git owner: stage only the paths you name, never everything, and commit "
            "after the tests pass, as a separate command."
        )
    return f"{note} Run no git command; @{owner} is the git owner and commits."


def _envelope_header(swarm_id: str, name: str, role: str, brief_seq: int | None, write_set_note: str) -> str:
    brief_note = (
        f" Your assignment is public on the Board as brief #{brief_seq}." if brief_seq is not None else ""
    )
    return (
        f"{marker(swarm_id, name)} You are @{name} ({role}) in Swarm {swarm_id}.{brief_note}"
        " Coordinate only through "
        "swarm_post and swarm_read (if they are deferred, use tool_describe then tool_call). If they "
        f'report you as unbound, call swarm_read(action="checkin", swarm_id="{swarm_id}", '
        f'member="{name}"). Post [checkpoint] on progress and [done] with #seq refs when finished.'
        f"{write_set_note}"
    )


def _refuse_oversized_headers(members: Sequence[MemberSpec]) -> None:
    """Refuse a write set whose envelope header would pass the post limit, before anything is stored.

    Measured with the longest values the stored Member can get: a 12-hex Swarm id, an 8-digit brief
    number and, for a Member that does not own git, a 24-character owner name.
    """
    for spec in members:
        if spec.workspace_policy != "paths":
            continue
        owner = spec.name if write_set_git_owner([(spec.name, spec.owned_paths)]) else "x" * 24
        note = _write_set_note(spec.name, spec.owned_paths, owner)
        header = _envelope_header("sw_000000000000", spec.name, spec.role, 99_999_999, note)
        if len(header.encode("utf-8")) > MAX_POST_BYTES:
            raise _invalid(
                f"The envelope header of @{spec.name} would pass the {MAX_POST_BYTES}-byte post limit with "
                "its write set; list fewer, broader paths"
            )


def _brief_envelope(
    swarm_id: str, member: MemberRecord, *, option: str | None = None, git_owner: str | None = None
) -> dict[str, Any]:
    tag = marker(swarm_id, member.name)
    write_set_note = (
        _write_set_note(member.name, member.owned_paths, git_owner)
        if member.workspace_policy == "paths" and git_owner is not None
        else ""
    )
    header = _envelope_header(swarm_id, member.name, member.role, member.brief_seq, write_set_note)
    return {
        "member": member.name,
        "role": member.role,
        "option_hint": member.option_hint,
        "option": option,
        "brief_seq": member.brief_seq,
        "marker": tag,
        "header": header,
    }


def wave_warnings(
    wave: Sequence[MemberRecord],
    live: Sequence[MemberRecord],
    settings: SwarmSettings,
    *,
    routes: Sequence[MemberRoute] = (),
) -> list[str]:
    """Non-blocking warnings for a wave being dispatched next to the still-live Members."""
    wave_names = {m.name for m in wave}
    group = [*wave]
    group += [
        m
        for m in live
        if m.name not in wave_names and m.role != COORDINATOR_NAME and m.run_state in LIVE_RUN_STATES
    ]
    warnings: list[str] = []
    # Earlier Waves were separate delegate_task batches, so only this Wave can be held by a batch join.
    roles = {m.role for m in wave}
    if not settings.independent_completions and {"worker", "verifier"} <= roles:
        warnings.append(
            "This wave mixes producer (worker) and verifier Members while "
            "delegation.independent_completions is false: delegate_task holds every completion until "
            "the whole batch joins, so a verifier in this wave can only do the independent first pass "
            "(checks prepared from the contract, then comparison pending). If continue is unavailable, "
            "dispatch the verifier in a new call after delivery instead. Otherwise continue it only when the "
            "integrated delivery and any required checkout are ready. Independent completions apply only to "
            "background dispatches, one result per group."
        )
    # ADR 0006: writers sharing the checkout are safe only when every one has a checked write set.
    writers = [m for m in group if m.role == "worker" and m.workspace_policy != "worktree"]
    disjoint = all(m.workspace_policy == "paths" for m in writers)
    if not settings.worktree_isolation and len(writers) >= 2 and not disjoint:
        names = ", ".join(sorted(m.name for m in writers))
        warnings.append(
            f"{len(writers)} writer Members ({names}) would write to the same checkout "
            "while delegation.worktree_isolation is false, which risks git lock and build-cache "
            'collisions. Choose one: declare disjoint write sets (workspace_policy "paths" with '
            "owned_paths for every writer), dispatch one writer per wave, or use a worktree per writer "
            '(workspace_policy "worktree", or enable delegation.worktree_isolation).'
        )
    for route in routes:
        if route.warning is not None and route.warning not in warnings:
            warnings.append(route.warning)
    return warnings


# --- swarm_admin ----------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class _AdminCall:
    ctx: Any
    board: SwarmBoard
    settings: SwarmSettings
    caller: Caller
    args: Mapping[str, Any]
    pending_directives: PendingDirectiveTracker | None = None

    @property
    def lead_conversation_id(self) -> str:
        return self.caller.conversation_id or self.caller.session_id

    def active_swarm(self) -> SwarmRecord:
        swarm = self.board.get_active_swarm_for_lead(self.caller.session_id)
        if swarm is None:
            raise _Refusal(
                "not_found",
                'No active Swarm for this Lead session; start one with swarm_admin(action="start").',
            )
        return swarm


def _resolve_wave_routes(
    call: _AdminCall, members: Sequence[MemberSpec]
) -> tuple[MemberRoute, tuple[MemberSpec, ...], tuple[MemberRoute, ...], dict[str, str | None]]:
    delegation, model_section = read_routing_config(call.ctx)
    lead_model = resolve_lead_model(_storage_scope(call.ctx), call.caller.session_id, model_section)
    mode = call.settings.member_models
    mode_route = resolve_member_route(mode, delegation, lead_model)
    member_routes = tuple(
        resolve_member_route(mode, delegation, lead_model, spec.option_hint, member=spec.name)
        for spec in members
    )
    resolved_members = tuple(
        replace(spec, option=route.option) for spec, route in zip(members, member_routes, strict=True)
    )
    options_by_name = {spec.name: spec.option for spec in resolved_members}
    return mode_route, resolved_members, member_routes, options_by_name


_START_DIRECTIVE_NOTES: dict[str, str] = {
    "en": (
        "Put the 'directive' line in the reply you write now, unchanged and on its own line. "
        "Do not repeat it in progress replies; put it again only in the closing summary."
    ),
    "pt-BR": (
        "Coloque a linha 'directive' na resposta que você escrever agora, "
        "sem alterações e em uma linha própria. "
        "Não a repita nas respostas de progresso; coloque-a de novo só no resumo final."
    ),
}


def _start_directive_note(ctx: Any) -> str:
    return _START_DIRECTIVE_NOTES.get(read_resolved_language(ctx), _START_DIRECTIVE_NOTES["en"])


def _wave_notes(mode_route: MemberRoute) -> list[str]:
    notes = [mode_route.info] if mode_route.info else []
    if mode_route.mode == "auto" and mode_route.effective_mode == "routes":
        target = (
            f"the default route '{mode_route.default_route}'"
            if mode_route.default_route
            else "the Lead's model"
        )
        notes.append(
            "Member models is 'auto' (routes): Members are fitted to configured routes by name "
            f"and description; a Member without a fitting route runs on {target}."
        )
    return notes


def _admin_start(call: _AdminCall) -> dict[str, Any]:
    title = _req_str(call.args, "title")
    presets, source, preset_warnings = _presets(call.ctx)
    members = _member_specs(call.args, presets, source=source, warnings=preset_warnings)
    _refuse_oversized_headers(members)
    existing = call.board.get_active_swarm_for_lead(call.caller.session_id)
    if existing is not None:
        raise _Refusal(
            "conflict",
            f"This Lead session already has active Swarm {existing.id}; close it with "
            'swarm_admin(action="close") before starting another.',
            swarm_id=existing.id,
        )
    mode_route, resolved_members, member_routes, options_by_name = _resolve_wave_routes(call, members)
    swarm = call.board.create_swarm(
        SwarmSpec(
            title=title,
            lead_session_id=call.caller.session_id,
            lead_conversation_id=call.lead_conversation_id,
            profile=_profile(call.ctx),
            goal=_opt_str(call.args, "goal"),
            plan=_opt_mapping(call.args, "plan"),
            surface=_surface(call.ctx),
            members=resolved_members,
            max_live_members=call.settings.max_live_members,
            member_models=mode_route.mode,
        ),
        member_models_effective=mode_route.effective_mode,
    )
    by_name = {m.name: m for m in call.board.list_members(swarm.id)}
    wave = [by_name[m.name] for m in resolved_members if m.name in by_name]
    warnings = [
        *wave_warnings(wave, (), call.settings, routes=(mode_route, *member_routes)),
        *(
            f"@{m.name} has no public brief; the Board will not show its assignment"
            for m in wave
            if m.brief_seq is None
        ),
        *preset_warnings,
    ]
    directive_line = directive(swarm.id)
    if call.pending_directives is not None:
        call.pending_directives.record(_storage_scope(call.ctx), call.caller.session_id, directive_line)
    owner = _git_owner(wave)
    return {
        "swarm_id": swarm.id,
        "title": swarm.title,
        "rev": swarm.rev,
        "directive": directive_line,
        "members": [_member_view(m) for m in wave],
        "brief_envelopes": [
            _brief_envelope(swarm.id, m, option=options_by_name.get(m.name), git_owner=owner) for m in wave
        ],
        "warnings": warnings,
        "notes": [
            _start_directive_note(call.ctx),
            *_wave_notes(mode_route),
            *([_git_owner_note(owner)] if owner else []),
        ],
    }


def _admin_enlist(call: _AdminCall) -> dict[str, Any]:
    swarm = call.active_swarm()
    presets, source, preset_warnings = _presets(call.ctx)
    members = _member_specs(call.args, presets, source=source, warnings=preset_warnings)
    if not members:
        raise _invalid("members must list at least one Member")
    _refuse_oversized_headers(members)
    mode_route, resolved_members, member_routes, options_by_name = _resolve_wave_routes(call, members)
    wave = call.board.enlist_members(
        swarm.id,
        resolved_members,
        max_live_members=call.settings.max_live_members,
        member_models=mode_route.mode,
        member_models_effective=mode_route.effective_mode,
    )
    current = call.board.get_swarm(swarm.id)
    roster = call.board.list_members(swarm.id)
    owner = _git_owner(roster)
    warnings = [
        *wave_warnings(wave, roster, call.settings, routes=(mode_route, *member_routes)),
        *(
            f"@{m.name} has no public brief; the Board will not show its assignment"
            for m in wave
            if m.brief_seq is None
        ),
        *preset_warnings,
    ]
    return {
        "swarm_id": swarm.id,
        "rev": current.rev if current is not None else swarm.rev,
        "members": [_member_view(m) for m in wave],
        "brief_envelopes": [
            _brief_envelope(swarm.id, m, option=options_by_name.get(m.name), git_owner=owner) for m in wave
        ],
        "warnings": warnings,
        "notes": [*_wave_notes(mode_route), *([_git_owner_note(owner)] if owner else [])],
    }


def _admin_plan(call: _AdminCall) -> dict[str, Any]:
    swarm = call.active_swarm()
    plan = _opt_mapping(call.args, "plan")
    if plan is None:
        raise _invalid("plan is required")
    updated = call.board.update_plan(swarm.id, plan)
    return {"swarm_id": updated.id, "rev": updated.rev, "plan": updated.plan}


def _admin_status(call: _AdminCall) -> dict[str, Any]:
    swarm = call.active_swarm()
    return {
        **status_view(call.board, swarm, call.settings, _now(call.ctx)),
        "config": asdict(call.settings),
    }


def _admin_presets(call: _AdminCall) -> dict[str, Any]:
    """The profile's Member presets. Reads no database, so it answers before any Swarm exists."""
    presets, source, warnings = _presets(call.ctx)
    wanted = _opt_str(call.args, "preset")
    if wanted is not None and wanted not in presets:
        raise _Refusal("not_found", f"Member preset {wanted!r} is not defined in {source}")
    names = [wanted] if wanted is not None else sorted(presets)
    return {
        "presets": [presets[name].view(full=wanted is not None) for name in names],
        "source": source,
        "warnings": warnings,
    }


def _admin_close(call: _AdminCall) -> dict[str, Any]:
    swarm = call.active_swarm()
    closed = call.board.close_swarm(swarm.id, summary=_opt_str(call.args, "summary"))
    still_running = _still_running(call.board, closed.id)
    note = (
        "Closing the Swarm stops no Member. Stop each still-running Member from the Lead."
        if still_running
        else "Closing the Swarm stops no Member."
    )
    return {
        "swarm_id": closed.id,
        "state": closed.state,
        "head_seq": closed.head_seq,
        "rev": closed.rev,
        "still_running": still_running,
        "note": note,
    }


def _admin_kill(call: _AdminCall) -> dict[str, Any]:
    swarm = call.active_swarm()
    name = _req_str(call.args, "member")
    current = call.board.get_member(swarm.id, name)
    if current is None:
        raise _Refusal("not_found", f"Member {name!r} is not in Swarm {swarm.id}")
    killed = call.board.kill_member(swarm.id, name)
    running = _still_running(
        call.board,
        swarm.id,
        members=(current,),
        runs=call.board.list_member_runs(swarm.id, member=name),
    )
    subagent_id = running[0]["subagent_id"] if running else current.subagent_id
    stop_call = running[0]["stop_call"] if running else None
    prefix = "Retired on the Board only; retiring does not stop the subagent."
    if stop_call is not None:
        note = f"{prefix} To stop it, call {stop_call}."
    elif running:
        note = f"{prefix} No subagent id is recorded."
    else:
        note = f"{prefix} No Run is open."
    return {
        "swarm_id": swarm.id,
        "member": killed.name,
        "previous_state": current.run_state,
        "run_state": killed.run_state,
        "subagent_id": subagent_id,
        "guidance": stop_call,
        "note": note,
    }


def _still_running(
    board: SwarmBoard,
    swarm_id: str,
    *,
    members: Sequence[MemberRecord] | None = None,
    runs: Sequence[Any] | None = None,
) -> list[dict[str, Any]]:
    member_list = board.list_members(swarm_id) if members is None else members
    run_list: Sequence[Any] = board.list_member_runs(swarm_id) if runs is None else runs
    open_runs: dict[str, str | None] = {}
    for run in run_list:
        if run.ended_at is None:
            run_sid = run.subagent_id if isinstance(run.subagent_id, str) and run.subagent_id else None
            member_name = str(run.member)
            if member_name not in open_runs or run_sid is not None:
                open_runs[member_name] = run_sid
    result: list[dict[str, Any]] = []
    for m in member_list:
        if COORDINATOR_NAME in {m.role, m.name}:
            continue
        if m.name in open_runs:
            subagent_id = open_runs[m.name]
        elif m.run_state in {"starting", "running"}:
            subagent_id = m.subagent_id or None
        else:
            continue
        stop_call = f'delegate_task(action="stop", subagent_id="{subagent_id}")' if subagent_id else None
        result.append({"member": m.name, "subagent_id": subagent_id, "stop_call": stop_call})
    return result


_ADMIN_ACTIONS: dict[str, Callable[[_AdminCall], dict[str, Any]]] = {
    "start": _admin_start,
    "enlist": _admin_enlist,
    "plan": _admin_plan,
    "status": _admin_status,
    "presets": _admin_presets,
    "kill": _admin_kill,
    "close": _admin_close,
}


def _admin(
    ctx: Any,
    raw_args: Any,
    runtime: Mapping[str, Any],
    *,
    pending_directives: PendingDirectiveTracker | None = None,
) -> dict[str, Any]:
    caller = resolve_caller(ctx, runtime)
    if caller.is_child:
        raise _Refusal("forbidden", ADMIN_FORBIDDEN)
    args = _args(raw_args)
    if not caller.session_id:
        raise _invalid("swarm_admin needs the Lead session_id from the Hermes runtime")
    action = _opt_str(args, "action") or ""
    handler = _ADMIN_ACTIONS.get(action)
    if handler is None:
        raise _invalid(f"action must be one of: {', '.join(_ADMIN_ACTIONS)}")
    settings = read_settings(ctx)
    return handler(
        _AdminCall(
            ctx,
            _open_board(ctx, settings),
            settings,
            caller,
            args,
            pending_directives=pending_directives,
        )
    )


# --- authoritative identity for swarm_post / swarm_read -------------------------------------


@dataclass(frozen=True, slots=True)
class Identity:
    """Who the caller is on the Board: resolved from runtime ids, never from arguments."""

    board: SwarmBoard
    swarm: SwarmRecord
    member: str


def _not_bound(board: SwarmBoard, caller: Caller) -> _Refusal:
    hint: dict[str, Any] = {}
    lead_swarm = (
        board.get_active_swarm_for_conversation(caller.conversation_id) if caller.conversation_id else None
    )
    swarm_arg = '"<swarm id from your brief marker>"'
    if lead_swarm is not None:
        hint["swarm_id"] = lead_swarm.id
        swarm_arg = f'"{lead_swarm.id}"'
    return _Refusal(
        "not_bound",
        "This run is not bound to a Swarm Member slot. Claim yours with "
        f'swarm_read(action="checkin", swarm_id={swarm_arg}, '
        'member="<your name from [swarm:... member:...]>").',
        **hint,
    )


def resolve_identity(ctx: Any, caller: Caller, requested_swarm_id: str | None) -> Identity:
    """Children resolve strictly by runtime task/session ids; the Lead by its own session."""
    board = _open_board(ctx, read_settings(ctx))
    if caller.is_child:
        if not caller.task_id and not caller.session_id:
            raise _Refusal("forbidden", "delegated child call without runtime task_id or session_id")
        found = board.find_member_by_runtime_id(
            subagent_id=caller.task_id or None, child_session_id=caller.session_id or None
        )
        if found is None:
            raise _not_bound(board, caller)
        swarm, member = found
        if caller.task_id and member.subagent_id and member.subagent_id != caller.task_id:
            raise _Refusal("authorization_error", "This Member slot is now owned by another task")
        if caller.conversation_id and caller.conversation_id != swarm.lead_conversation_id:
            raise _Refusal("authorization_error", "Conversation lineage does not match this Swarm's Lead")
        if member.run_state == "killed":
            raise _Refusal(
                "authorization_error", f"Member {member.name!r} was killed and cannot use the Board"
            )
        name = member.name
    else:
        if not caller.session_id:
            raise _invalid("the Lead session_id is missing from the Hermes runtime")
        lead_swarm = board.get_active_swarm_for_lead(caller.session_id)
        if lead_swarm is None:
            raise _Refusal(
                "not_found",
                'No active Swarm for this Lead session; start one with swarm_admin(action="start").',
            )
        swarm, name = lead_swarm, COORDINATOR_NAME
    if requested_swarm_id is not None and requested_swarm_id != swarm.id:
        raise _Refusal(
            "authorization_error", f"swarm_id {requested_swarm_id!r} is not the caller's Swarm ({swarm.id})"
        )
    return Identity(board, swarm, name)


def _status_goal(plan: Mapping[str, Any] | None, start_goal: str | None) -> str | None:
    """Resolve the displayed goal with the pane's ``planText(plan.goal)`` fallback rule."""
    raw = plan.get("goal") if isinstance(plan, Mapping) else None
    if raw is None:
        return start_goal
    if isinstance(raw, str):
        return raw or start_goal
    if isinstance(raw, Mapping):
        for key in ("title", "label", "name", "id"):
            candidate = raw.get(key)
            if isinstance(candidate, str):
                return candidate or start_goal
    try:
        text = json.dumps(raw, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    except (TypeError, ValueError, RecursionError):
        return start_goal
    return text or start_goal


def _reject_round_view(reached: RejectRound) -> dict[str, Any]:
    return {
        "producer": reached.producer,
        "key": reached.key,
        "count": reached.count,
        "seqs": list(reached.seqs),
        "capped": reached.capped,
    }


def status_view(board: SwarmBoard, swarm: SwarmRecord, settings: SwarmSettings, now: int) -> dict[str, Any]:
    """Roster, Run counts, unread mentions and Stall, all from one projection snapshot."""
    snapshot = read_snapshot(board.db, swarm.id)
    if snapshot is None:
        raise _Refusal("not_found", f"Swarm {swarm.id} no longer exists")
    swarm = snapshot.swarm
    overview = derive_overview(snapshot, now=now, stall_minutes=settings.stall_minutes)
    stall = detect_stall(snapshot, now=now, stall_minutes=settings.stall_minutes, overview=overview)
    rows_by_name = {row.name: row for row in overview}
    runs_by_member = Counter(r.member for r in snapshot.runs)
    open_runs = {r.member for r in snapshot.runs if r.ended_at is None and r.member != COORDINATOR_NAME}
    roster: list[dict[str, Any]] = []
    for m in snapshot.members:
        row = rows_by_name[m.name]
        facts = snapshot.facts[m.name]
        entry: dict[str, Any] = {
            **_member_view(m),
            "subagent_id": m.subagent_id,
            "runs": runs_by_member[m.name],
            "run_open": m.name in open_runs,
            "unread_mentions": facts.unread_mentions,
            "rule": row.rule,
        }
        if facts.dispatch in ("reserved", "sent", "missing"):
            entry["dispatch"] = facts.dispatch
        if row.reason is not None:
            entry["reason"] = row.reason
            entry["evidence_seq"] = row.evidence_seq
            entry["next_actor"] = row.next_actor
        roster.append(entry)
    view: dict[str, Any] = {
        "swarm": {
            "id": swarm.id,
            "title": swarm.title,
            "goal": _status_goal(swarm.plan, swarm.goal),
            "state": swarm.state,
            "head_seq": swarm.head_seq,
            "rev": swarm.rev,
        },
        "roster": roster,
        "runs_total": len(snapshot.runs),
        "idle_seconds": stall.idle_seconds,
        "stall_minutes": settings.stall_minutes,
        "stalled": stall.stalled,
        "reject_rounds": [_reject_round_view(r) for r in board.reject_rounds(swarm.id)],
    }
    if stall.stalled:
        view["stall"] = {
            "reason": stall.reason,
            "evidence_seq": stall.evidence_seq,
            "next_actor": stall.next_actor,
            "needs_you": stall.needs_you,
        }
    git_owner = _git_owner(snapshot.members)
    if git_owner is not None:
        view["git_owner"] = git_owner
    return view


# --- swarm_read -----------------------------------------------------------------------------


def _checkin(ctx: Any, caller: Caller, args: Mapping[str, Any]) -> dict[str, Any]:
    if not (caller.is_child and caller.task_id and caller.conversation_id):
        raise _Refusal(
            "forbidden",
            "checkin is only for delegated children with a runtime task_id and conversation_id",
        )
    swarm_id = _req_str(args, "swarm_id")
    member = _req_str(args, "member")
    board = _open_board(ctx, read_settings(ctx))
    record = board.checkin_member(
        swarm_id,
        member,
        CheckinRequest(
            conversation_id=caller.conversation_id,
            subagent_id=caller.task_id,
            child_session_id=caller.session_id or None,
        ),
    )
    return {
        "swarm_id": record.swarm_id,
        "member": record.name,
        "run_state": record.run_state,
        "subagent_id": record.subagent_id,
        "child_session_id": record.child_session_id,
    }


def _message_view(message: MessageRecord) -> dict[str, Any]:
    return {
        "seq": message.seq,
        "author": message.author,
        "kind": message.kind,
        "text": message.text,
        "mentions": list(message.mentions),
        "mention_all": message.mention_all,
        "refs": list(message.refs),
        "created_at": message.created_at,
    }


def _read_board(ctx: Any, caller: Caller, args: Mapping[str, Any]) -> dict[str, Any]:
    since = _opt_int(args, "since", minimum=0)
    limit = _opt_int(args, "limit", minimum=1, maximum=MAX_READ_LIMIT)
    seqs = _opt_int_list(args, "seqs")
    offset = _opt_int(args, "offset", minimum=0)
    status = _opt_bool(args, "status")
    if since is not None and seqs is not None:
        raise _invalid("since and seqs are mutually exclusive")
    if offset is not None and (seqs is None or len(seqs) != 1):
        raise _invalid("offset requires seqs with exactly one seq")
    who = resolve_identity(ctx, caller, _opt_str(args, "swarm_id"))
    page = limit if limit is not None else DEFAULT_READ_LIMIT
    # 1. Peek without moving the Cursor.
    peek = who.board.read_messages(
        who.swarm.id,
        reader=who.member,
        query=ReadQuery(since=since, seqs=seqs, limit=page, advance_cursor=False),
    )
    views = [_message_view(m) for m in peek.messages]
    if offset is not None and (not views or offset >= len(views[0]["text"])):
        raise _invalid("offset is out of range for the requested post")
    # 2. Everything that can fail or grow is settled before the Cursor moves.
    extra = _status_block(ctx, who) if status else {}
    envelope: dict[str, Any] = {
        "swarm_id": who.swarm.id,
        "member": who.member,
        "messages": [],
        "head_seq": peek.head_seq,
        "rev": peek.rev,
        "cursor_before": peek.cursor_before,
        "cursor_after": peek.cursor_before,
        "has_more": True,
        **extra,
    }
    start = offset or 0
    if "status" in extra and not _envelope_fits(envelope, views, offset=start):
        envelope.pop("status")
        envelope["status_error"] = "status omitted: does not fit in one swarm_read result"
    fitted = _fit_count(views, envelope)
    # 3. Commit exactly the posts that go into the returned string (fit -> markSeen).
    if fitted:
        committed = who.board.read_messages(
            who.swarm.id,
            reader=who.member,
            query=ReadQuery(seqs=tuple(v["seq"] for v in views[:fitted]), limit=fitted),
        )
        messages, rev, cursor_after = committed.messages, committed.rev, committed.cursor_after
    else:
        messages, rev, cursor_after = (), peek.rev, peek.cursor_before
    result: dict[str, Any] = {
        **envelope,
        "messages": [_message_view(m) for m in messages],
        "rev": rev,
        "cursor_after": cursor_after,
        "has_more": fitted < len(views) or peek.has_more,
    }
    if fitted == 1 and result["messages"]:
        return _fit_slice(result, start)
    return result


def _status_block(ctx: Any, who: Identity) -> dict[str, Any]:
    """The optional status, or a status_error: it never costs the caller the posts."""
    try:
        swarm = who.board.get_swarm(who.swarm.id) or who.swarm
        status = status_view(who.board, swarm, read_settings(ctx), _now(ctx))
    except Exception as exc:
        return {"status_error": f"status unavailable: {type(exc).__name__}: {exc}"[:300]}
    if len(_dumps(status)) > STATUS_BUDGET_CHARS:
        return {"status_error": "status omitted: the roster does not fit in one swarm_read result"}
    return {"status": status}


def _partial_meta(seq: int, offset: int, next_offset: int | None, total_chars: int) -> dict[str, Any]:
    return {"seq": seq, "offset": offset, "next_offset": next_offset, "total_chars": total_chars}


def _slice_result(result: Mapping[str, Any], offset: int, end: int) -> dict[str, Any]:
    msg: Mapping[str, Any] = result["messages"][0]
    text = str(msg["text"])
    total = len(text)
    partial = _partial_meta(int(msg["seq"]), offset, None if end == total else end, total)
    return {"partial": partial, **result, "messages": [{**msg, "text": text[offset:end]}]}


def _fit_slice(result: dict[str, Any], offset: int) -> dict[str, Any]:
    """Slice one post from offset so the serialized result fits READ_RESULT_BUDGET_CHARS."""
    if offset == 0 and len(_dumps({"ok": True, **result})) <= READ_RESULT_BUDGET_CHARS:
        return result
    total = len(str(result["messages"][0]["text"]))
    whole = _slice_result(result, offset, total)
    if len(_dumps({"ok": True, **whole})) <= READ_RESULT_BUDGET_CHARS:
        return whole
    lo, hi = offset + 1, total - 1
    best = lo
    while lo <= hi:
        mid = (lo + hi) // 2
        if len(_dumps({"ok": True, **_slice_result(result, offset, mid)})) <= READ_RESULT_BUDGET_CHARS:
            best = mid
            lo = mid + 1
        else:
            hi = mid - 1
    return _slice_result(result, offset, best)


def _fit_count(views: Sequence[Mapping[str, Any]], envelope: Mapping[str, Any]) -> int:
    """How many leading posts fit READ_RESULT_BUDGET_CHARS; at least one when any is pending."""
    total = len(_dumps({"ok": True, **envelope})) + _ENVELOPE_SLACK_CHARS
    count = 0
    for view in views:
        cost = len(_dumps(view)) + (2 if count else 0)  # ", " list separator
        if count and total + cost > READ_RESULT_BUDGET_CHARS:
            break
        total += cost
        count += 1
    return count


def _envelope_fits(
    envelope: Mapping[str, Any],
    views: Sequence[Mapping[str, Any]],
    offset: int = 0,
) -> bool:
    """Whether envelope + slack (+ first post from offset, if any) fits READ_RESULT_BUDGET_CHARS."""
    if not views:
        return len(_dumps({"ok": True, **envelope})) + _ENVELOPE_SLACK_CHARS <= READ_RESULT_BUDGET_CHARS
    first = views[0]
    if offset > 0:
        text = str(first["text"])
        partial = _partial_meta(int(first["seq"]), offset, None, len(text))
        first = {**first, "text": text[offset:]}
        base: dict[str, Any] = {"ok": True, "partial": partial, **envelope}
    else:
        base = {"ok": True, **envelope}
    return len(_dumps(base)) + _ENVELOPE_SLACK_CHARS + len(_dumps(first)) <= READ_RESULT_BUDGET_CHARS


def _read(ctx: Any, raw_args: Any, runtime: Mapping[str, Any]) -> dict[str, Any]:
    caller = resolve_caller(ctx, runtime)
    args = _args(raw_args)
    action = _opt_str(args, "action") or "read"
    if action == "checkin":
        return _checkin(ctx, caller, args)
    if action == "read":
        return _read_board(ctx, caller, args)
    raise _invalid('action must be "read" or "checkin"')


# --- swarm_post -----------------------------------------------------------------------------


def _post(ctx: Any, raw_args: Any, runtime: Mapping[str, Any]) -> dict[str, Any]:
    caller = resolve_caller(ctx, runtime)
    args = _args(raw_args)
    text = args.get("text")
    if not isinstance(text, str) or not text.strip():
        raise _invalid("text is required")
    refs = _opt_int_list(args, "refs") or ()
    if len(refs) > MAX_POST_REFS:
        raise _invalid(f"refs accepts at most {MAX_POST_REFS} seqs")
    who = resolve_identity(ctx, caller, _opt_str(args, "swarm_id"))
    # Bound first: Hermes' isolation audit flags any `<x>.post_message(...)` call as ctx.post_message,
    # which would wrongly mark this plugin in-process only.
    append = who.board.post_message
    result = append(who.swarm.id, MessageDraft(author=who.member, text=text, refs=refs))
    message = result.message
    posted: dict[str, Any] = {
        "swarm_id": who.swarm.id,
        "seq": message.seq,
        "rev": result.rev,
        "author": message.author,
        "mentions": list(message.mentions),
        "mention_all": message.mention_all,
        "refs": list(message.refs),
        "warnings": list(result.warnings),
    }
    if result.reject_rounds:
        posted["reject_rounds"] = [_reject_round_view(r) for r in result.reject_rounds]
    return posted


def tool_specs(
    ctx: Any,
    *,
    pending_directives: PendingDirectiveTracker | None = None,
) -> tuple[ToolSpec, ...]:
    """Descriptors plus lazy handlers; building them touches no disk, database or thread."""

    def swarm_admin(args: Any, **runtime: Any) -> str:
        return _run(lambda: _admin(ctx, args, runtime, pending_directives=pending_directives))

    def swarm_post(args: Any, **runtime: Any) -> str:
        return _run(lambda: _post(ctx, args, runtime))

    def swarm_read(args: Any, **runtime: Any) -> str:
        return _run(lambda: _read(ctx, args, runtime))

    handlers: dict[str, Handler] = {
        "swarm_admin": swarm_admin,
        "swarm_post": swarm_post,
        "swarm_read": swarm_read,
    }
    return tuple(
        ToolSpec(schema["name"], schema, handlers[schema["name"]], schema["description"])
        for schema in (SWARM_ADMIN_SCHEMA, SWARM_POST_SCHEMA, SWARM_READ_SCHEMA)
    )
