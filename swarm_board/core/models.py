"""Pure stdlib domain models, constants, errors, and validators for Swarm Board."""

from __future__ import annotations

import json
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Literal

from .actions import ActionKind
from .plan_identity import plan_identity_problem

if TYPE_CHECKING:
    from .task_counts import TaskCount
    from .verdicts import RejectRound

SwarmState = Literal["active", "closed", "abandoned"]
MemberRole = Literal["coordinator", "worker", "verifier", "scout"]
WorkspacePolicy = Literal["inherit", "paths", "worktree"]
RunState = Literal["planned", "starting", "running", "stopped", "killed", "unknown"]
EndStatus = Literal["completed", "failed", "interrupted", "stale", "unknown"]
MessageKind = Literal["post", "brief", "control", "system"]
ThreadEventKind = Literal["start", "end", "reopen"]

VALID_SWARM_STATES: frozenset[str] = frozenset({"active", "closed", "abandoned"})
VALID_MEMBER_ROLES: frozenset[str] = frozenset({"coordinator", "worker", "verifier", "scout"})
VALID_WORKSPACE_POLICIES: frozenset[str] = frozenset({"inherit", "paths", "worktree"})
VALID_RUN_STATES: frozenset[str] = frozenset(
    {"planned", "starting", "running", "stopped", "killed", "unknown"}
)
VALID_END_STATUSES: frozenset[str] = frozenset({"completed", "failed", "interrupted", "stale", "unknown"})
VALID_MESSAGE_KINDS: frozenset[str] = frozenset({"post", "brief", "control", "system"})
VALID_THREAD_EVENT_KINDS: frozenset[str] = frozenset({"start", "end", "reopen"})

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
MAX_SEQ = 2**63 - 1  # the largest integer of SQLite
DEFAULT_MAX_LIVE_MEMBERS = 20
DEFAULT_RETENTION_DAYS = 30
DEFAULT_BUSY_TIMEOUT_MS = 5000


def with_step(problem: str, step: str) -> str:
    """The problem and then what to do next; a step in lower case goes on with the same sentence."""
    if not step:
        return problem
    if step[0].islower():
        return f"{problem}; {step}"
    return f"{problem}{'' if problem.endswith(('.', '…')) else '.'} {step}"


def first_of(labels: Sequence[str], limit: int = 10, *, more: str = "and {} more") -> str:
    """The first labels, each cut when it is long, and how many are left out."""
    shown = ", ".join(label if len(label) <= 60 else f"{label[:59]}…" for label in labels[:limit])
    return shown if len(labels) <= limit else f"{shown} {more.format(len(labels) - limit)}"


class SwarmBoardError(Exception):
    """Base error for Swarm Board core operations. `step`, when known, is what its reader can do next."""

    def __init__(self, problem: str = "", *, step: str = "") -> None:
        super().__init__(with_step(problem, step))
        self.problem, self.step = problem, step


class ValidationError(SwarmBoardError):
    """Raised when an input violates a Swarm Board domain constraint."""


@dataclass(frozen=True, slots=True)
class UnknownNames:
    """One text that was not stored because it calls names that are not on the roster."""

    text: str
    names: tuple[str, ...]
    # The place of the brief in its Wave, counted from 1, and its Member; None for a post.
    brief: int | None = None
    member: str | None = None


class PostTooLongError(ValidationError):
    """A text over the size of one post. Its owner says what can be done about it."""

    def __init__(self, size: int) -> None:
        super().__init__(f"Post text exceeds {MAX_POST_BYTES} UTF-8 bytes ({size} bytes)")
        self.size = size


class NoSuchPostError(ValidationError):
    """Evidence that names no post of this Board. Who knows the Board says which posts there are."""


def post_label(seq: int) -> str:
    return f"#{seq}" if seq <= MAX_SEQ else "a number too large for a post"


class UnknownNamesError(ValidationError):
    """Raised before anything is stored when a post or a brief calls names that are not on the roster."""

    def __init__(
        self, texts: tuple[UnknownNames, ...], roster: tuple[str, ...], live: tuple[str, ...]
    ) -> None:
        names = dict.fromkeys(name for text in texts for name in text.names)
        super().__init__("Not on the roster: " + ", ".join(f"@{name}" for name in names))
        self.texts = texts
        self.roster = roster
        self.live = live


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
    thread: str | None = None
    task: str | None = None
    manager: str | None = None  # the producer that leads it; the store sets it, never a call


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
    count: TaskCount | None = None


@dataclass(frozen=True, slots=True)
class ReadQuery:
    """Pagination and cursor options for reading Board messages."""

    since: int | None = None
    before_seq: int | None = None
    seqs: tuple[int, ...] | None = None
    limit: int = DEFAULT_READ_LIMIT
    advance_cursor: bool = True
    # Keep what the reader gets as Read receipts alone: a read from the end does not move the Cursor.
    hold_cursor: bool = False
    # The characters [start, end) of the one post in `seqs` that the reader gets; None is all of its text.
    part: tuple[int, int] | None = None


@dataclass(frozen=True, slots=True)
class RunBinding:
    """Lineage metadata for binding a Member Run on subagent_start or continue."""

    subagent_id: str
    child_session_id: str
    delegation_id: str | None = None
    parent_session_id: str | None = None
    process: str | None = None  # the Hermes process that announced the start; only it can send the stop
    manager_task: str | None = None  # the subagent that the host names as the parent; None is the Lead
    is_leaf: bool = False  # the host built it without the tool that starts others


@dataclass(frozen=True, slots=True)
class CheckinRequest:
    """Caller identity payload for Member Check-in."""

    conversation_id: str
    subagent_id: str
    child_session_id: str | None = None
    process: str | None = None  # as in RunBinding
    host_start: int | None = None  # when the host started this execution, if no Run came of it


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
    manager: str | None = None  # the Member that leads this one; None is the Lead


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
    last_activity_at: int | None = None
    last_action_kind: ActionKind | None = None
    awaits_stop: bool = False  # the Member's own session ended it, and the host's stop is still to come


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


# The row that keeps a line for a working Member across a restart (ADR 0013). It is no act of anybody, so
# History, the export and the activity list leave it out.
CALL_NOTICE_ACTION = "call_notice"
# The row that says what the Lead does now, one for each Swarm. It is a state and no event, so they leave it
# out too.
LEAD_ACTIVITY_ACTION = "lead_activity"
# The row with the newest count of one Plan task. Its unit is free text, so the same views leave it out.
TASK_COUNT_ACTION = "unit_count"  # `task_count` is already the number of tasks in a Plan revision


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
class ThreadEventRecord:
    """Persisted append-only Plan thread/task transition event."""

    id: int
    swarm_id: str
    thread_key: str
    task_key: str
    kind: ThreadEventKind
    at: int


@dataclass(frozen=True, slots=True)
class PostResult:
    """Outcome of appending a message to the Board."""

    message: MessageRecord
    rev: int
    warnings: tuple[str, ...]
    unknown_mentions: tuple[str, ...]  # only a system post can have any
    killed_mentions: tuple[str, ...]
    stopped_mentions: tuple[str, ...]
    # Reject rounds this post changed: empty unless it is a verifier's `[done]` verdict with REJECTs.
    reject_rounds: tuple[RejectRound, ...] = ()
    # The count that came with this post, and the task it was stored for.
    count: Mapping[str, Any] | None = None


@dataclass(frozen=True, slots=True)
class ReadResult:
    """Outcome of reading messages from the Board."""

    messages: tuple[MessageRecord, ...]
    head_seq: int
    rev: int
    cursor_before: int | None
    cursor_after: int | None
    has_more: bool
    # Where a read from the Cursor goes on inside its first post: the reader already got the text before it.
    resume_offset: int = 0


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


def is_name_of_the_lead(name: str) -> bool:
    """Whether a new Member with this name could be taken for the Lead."""
    return name == COORDINATOR_NAME or name.startswith(f"{COORDINATOR_NAME}-")


def validate_member_name(name: str, *, allow_coordinator: bool = False) -> str:
    """Validate a Member handle against naming and reservation rules."""
    if not isinstance(name, str) or not MEMBER_NAME_RE.fullmatch(name):
        raise ValidationError(f"Invalid member name {name!r}: must match ^[a-z0-9][a-z0-9_-]{{0,23}}$")
    if name in RESERVED_MEMBER_NAMES:
        raise ValidationError(f"Member name {name!r} is reserved")
    if name == COORDINATOR_NAME and not allow_coordinator:
        raise ValidationError("Member name 'coordinator' is reserved for the Lead")
    if name != COORDINATOR_NAME and is_name_of_the_lead(name):
        raise ValidationError(
            f"Member name {name!r} is reserved for the Lead, as every 'coordinator-' name is"
        )
    return name


def validate_post_text(text: str) -> str:
    """Validate that Board post text is non-empty and within the 4096 UTF-8 byte cap."""
    if not isinstance(text, str) or not text.strip():
        raise ValidationError("Post text must be non-empty")
    encoded_len = len(text.encode("utf-8"))
    if encoded_len > MAX_POST_BYTES:
        raise PostTooLongError(encoded_len)
    return text


def _validate_plan_value(value: Any) -> Any:
    if isinstance(value, Mapping):
        clean: dict[str, Any] = {}
        for key, item in value.items():
            if not isinstance(key, str):
                raise ValidationError("Plan keys must be strings")
            if key.strip().lower() in FORBIDDEN_PLAN_KEYS:
                raise ValidationError(
                    f"Plan must not contain status-tracking key {key!r}",
                    step="Remove it: the Board derives progress from posts and Runs.",
                )
            clean[key] = _validate_plan_value(item)
        return clean
    if isinstance(value, (list, tuple)):
        return [_validate_plan_value(item) for item in value]
    return value


def _stage_problem(stage: Any) -> str | None:
    if not isinstance(stage, Mapping):
        return "is not an object"
    name, position, total = (stage.get(key) for key in ("name", "position", "total"))
    if not isinstance(name, str) or not name.strip():
        return "has no name"
    if type(position) is not int or type(total) is not int:
        return "needs position and total as whole numbers"
    if not 1 <= position <= total:
        return f"has position {position} outside 1 to {total}"
    return None


def validate_written_plan(plan: Mapping[str, Any]) -> dict[str, Any]:
    """Validate a Plan that the Lead writes: `validate_plan` and its `stage`.

    A stored Plan can hold a `stage` of another meaning, so a write that only places a Member keeps it.
    """
    clean = validate_plan(plan)
    if "stage" in clean and (problem := _stage_problem(clean["stage"])) is not None:
        raise ValidationError(
            f"Plan stage {problem}",
            step='Send "stage": {"name": "Review", "position": 3, "total": 3} inside the plan, '
            "or leave stage out to show none.",
        )
    return clean


def validate_plan(plan: Mapping[str, Any]) -> dict[str, Any]:
    """Validate a structured Swarm Plan (JSON-serializable dict without status keys)."""
    if not isinstance(plan, Mapping):
        raise ValidationError("Plan must be a JSON object")
    clean = _validate_plan_value(plan)
    try:
        serialized = json.dumps(clean, allow_nan=False, separators=(",", ":"))
    except (TypeError, ValueError) as exc:
        raise ValidationError("Plan must be plain JSON", step="Leave out NaN and Infinity.") from exc
    parsed: dict[str, Any] = json.loads(serialized)
    problem = plan_identity_problem(parsed)
    if problem is not None:
        raise ValidationError(problem)
    return parsed
