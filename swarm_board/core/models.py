"""Pure stdlib domain models, constants, errors, and validators for Swarm Board."""

from __future__ import annotations

import json
import re
from collections.abc import Mapping
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Literal

if TYPE_CHECKING:
    from .verdicts import RejectRound

SwarmState = Literal["active", "closed", "abandoned"]
MemberRole = Literal["coordinator", "worker", "verifier", "scout"]
WorkspacePolicy = Literal["inherit", "paths", "worktree"]
RunState = Literal["planned", "starting", "running", "stopped", "killed", "unknown"]
EndStatus = Literal["completed", "failed", "interrupted", "stale", "unknown"]
MessageKind = Literal["post", "brief", "control", "system"]

VALID_SWARM_STATES: frozenset[str] = frozenset({"active", "closed", "abandoned"})
VALID_MEMBER_ROLES: frozenset[str] = frozenset({"coordinator", "worker", "verifier", "scout"})
VALID_WORKSPACE_POLICIES: frozenset[str] = frozenset({"inherit", "paths", "worktree"})
VALID_RUN_STATES: frozenset[str] = frozenset(
    {"planned", "starting", "running", "stopped", "killed", "unknown"}
)
VALID_END_STATUSES: frozenset[str] = frozenset({"completed", "failed", "interrupted", "stale", "unknown"})
VALID_MESSAGE_KINDS: frozenset[str] = frozenset({"post", "brief", "control", "system"})

COORDINATOR_NAME = "coordinator"
SYSTEM_AUTHOR = "system"
RESERVED_MEMBER_NAMES: frozenset[str] = frozenset({"all", "here", "main", SYSTEM_AUTHOR})
MEMBER_NAME_RE = re.compile(r"\A[a-z0-9][a-z0-9_-]{0,23}\Z")

FORBIDDEN_PLAN_KEYS: frozenset[str] = frozenset(
    {"status", "statuses", "member_status", "member_statuses", "state", "progress"}
)

MAX_POST_BYTES = 4096
DEFAULT_READ_LIMIT = 50
MAX_READ_LIMIT = 100
DEFAULT_MAX_LIVE_MEMBERS = 8
DEFAULT_RETENTION_DAYS = 30
DEFAULT_BUSY_TIMEOUT_MS = 5000


class SwarmBoardError(Exception):
    """Base error for Swarm Board core operations."""


class ValidationError(SwarmBoardError):
    """Raised when an input violates a Swarm Board domain constraint."""


class ConflictError(SwarmBoardError):
    """Raised when a mutation conflicts with current Swarm Board state."""


class NotFoundError(SwarmBoardError):
    """Raised when a referenced Swarm or Member does not exist."""


class AuthorizationError(SwarmBoardError):
    """Raised when a caller fails identity or lineage checks."""


class BusyTimeoutError(SwarmBoardError):
    """Raised when SQLite write retries are exhausted under contention."""


@dataclass(frozen=True, slots=True)
class MemberSpec:
    """Input specification for enlisting a Member into a Swarm."""

    name: str
    role: MemberRole = "worker"
    option_hint: str | None = None
    workspace_policy: WorkspacePolicy = "inherit"
    owned_paths: tuple[str, ...] = ()
    brief: str | None = None
    option: str | None = None


@dataclass(frozen=True, slots=True)
class SwarmSpec:
    """Input specification for creating a new Swarm."""

    title: str
    lead_session_id: str
    lead_conversation_id: str
    profile: str = "default"
    goal: str | None = None
    plan: Mapping[str, Any] | None = None
    surface: str | None = None
    members: tuple[MemberSpec, ...] = ()
    max_live_members: int | None = None
    member_models: str | None = None


@dataclass(frozen=True, slots=True)
class MessageDraft:
    """Input specification for appending a Board message."""

    author: str
    text: str
    kind: MessageKind = "post"
    refs: tuple[int, ...] = ()


@dataclass(frozen=True, slots=True)
class ReadQuery:
    """Pagination and cursor options for reading Board messages."""

    since: int | None = None
    before_seq: int | None = None
    seqs: tuple[int, ...] | None = None
    limit: int = DEFAULT_READ_LIMIT
    advance_cursor: bool = True


@dataclass(frozen=True, slots=True)
class RunBinding:
    """Lineage metadata for binding a Member Run on subagent_start or continue."""

    subagent_id: str
    child_session_id: str
    delegation_id: str | None = None
    parent_session_id: str | None = None


@dataclass(frozen=True, slots=True)
class CheckinRequest:
    """Caller identity payload for Member Check-in."""

    conversation_id: str
    subagent_id: str
    child_session_id: str | None = None


@dataclass(frozen=True, slots=True)
class SwarmRecord:
    """Persisted Swarm row."""

    id: str
    title: str
    goal: str | None
    plan: dict[str, Any]
    state: SwarmState
    lead_session_id: str
    lead_conversation_id: str
    surface: str | None
    profile: str
    head_seq: int
    rev: int
    created_at: int
    updated_at: int
    closed_at: int | None


@dataclass(frozen=True, slots=True)
class MemberRecord:
    """Persisted Member slot row."""

    swarm_id: str
    name: str
    role: MemberRole
    option_hint: str | None
    workspace_policy: WorkspacePolicy
    owned_paths: tuple[str, ...]
    brief_seq: int | None
    run_state: RunState
    subagent_id: str | None
    child_session_id: str | None
    killed_at: int | None
    created_at: int
    updated_at: int


@dataclass(frozen=True, slots=True)
class MemberRunRecord:
    """Persisted Member execution Run row."""

    id: int
    swarm_id: str
    member: str
    subagent_id: str | None
    child_session_id: str | None
    delegation_id: str | None
    started_at: int
    ended_at: int | None
    end_status: EndStatus | None
    ended_with_unread: bool
    summary_redacted: str | None
    requested_option: str | None = None


@dataclass(frozen=True, slots=True)
class MessageRecord:
    """Persisted Board message row."""

    swarm_id: str
    seq: int
    author: str
    kind: MessageKind
    text: str
    mentions: tuple[str, ...]
    mention_all: bool
    refs: tuple[int, ...]
    created_at: int


@dataclass(frozen=True, slots=True)
class CursorRecord:
    """Persisted per-Member read Cursor row."""

    swarm_id: str
    member: str
    last_read_seq: int
    updated_at: int


@dataclass(frozen=True, slots=True)
class AuditEventRecord:
    """Persisted sanitized History event row."""

    id: int
    swarm_id: str | None
    at: int
    actor: str
    action: str
    detail: dict[str, Any]


@dataclass(frozen=True, slots=True)
class PostResult:
    """Outcome of appending a message to the Board."""

    message: MessageRecord
    rev: int
    warnings: tuple[str, ...]
    unknown_mentions: tuple[str, ...]
    killed_mentions: tuple[str, ...]
    stopped_mentions: tuple[str, ...]
    # Reject rounds this post changed: empty unless it is a verifier's `[done]` verdict with REJECTs.
    reject_rounds: tuple[RejectRound, ...] = ()


@dataclass(frozen=True, slots=True)
class ReadResult:
    """Outcome of reading messages from the Board."""

    messages: tuple[MessageRecord, ...]
    head_seq: int
    rev: int
    cursor_before: int | None
    cursor_after: int | None
    has_more: bool


@dataclass(frozen=True, slots=True)
class PruneResult:
    """Outcome of pruning closed Swarms beyond the retention window."""

    applied: bool
    retention_days: int
    cutoff_ts: int
    candidate_ids: tuple[str, ...]
    deleted_ids: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class DBHealth:
    """Read-only health inspection snapshot of the SQLite database."""

    path: str
    exists: bool
    journal_mode: str | None
    foreign_keys: bool | None
    user_version: int | None
    active_swarms: int
    total_swarms: int


def validate_member_name(name: str, *, allow_coordinator: bool = False) -> str:
    """Validate a Member handle against naming and reservation rules."""
    if not isinstance(name, str) or not MEMBER_NAME_RE.fullmatch(name):
        raise ValidationError(f"Invalid member name {name!r}: must match ^[a-z0-9][a-z0-9_-]{{0,23}}$")
    if name in RESERVED_MEMBER_NAMES:
        raise ValidationError(f"Member name {name!r} is reserved")
    if name == COORDINATOR_NAME and not allow_coordinator:
        raise ValidationError("Member name 'coordinator' is reserved for the Lead")
    return name


def validate_post_text(text: str) -> str:
    """Validate that Board post text is non-empty and within the 4096 UTF-8 byte cap."""
    if not isinstance(text, str) or not text.strip():
        raise ValidationError("Post text must be non-empty")
    encoded_len = len(text.encode("utf-8"))
    if encoded_len > MAX_POST_BYTES:
        raise ValidationError(f"Post text exceeds {MAX_POST_BYTES} UTF-8 bytes ({encoded_len} bytes)")
    return text


def _validate_plan_value(value: Any) -> Any:
    if isinstance(value, Mapping):
        clean: dict[str, Any] = {}
        for key, item in value.items():
            if not isinstance(key, str):
                raise ValidationError("Plan keys must be strings")
            if key.strip().lower() in FORBIDDEN_PLAN_KEYS:
                raise ValidationError(f"Plan must not contain status-tracking key {key!r}")
            clean[key] = _validate_plan_value(item)
        return clean
    if isinstance(value, (list, tuple)):
        return [_validate_plan_value(item) for item in value]
    return value


def validate_plan(plan: Mapping[str, Any]) -> dict[str, Any]:
    """Validate a structured Swarm Plan (JSON-serializable dict without status keys)."""
    if not isinstance(plan, Mapping):
        raise ValidationError("Plan must be a JSON object")
    clean = _validate_plan_value(plan)
    try:
        serialized = json.dumps(clean, allow_nan=False, separators=(",", ":"))
    except (TypeError, ValueError) as exc:
        raise ValidationError(f"Plan must be strictly JSON-serializable: {exc}") from exc
    parsed: dict[str, Any] = json.loads(serialized)
    return parsed
