"""The three Swarm Board tools: ``swarm_admin`` (Lead), ``swarm_post`` and ``swarm_read``."""

from __future__ import annotations

import json
import logging
import os
import re
import stat
import threading
import time
from bisect import bisect_left
from collections import OrderedDict
from collections.abc import Callable, Collection, Mapping, Sequence
from dataclasses import dataclass, replace
from functools import partial
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal, cast

from ..core import (
    COORDINATOR_NAME,
    DEFAULT_READ_LIMIT,
    MAX_POST_BYTES,
    MAX_READ_LIMIT,
    AuthorizationError,
    CheckinRequest,
    ConflictError,
    MemberRecord,
    MemberRole,
    MemberSpec,
    MessageDraft,
    MessageRecord,
    NotFoundError,
    PostResult,
    ReadQuery,
    ReadResult,
    SwarmBoard,
    SwarmRecord,
    SwarmSpec,
    WorkspacePolicy,
)
from ..core.advice import RUN_LIMIT, advisor_route, is_offered
from ..core.board import JobNamedMember, SeatLimitError, UnassignedSlotError, name_wave, seats_used
from ..core.db import JournalPolicy
from ..core.decisions import (
    GUARD_KINDS,
    MAX_DETAILS_BYTES,
    MAX_IMAGE_BYTES,
    MAX_IMAGES,
    OPTION_KEYS,
    ImageFile,
    is_classification,
    validate_image,
)
from ..core.division import CanLead, Division, LaneLead
from ..core.job_options import jobs_without_route, member_warning, settled_option
from ..core.jobs import is_job
from ..core.lane_state import load_lane
from ..core.member_groups import lane_leads
from ..core.member_models import (
    MemberRoute,
    RouteMap,
    allowed_routes,
    resolve_member_route,
    route_map,
    runs_on,
)
from ..core.models import (
    MAX_SEQ,
    MemberRunRecord,
    NoSuchPostError,
    PostTooLongError,
    UnknownNamesError,
    first_of,
)
from ..core.plan_labels import MAX_WORDS, long_labels
from ..core.plan_threads import (
    half_known_tasks,
    members_in_no_thread,
    ownerless_tasks,
    plan_has_threads,
    thread_labels,
)
from ..core.post_limit import PostLimitError
from ..core.projection import (
    CHECKPOINT_MARKER,
    DONE_MARKER,
    derive_overview,
    opening_marker,
    read_snapshot,
)
from ..core.task_counts import parse_count
from ..core.write_sets import git_owner as write_set_git_owner
from ..host_start import host_start_reader
from ..pane_news import tell_panes
from .config import (
    CHECKERS,
    LANES,
    OFF,
    PLUGIN_ID,
    DivisionSettings,
    SwarmSettings,
    _read_config,
    _scope_key,
    can_lead,
    may_nest,
    read_auto_resume,
    read_call_size,
    read_division_settings,
    read_resolved_language,
    read_routing_config,
    read_settings,
    read_work_pictures,
    resolve_lead_model,
    route_may_start,
    spawn_depth,
)
from .division_view import (
    LONGEST_LANE_NOTE,
    LONGEST_NOTE_IN_A_LANE,
    SUB_COORDINATOR,
    division_view,
    lane_note,
)
from .groups import BRIEF_TO_WRITE as BRIEF_TO_WRITE  # noqa: PLC0414 - explicit re-export for mypy --strict
from .groups import (
    GROUP_FIELDS,
    GroupMember,
    expand_groups,
    is_missing_brief,
    place_at_start,
    with_plan_tasks,
)
from .lane_brief import ROUTE as LANE_ROUTE
from .lane_brief import lane_lead
from .lane_calls import call_of_the_lead, lane_step
from .lane_lead import open_line, open_scouts
from .open_request_notice import LeadTurns, delivery_warnings
from .refusals import (
    DECISION_STEP,
    IDENTITY_STEP,
    ROSTER_STEP,
    RUNTIME_STEP,
    else_step,
    refusal_answer,
    refuse_fields,
    write_known,
)
from .refusals import Refusal as _Refusal
from .refusals import invalid as _invalid
from .status import (
    StatusReader,
    finished_members,
    git_owner,
    member_view,
    reject_round_view,
    seats_view,
    status_page,
)
from .unfinished_notice import LeftoverNotice, leftover_notice
from .unknown_names import unknown_names_answer

if TYPE_CHECKING:
    from .advice import Advice

logger = logging.getLogger(__name__)

TOOLSET = "swarm_board"

_MEMBER_ITEM: dict[str, Any] = {
    "type": "object",
    "properties": {
        "name": {
            "type": "string",
            "description": (
                "One Member: omit for a job-based name (coder-1), or give one for Plan ownership or "
                "@mentions in this call; a worker at start needs it and an own task when the Plan has "
                "threads. A group needs one, max 21 characters. ^[a-z0-9][a-z0-9_-]{0,23}$ with two "
                "consecutive ASCII letters."
            ),
        },
        "role": {"type": "string", "enum": ["worker", "verifier", "scout"]},
        "option": {
            "type": "string",
            "description": "Job of the Member: a delegate_task route, or a name in jobs of the routes action",
        },
        "workspace_policy": {
            "type": "string",
            "enum": ["inherit", "paths", "worktree"],
            "description": (
                "worktree is only declared: create it yourself, and name its path and base commit in the task"
            ),
        },
        "owned_paths": {"type": "array", "items": {"type": "string"}},
        "brief": {
            "type": "string",
            "description": (
                "Public assignment, safe for the whole Board (max 4096 UTF-8 bytes): its goal, and when it "
                "is done. It may call Members of the roster "
                "and of this call; put a name that is only text in backticks."
            ),
        },
        "thread": {
            "type": "string",
            "description": (
                "enlist, or a group at start: id or title of the Member's Plan thread "
                "(a new string adds the thread)"
            ),
        },
        "task": {
            "type": "string",
            "description": (
                "enlist only: id or title of the Member's task in that thread "
                "(assigns a matched task; a new string adds one; default: its name)"
            ),
        },
        **GROUP_FIELDS,
    },
    "required": ["brief"],
}

_DECISION: dict[str, Any] = {
    "type": "object",
    "description": (
        "ask: a new Decision needs title, summary, options and recommendation. With id, ask revises an open "
        "Decision: only the fields you give change, and null clears an optional one; a revision with "
        "only subject or blocks keeps the revision and tells nobody. withdraw: id and reason. "
        "check, in either, answers the operator's request to check whether a Decision still holds."
    ),
    "properties": {
        "id": {"type": "string", "description": "D3; omit it to ask a new Decision"},
        "title": {"type": "string", "description": "One line, max 120 characters"},
        "summary": {"type": "string", "description": "Max 600 characters"},
        "options": {
            "type": "array",
            "description": "2 to 5 options, keys A to E in order; the operator can always answer other",
            "items": {
                "type": "object",
                "properties": {
                    "key": {"type": "string", "enum": list(OPTION_KEYS)},
                    "label": {"type": "string", "description": "Max 80 characters"},
                    "consequence": {"type": "string", "description": "Max 300 characters"},
                },
            },
        },
        "recommendation": {
            "type": "object",
            "properties": {
                "option": {"type": "string", "enum": list(OPTION_KEYS)},
                "why": {"type": "string", "description": "Max 400 characters"},
            },
        },
        "details": {"type": "string", "description": "Optional Markdown, max 64 KiB"},
        "details_path": {
            "type": "string",
            "description": "Instead of details: absolute path of a UTF-8 file; its text is copied now",
        },
        "evidence": {
            "type": "array",
            "description": "At most 4 items",
            "items": {
                "type": "object",
                "properties": {
                    "kind": {"type": "string", "enum": ["link", "post"]},
                    "ref": {
                        "anyOf": [{"type": "string"}, {"type": "integer"}],
                        "description": "link: https:// URL; post: seq of a Board post, as an integer",
                    },
                    "caption": {"type": "string", "description": "Max 120 characters"},
                },
            },
        },
        "images": {
            "type": "array",
            "description": (
                "At most 4 pictures for the card, such as before and after; they are copied now. "
                "A revision that gives none keeps the old ones, and new ones replace them all"
            ),
            "items": {
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Absolute path of a PNG, JPEG or WebP file, max 1 MiB",
                    },
                    "caption": {
                        "type": "string",
                        "description": "Required, max 120 characters; it is also the alternative text",
                    },
                },
            },
        },
        "guard": {
            "type": "object",
            "description": "Set it when Hermes will still ask for approval as you act on the answer",
            "properties": {
                "kind": {"type": "string", "enum": list(GUARD_KINDS)},
                "note": {"type": "string", "description": "Max 200 characters"},
            },
        },
        "subject": {
            "type": "string",
            "description": "One line, max 24 characters; the operator filters by it, so reuse one in use",
        },
        "blocks": {
            "anyOf": [{"type": "string"}, {"type": "array", "items": {"type": "string"}}],
            "description": (
                "What waits for the answer: a list with one line per Decision, issue, pull request or piece "
                "of work, max 200 characters together. Leave it out when nothing waits"
            ),
        },
        "reason": {"type": "string", "description": "withdraw: why, max 200 characters"},
        "check": {
            "type": "string",
            "description": (
                "What a check found: one sentence, max 200 characters; only when status shows it waiting. "
                "ask with id and check alone: it still holds; with the corrected fields too: it changed; "
                "withdraw with check in place of reason: it no longer holds"
            ),
        },
    },
}

_DETAIL: dict[str, Any] = {
    "type": "string",
    "enum": ["short", "full"],
    "description": "status: short (default) counts the history; full has every row and field, in pages",
}
_AFTER: dict[str, Any] = {
    "type": "string",
    "description": "status: the next page; pass the arguments in next unchanged",
}

SWARM_ADMIN_SCHEMA: dict[str, Any] = {
    "name": "swarm_admin",
    "description": (
        "Lead-only. Plain delegate_task is enough for ordinary work: start a Swarm only when the user or a "
        "loaded skill asks for one. start: create the Swarm, Plan and Wave 1 Members in one call "
        "and get brief envelopes to paste into delegate_task goals. enlist: add Members for a later Wave. "
        "The brief of each Member is posted on the Board. "
        "plan: replace the structured Plan. title: rename the active Swarm. "
        "routes: the routes a Member can get now, and the jobs that need none; "
        "with member, the one suggested for it. "
        "status: who is live or unresolved and what each waits for, free seats, failures, Stall, open "
        "Decisions, and answers, notes and requests that still wait for you; "
        "detail=full pages through every Member, settled answer and setting. "
        "ask: file a Decision for the operator, or revise an open one; the answer comes in a later turn, "
        "so never wait for it. withdraw: take an open Decision back. "
        "kill: retire a Member for good; it does not pause or stop a process. "
        "close: post [done] and close the Swarm."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "action": {
                "type": "string",
                "enum": [
                    "start",
                    "enlist",
                    "plan",
                    "title",
                    "routes",
                    "status",
                    "ask",
                    "withdraw",
                    "kill",
                    "close",
                ],
            },
            "title": {"type": "string", "description": "start/title: short Swarm title; title: one line"},
            "goal": {"type": "string", "description": "start: overall goal"},
            "plan": {
                "type": "object",
                "description": (
                    "start/plan: structured Plan (no status fields). Words: goal title 4-8, summary up to "
                    "12, thread title 1-4, task 2-6. owner of a task: a Member name, or a list when several "
                    "must deliver it. Optional stage of the whole team, which only you "
                    'move: {"name": "Review", "position": 3, "total": 3}'
                ),
            },
            "members": {"type": "array", "items": _MEMBER_ITEM, "description": "start/enlist: Wave Members"},
            "member": {
                "type": "string",
                "description": (
                    "routes: the Member to suggest a route for. "
                    "kill: Member handle. Permanent, and its name never comes back. It does not pause or "
                    "stop a process. First secure the work: integrate or keep it, post ACCEPT @<name> on a "
                    "line of its own, and stop a resume that Hermes still owes."
                ),
            },
            "summary": {"type": "string", "description": "close: optional closing summary"},
            "decision": _DECISION,
            "detail": _DETAIL,
            "after": _AFTER,
        },
        "required": ["action"],
        "additionalProperties": False,
    },
}

SWARM_POST_SCHEMA: dict[str, Any] = {
    "name": "swarm_post",
    "description": (
        "Post to the Swarm Board as yourself (identity comes from the runtime, never from arguments). "
        "Use @name / @all mentions and #seq references; [checkpoint] and [done] mark progress. "
        "A name that is not on the roster refuses the post: put a name that is only text in backticks."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "text": {"type": "string", "description": "Post text (max 4096 UTF-8 bytes)"},
            "refs": {"type": "array", "items": {"type": "integer", "minimum": 1}},
            "key": {
                "type": "string",
                "description": (
                    "New id per [done] or verdict. After a timeout, cancel or interrupt, "
                    "repeat the call unchanged: stored once."
                ),
            },
            "count": {
                "type": "object",
                "description": (
                    "How far your Plan task is, only when its total is known: 78 of 80 screens. "
                    "The newest count replaces the last one, and a full one does not finish the task."
                ),
                "properties": {
                    "done": {"type": "integer", "minimum": 0},
                    "total": {"type": "integer", "minimum": 1},
                    "unit": {"type": "string", "description": "1 to 24 characters, such as screens"},
                    "task": {"type": "string", "description": "Its title or id, when you own several"},
                },
                "required": ["done", "total", "unit"],
                "additionalProperties": False,
            },
            "swarm_id": {"type": "string", "description": "Optional guard: must be your own Swarm"},
            "picture": {
                "type": "object",
                "description": (
                    "One PNG, JPEG or WebP, max 1 MiB, that shows the operator how the work looks now. It is "
                    "copied now, and the Swarm keeps its four newest. Crop out private data first."
                ),
                "properties": {
                    "path": {"type": "string", "description": "Absolute path"},
                    "caption": {
                        "type": "string",
                        "description": "What changed, max 120 characters; it is also the alternative text",
                    },
                },
                "required": ["path", "caption"],
                "additionalProperties": False,
            },
        },
        "required": ["text"],
        "additionalProperties": False,
    },
}

SWARM_READ_SCHEMA: dict[str, Any] = {
    "name": "swarm_read",
    "description": (
        "read (default): unread Board posts since your Cursor (or since/seqs), advancing the Cursor only "
        "over posts returned in full. tail (the newest posts) and before_seq (the posts before a number) "
        "read from the end and never move it. older, in your first read, says how many posts came before "
        "your Wave and the call that reads them; status=true adds the short status and gives way to "
        "posts when the result would exceed the budget. When something is left out, next has the "
        "arguments of the next call and cut_by the reason: limit, size, or part (a post too long for one "
        "result, unread until its last part). calls_you names the first unread post outside the result that "
        "calls you and the call that reads it. missing_seqs lists numbers that do not exist. "
        "status: the status alone, with no posts and no Cursor move; detail=full pages through every Member. "
        "checkin: direct children of the Lead can recover only their own slot, as assigned by the "
        "brief marker, a dispatch record or existing ownership."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "action": {"type": "string", "description": "read (default), status or checkin"},
            "since": {"type": "integer", "minimum": 0},
            "limit": {"type": "integer", "minimum": 1, "maximum": 100},
            "tail": {"type": "integer", "minimum": 1, "maximum": 100},
            "before_seq": {"type": "integer", "minimum": 1},
            "seqs": {"type": "array", "items": {"type": "integer", "minimum": 1}},
            "offset": {
                "type": "integer",
                "minimum": 0,
                "description": (
                    "Character offset into the first post of the result (requires since, seqs or before_seq, "
                    "where it is the last post); next has it when a post comes in parts."
                ),
            },
            "status": {"type": "boolean"},
            "detail": _DETAIL,
            "after": _AFTER,
            "swarm_id": {"type": "string", "description": "checkin: exact Swarm id from your brief marker"},
            "member": {"type": "string", "description": "checkin: assigned name from your brief marker"},
            "question": {"type": "string"},
        },
        "additionalProperties": False,
    },
}

# The fields that each action takes, beside `action`. Any other one is refused, never ignored.
ADMIN_FIELDS: dict[str, tuple[str, ...]] = {
    "start": ("title", "goal", "plan", "members"),
    "enlist": ("members",),
    "plan": ("plan",),
    "title": ("title",),
    "routes": ("member",),
    "status": ("detail", "after"),
    "ask": ("decision",),
    "withdraw": ("decision",),
    "kill": ("member",),
    "close": ("summary",),
}
READ_FIELDS: dict[str, tuple[str, ...]] = {
    "read": ("since", "limit", "tail", "before_seq", "seqs", "offset", "status", "swarm_id"),
    "status": ("detail", "after", "swarm_id"),
    "checkin": ("swarm_id", "member"),
    # Only the brief of a worker names it, and only where the operator has an advisor: no text of a tool does.
    "advice": ("question", "swarm_id"),
}

Handler = Callable[..., str]

DB_FILENAME = "swarm.db"
NO_SWARM_STEP = (
    "Plain delegate_task needs none. Start one only when the user or a loaded skill asks for a Swarm. "
    "If you led one, it is closed or another chat leads it."
)
ADMIN_FORBIDDEN = "swarm_admin is restricted to the Lead session"
_LOOK_AS_LEAD = 'Look with swarm_admin(action="status") before you repeat it.'
_LOOK_AS_MEMBER = "Look with swarm_read(tail=5) before you repeat it."
_LOOK_AT_POSTS = f"{_LOOK_AS_MEMBER} A call with a key can be repeated unchanged."
_CHECKIN_AGAIN = (
    "Repeat the same Check-in once: it is safe for your own slot. If it fails again, end your turn and "
    "report it in your final answer."
)
_ADMIN_STEP = (
    "A Member asks @coordinator with swarm_post for what it needs and goes on with its task. "
    "Any other subagent says it in its final answer."
)
_LEADS_A_LANE_STEP = (
    "@coordinator does this: tell it with swarm_post what you need. The state of your Lane is in "
    'swarm_read(action="status").'
)
SPOOFABLE_IDENTITY_KEYS = ("author", "as")
# Delegated children run with task_id == subagent id ("sa-<i>-<hex>", or "subagent-<i>-<hex>"
# before an id is assigned; agent/subagents/child_run.py). A Lead turn gets a random UUID instead
# (agent/turn_context.py), so a non-empty task_id alone does not mean "child".
CHILD_TASK_PREFIXES = ("sa-", "subagent-")
LIVE_RUN_STATES = frozenset({"planned", "starting", "running"})
# Every swarm_read result stays <= 8,000 chars, matching Hermes' per-result floor
# (_MIN_RESULT_SIZE_CHARS = 8_000 in tools/results.py, kept as a constant with no Hermes imports since
# no public context-window size reaches plugin tool handlers). Pending posts win over optional status: if
# the result with status (+ the first post, when any) exceeds this budget, status is replaced with a short
# status_error. If one post still exceeds the budget (or offset > 0), its text is cut and `next` goes on
# with it. If a useful part of the text does not fit either, missing_seqs goes out alone and `next` has the
# post; without missing numbers, the post gives up its mentions and then its refs, named in `omitted`. So
# every serialized result stays within READ_RESULT_BUDGET_CHARS.
# Known limit: Hermes' per-turn batch total floor (16,000 chars across parallel calls) is not covered.
READ_RESULT_BUDGET_CHARS = 8_000
ADMIN_STATUS_LIMIT_BYTES = 12_000  # the status of swarm_admin, with all that stands around it
_READ_STATUS_CALL = 'swarm_read(action="status")'
MAX_POST_REFS = 64
_SPARE_CHARS = 256  # left free in a page of several posts, and beside a status, which the read can change
_LEAST_PART_CHARS = 256  # the least text of a cut post, so that no post takes thousands of calls
_STATUS_GAVE_WAY = {
    "status_error": f"status omitted: it does not fit beside these posts; call {_READ_STATUS_CALL}"
}
_SINCE_FORM = 'Use the last number you read, for example {"since": 12}.'
_SEQS_FORM = f'Use up to {MAX_READ_LIMIT} post numbers, for example {{"seqs": [12, 15]}}.'
_TAIL_FORM = f'Use the number of posts, up to {MAX_READ_LIMIT}, for example {{"tail": 10}}.'
_BEFORE_FORM = 'Use the first number you read, for example {"before_seq": 12}.'
_OFFSET_FORM = 'Use the arguments in next, or read the post from its start with {"seqs": [12]}.'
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


def _dumps(payload: Mapping[str, Any]) -> str:
    return json.dumps(payload, ensure_ascii=False, default=str)


def _run(body: Callable[[], dict[str, Any]]) -> str:
    """Run a tool body and always return a JSON string; nothing escapes to Hermes."""
    try:
        return _dumps({"ok": True, **body()})
    except UnknownNamesError as exc:
        return _dumps(unknown_names_answer(exc, READ_RESULT_BUDGET_CHARS))
    except Exception as exc:
        return _dumps(refusal_answer(exc))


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


def _args(raw: Any) -> Mapping[str, Any]:
    if raw is None:
        return {}
    if not isinstance(raw, Mapping):
        raise _invalid("arguments must be a JSON object")
    spoofed = [key for key in SPOOFABLE_IDENTITY_KEYS if key in raw]
    if spoofed:
        raise _invalid(f"identity comes from the runtime, never from arguments; remove {', '.join(spoofed)}")
    return raw


def _refuse_other_fields(
    tool: Mapping[str, Any],
    args: Mapping[str, Any],
    action: str,
    fields: Mapping[str, Sequence[str]],
    *,
    hint: str = "",
) -> None:
    what = f'{tool["name"]}(action="{action}")'
    refuse_fields(what, args, ("action", *fields[action]), tool["parameters"]["properties"], hint=hint)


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


def _require_briefs(specs: Sequence[MemberSpec]) -> None:
    missing = [
        f"@{spec.name}" if spec.name else f"members[{place}]"
        for place, spec in enumerate(specs)
        if is_missing_brief(spec.brief)
    ]
    if missing:
        raise _invalid(
            f"No public brief: {', '.join(missing)}.",
            "Nobody was added. Give each new Member a brief that the whole Board may read: its goal, and "
            "when it is done.",
        )


def _member_specs(call: _AdminCall, swarm_id: str | None = None) -> tuple[MemberSpec, ...]:
    raw = call.args.get("members")
    if raw is None:
        return ()
    if not isinstance(raw, list):
        raise _invalid("members must be a list of objects")
    entries = expand_groups(
        raw,
        tuple(_MEMBER_ITEM["properties"]),
        [m.name for m in call.board.list_members(swarm_id)] if swarm_id else None,
        most=call.settings.max_live_members,
        portuguese=read_resolved_language(call.ctx) == "pt-BR",
    )
    specs: list[MemberSpec] = []
    for item, _, home, is_grouped in entries:
        given = item.get("name")
        name = given.strip() if isinstance(given, str) else ""
        request = partial(GroupMember, home=home) if is_grouped else MemberSpec if name else JobNamedMember
        brief = item.get("brief")
        if brief is not None and not isinstance(brief, str):
            raise _invalid(f"brief for member {name!r} must be a string")
        thread, task = item.get("thread"), item.get("task")
        for key, value in (("thread", thread), ("task", task)):
            if value is not None and not isinstance(value, str):
                raise _invalid(f"{key} for member {name!r} must be a string")
        specs.append(
            request(
                name=name,
                role=cast(MemberRole, _opt_str(item, "role") or "worker"),
                option_hint=_opt_str(item, "option"),
                workspace_policy=cast(WorkspacePolicy, _opt_str(item, "workspace_policy") or "inherit"),
                owned_paths=_str_tuple(item.get("owned_paths"), "owned_paths"),
                brief=brief,
                thread=thread,
                task=task,
            )
        )
    _require_briefs(specs)
    for index, (spec, entry) in enumerate(zip(tuple(specs), entries, strict=True)):
        is_unreadable = not spec.name and "name" in entry.item
        if is_unreadable or (spec.name and not re.search(r"[a-z]{2,}", spec.name)):
            used = {m.name for m in call.board.list_members(swarm_id)} if swarm_id else set()
            specs[index] = JobNamedMember(name="", role=spec.role, option_hint=spec.option_hint)
            suggestion = name_wave(specs, used)[index].name
            portuguese = read_resolved_language(call.ctx) == "pt-BR"
            if is_unreadable and portuguese:
                raise _invalid(
                    f"{entry.where}.name está vazio ou não é um texto",
                    f"Use {suggestion}, que está livre, ou omita name.",
                )
            if is_unreadable:
                raise _invalid(
                    f"{entry.where}.name is empty or not a text",
                    f"Use {suggestion}, which is free, or leave name out.",
                )
            if portuguese:
                raise _invalid("O nome precisa de duas letras ASCII consecutivas", f"Use {suggestion}.")
            raise _invalid("Member name needs two consecutive ASCII letters", f"Try {suggestion}.")
    return tuple(specs)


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
    db = SwarmDB(path, journal_policy=policy, host_start=host_start_reader(path), on_commit=tell_panes)
    return SwarmBoard(
        db,
        clock=_clock(ctx),
        max_live_members=settings.max_live_members,
        stall_minutes=settings.stall_minutes,
    )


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


_WORKTREE_NOTE = (
    " Your worktree is declared, not checked: before your first write, confirm that your folder and its base "
    "commit are the ones in your task. If they are missing or wrong, write nothing and tell @coordinator."
)


def _declared_worktree_notes(wave: Sequence[MemberRecord], division: Division) -> list[str]:
    in_lanes = {name for _, *names in division.lanes for name in names}
    in_lane, direct = "", ""
    for m in wave:
        if m.workspace_policy == "worktree" and m.name in in_lanes:
            in_lane += f", @{m.name}"
        elif m.workspace_policy == "worktree":
            direct += f", @{m.name}"
    asked = (
        (direct, "Before you dispatch, create each one and put its path and base commit in the task."),
        (
            in_lane,
            "Before you start their Lane, create each one, and post its path and base commit with the @name "
            "of its Member.",
        ),
    )
    return [
        f"Declared worktree: {names[2:]}. The plugin created and checked no folder. {ask}"
        for names, ask in asked
        if names
    ]


_ADVICE_OFFER = (
    ' If you are stuck, swarm_read(action="advice", question="...") sends your history to the operator\'s '
    f"advisor model and returns one suggested next step; at most {RUN_LIMIT} times in this Run."
)


def _advice_offers(ctx: Any, members: Sequence[MemberRecord], routes: Sequence[MemberRoute]) -> set[str]:
    """The workers whose brief can offer advice: the advisor is at the provider of their own route."""
    config = _read_config(ctx)
    pairs = zip(members, routes, strict=True)
    workers = {m.name: r.option or r.default_route for m, r in pairs if m.role == "worker"}
    offered = {route for route in set(workers.values()) if is_offered(config, route)}
    return {name for name, route in workers.items() if route in offered}


def _envelope_header(swarm_id: str, name: str, role: str, brief_seq: int | None, workspace_note: str) -> str:
    brief_note = (
        f" Your assignment is public on the Board as brief #{brief_seq}." if brief_seq is not None else ""
    )
    finish = (
        "Independent first pass: end with [checkpoint] comparison pending, no [done]. Else [done] with "
        "#seq refs when all is checked."
        if role == "verifier"
        else "Post [checkpoint] for a checked result or a blocker, and [done] with #seq refs only when all "
        "is finished."
    )
    return (
        f"{marker(swarm_id, name)} You are @{name} ({role}).{brief_note}"
        " Coordinate only through "
        "swarm_post and swarm_read (if deferred, tool_describe then tool_call). If not_bound, "
        f'call swarm_read(action="checkin", swarm_id="{swarm_id}", member="{name}"). {finish}'
        f"{workspace_note}"
    )


def _refuse_oversized_headers(ctx: Any, members: Sequence[MemberSpec], form: str) -> None:
    """Refuse a write set whose envelope header would pass the post limit, before anything is stored.

    Measured with the longest values the stored Member can get: a 12-hex Swarm id, an 8-digit brief
    number and, for a Member that does not own git, a 24-character owner name.
    """
    has_advisor = advisor_route(_read_config(ctx)) is not None
    may_lead = form != OFF and any(spec.role != "worker" for spec in members)
    longest = LONGEST_NOTE_IN_A_LANE if form == LANES else LONGEST_LANE_NOTE
    for spec in members:
        if spec.workspace_policy != "paths":
            continue
        name = "x" * 24 if isinstance(spec, JobNamedMember) else spec.name
        owner = name if write_set_git_owner([(name, spec.owned_paths)]) else "x" * 24
        offer = _ADVICE_OFFER if has_advisor and spec.role == "worker" else ""
        lane = longest if may_lead and spec.role == "worker" else ""
        note = f"{lane}{offer}{_write_set_note(name, spec.owned_paths, owner)}"
        header = _envelope_header("sw_000000000000", name, spec.role, 99_999_999, note)
        if len(header.encode("utf-8")) > MAX_POST_BYTES:
            raise _invalid(
                f"The envelope header of @{spec.name} would pass the {MAX_POST_BYTES}-byte post limit with "
                "its write set",
                "List fewer, broader paths.",
            )


def _brief_envelope(  # noqa: PLR0913 - keyword-only
    swarm_id: str,
    member: MemberRecord,
    *,
    option: str | None = None,
    git_owner: str | None = None,
    first_note: str = "",
    role: str | None = None,
) -> dict[str, Any]:
    role = role or member.role
    tag = marker(swarm_id, member.name)
    workspace_note = _WORKTREE_NOTE if member.workspace_policy == "worktree" else ""
    if member.workspace_policy == "paths" and git_owner is not None:
        workspace_note = _write_set_note(member.name, member.owned_paths, git_owner)
    header = _envelope_header(swarm_id, member.name, role, member.brief_seq, f"{first_note}{workspace_note}")
    return {
        "member": member.name,
        "role": role,
        "option_hint": member.option_hint,
        "option": option,
        "brief_seq": member.brief_seq,
        "marker": tag,
        "header": header,
    }


def _brief_envelopes(
    ctx: Any,
    swarm_id: str,
    wave: Sequence[tuple[MemberRecord, MemberRoute]],
    owner: str | None,
    division: Division,
) -> list[dict[str, Any]]:
    """One envelope for each Member of a Wave that the Lead dispatches."""
    offers = _advice_offers(ctx, [m for m, _ in wave], [route for _, route in wave])
    leads = {lead: members for lead, *members in division.groups}
    above = {lead for lead, *_ in division.lanes}
    return [
        _brief_envelope(
            swarm_id,
            m,
            option=route.option,
            git_owner=owner,
            first_note=lane_note(leads.get(m.name, ())) + (_ADVICE_OFFER if m.name in offers else ""),
            role=SUB_COORDINATOR if m.name in above else None,
        )
        for m, route in wave
        if m.manager is None
    ]


def wave_warnings(
    wave: Sequence[MemberRecord],
    live: Sequence[MemberRecord],
    settings: SwarmSettings,
    *,
    routes: Sequence[MemberRoute] = (),
) -> list[str]:
    """Warn about a possible joint dispatch, including still-live writers on the same checkout."""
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
        names = ", ".join(sorted(m.name for m in wave if m.role in {"worker", "verifier"}))
        warnings.append(
            f"If you dispatch {names} in one delegate_task call, "
            "you mix producer (worker) and verifier Members while "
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
            "If you dispatch these Members in one delegate_task call, "
            f"{len(writers)} writer Members ({names}) will write to the same checkout "
            "while delegation.worktree_isolation is false, which risks git lock and build-cache "
            'collisions. Choose one: declare disjoint write sets (workspace_policy "paths" with '
            "owned_paths for every writer), dispatch one writer per wave, create a git worktree per writer "
            'and declare it (workspace_policy "worktree"), or enable delegation.worktree_isolation.'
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
            raise _Refusal("not_found", "No active Swarm for this Lead session.", NO_SWARM_STEP)
        return swarm


@dataclass(frozen=True, slots=True)
class _WaveRouting:
    """One reading of the configuration, for a Wave before it is stored and after its Members have names."""

    mode: str
    delegation: RouteMap
    lead_model: str | None

    def of_mode(self) -> MemberRoute:
        return resolve_member_route(self.mode, self.delegation, self.lead_model)

    def settle(self, spec: MemberSpec) -> MemberSpec:
        hint = settled_option(self.delegation, spec.option_hint)
        route = resolve_member_route(self.mode, self.delegation, self.lead_model, hint, member=spec.name)
        return replace(spec, option_hint=hint, option=route.option)

    def of_wave(self, wave: Sequence[MemberRecord]) -> tuple[MemberRoute, ...]:
        return tuple(self._of_member(member.name, member.option_hint) for member in wave)

    def _of_member(self, name: str, hint: str | None) -> MemberRoute:
        route = resolve_member_route(self.mode, self.delegation, self.lead_model, hint, member=name)
        return replace(route, warning=member_warning(route, self.delegation, hint, name))


Lack = Literal["middleware", "switch", "depth", "route"]


@dataclass(frozen=True, slots=True)
class DivisionInEffect:
    form: str  # what this Hermes can do of the asked one
    lacks: tuple[Lack, ...] = ()  # all that keeps it from being the setting


def division_in_effect(form: str, routing: _WaveRouting) -> DivisionInEffect:
    from .middleware import dispatch_enforcement_missing  # noqa: PLC0415 - it imports this

    if form == OFF:
        return DivisionInEffect(OFF)
    delegation = routing.delegation.delegation
    depth = spawn_depth(delegation)
    holds: dict[Lack, bool] = {
        "middleware": dispatch_enforcement_missing(),
        "switch": not may_nest(delegation),
        "depth": depth < _depth_for(form),
        "route": form == LANES and not route_may_start(delegation, _route_of_a_sub_coordinator(routing)),
    }
    lacks = tuple(lack for lack, it_does in holds.items() if it_does)
    if not lacks:
        return DivisionInEffect(form)
    is_off = holds["middleware"] or holds["switch"] or depth < _depth_for(CHECKERS)
    return DivisionInEffect(OFF if is_off else CHECKERS, lacks)


def _depth_for(form: str) -> int:
    return 3 if form == LANES else 2


def _dividing(call: _AdminCall, routing: _WaveRouting) -> DivisionSettings:
    """How this call divides. By default only as far as Hermes allows, without a word. A form that the
    operator set is tried, so that the answer says what is missing."""
    wanted = read_division_settings(call.ctx)
    found = division_in_effect(wanted.form, routing)
    return wanted if wanted.is_set and "middleware" not in found.lacks else replace(wanted, form=found.form)


def _route_of_a_sub_coordinator(routing: _WaveRouting) -> str | None:
    route = routing.settle(MemberSpec(name="-", role="scout", option_hint=LANE_ROUTE)).option
    return route or routing.of_mode().default_route


def _can_lead_lanes(routing: _WaveRouting) -> bool:
    return can_lead(routing.delegation.delegation, _route_of_a_sub_coordinator(routing), levels=2)


def division_report(ctx: Any) -> dict[str, Any]:
    """For doctor: what the setting asks for, what a new Swarm gets, and all that keeps Hermes from more."""
    wanted, routing = read_division_settings(ctx), _routing(ctx, read_settings(ctx), "")
    found = division_in_effect(wanted.form, routing)
    reasons: dict[Lack, str] = {
        "middleware": "This Hermes has no plugin middleware, which a division needs.",
        "switch": "delegation.orchestrator_enabled is off, so no subagent starts another.",
        "depth": f"delegation.max_spawn_depth is {spawn_depth(routing.delegation.delegation)}: a producer "
        "needs 2 to start its checkers, a sub-coordinator 3.",
        "route": f"The route {_route_of_a_sub_coordinator(routing)!r} of a sub-coordinator may start no "
        "subagents.",
    }
    return {
        "setting": wanted.form,
        "is_default": not wanted.is_set,
        "in_effect": found.form,
        "reasons": [reasons[lack] for lack in found.lacks],
        "to_allow_it": _how_to_allow(wanted.form, found.lacks, _profile(ctx)) if found.lacks else None,
        "lane_size": wanted.lane_size,
    }


def _how_to_allow(form: str, lacks: Collection[Lack], profile: str) -> str:
    """All steps at once, so that following them once is enough."""
    if "middleware" in lacks:
        return "update Hermes, since no command helps before that. Then run doctor again."
    settings: dict[Lack, str] = {
        "switch": "orchestrator_enabled true",
        "depth": f"max_spawn_depth {_depth_for(form)}",
    }
    commands = " && ".join(
        f"hermes -p {profile} config set delegation.{setting}"
        for lack, setting in settings.items()
        if lack in lacks
    )
    # The reason about the route is the last one, so that "its" is that route.
    route = (
        "add delegation to its toolsets in delegation.backends.model_map.options" if "route" in lacks else ""
    )
    if not commands:
        return f"{route}."
    then = "Then start a new session and a new Swarm."
    return f"{route}, and run {commands}. {then}" if route else f"{commands}. {then}"


def _who_can_lead(form: str, routing: _WaveRouting) -> CanLead | None:
    """Whether Hermes lets a producer start Members, by the route that it asked for. None: do not divide."""
    if form == OFF:
        return None

    def on_its_route(hint: str | None) -> bool:
        route = resolve_member_route(routing.mode, routing.delegation, routing.lead_model, hint, member="-")
        return can_lead(routing.delegation.delegation, route.option or route.default_route)

    return on_its_route


def _who_leads_lanes(call: _AdminCall, dividing: DivisionSettings, routing: _WaveRouting) -> LaneLead | None:
    """What makes a sub-coordinator, or None: the form is another one, or Hermes nests less deep."""
    if dividing.form != LANES or not _can_lead_lanes(routing):
        return None
    portuguese = read_resolved_language(call.ctx) == "pt-BR"
    return lane_lead(routing.settle, size=dividing.lane_size, portuguese=portuguese)


def _lane_notes(
    form: str, wave: Sequence[MemberRecord], division: Division | None, lead: LaneLead | None
) -> list[str]:
    """Why the form `lanes` did less than one may expect. `division` is None in a Swarm without one."""
    if division is None or form != LANES:
        return []
    if lead is None and len(division.groups) > 1:
        return [
            "No Lane was formed: a sub-coordinator needs delegation.max_spawn_depth of 3 or more and a route "
            "that may start subagents. Each producer starts its own checkers."
        ]
    producers = {m.name for m in wave if m.role == "worker"}
    all_lead = producers <= {lead for lead, *_ in division.groups}
    if len(producers) > 1 and not all_lead and all(m.role != "verifier" for m in wave):
        return ["Enlist the checkers in the same call, and each producer starts its own."]
    return []


def _shown_members(wave: Sequence[MemberRecord], division: Division) -> list[dict[str, Any]]:
    above = {lead for lead, *_ in division.lanes}
    return [member_view(m) | ({"role": SUB_COORDINATOR} if m.name in above else {}) for m in wave]


def _wave_routing(call: _AdminCall) -> _WaveRouting:
    return _routing(call.ctx, call.settings, call.caller.session_id)


def _routing(ctx: Any, settings: SwarmSettings, lead_session_id: str) -> _WaveRouting:
    delegation, model_section = read_routing_config(ctx)
    lead_model = resolve_lead_model(_storage_scope(ctx), lead_session_id, model_section)
    return _WaveRouting(settings.member_models, route_map(delegation), lead_model)


def producer_tasks(ctx: Any, board: SwarmBoard, swarm: SwarmRecord, names: Sequence[str]) -> dict[str, str]:
    """The whole task text of each producer of a Lane: the header that the Lead would send for it."""
    return {e["member"]: str(e["header"]) for e in _producer_envelopes(ctx, board, swarm, names)}


def _producer_envelopes(
    ctx: Any, board: SwarmBoard, swarm: SwarmRecord, names: Collection[str]
) -> list[dict[str, Any]]:
    """Of producers that are on the roster already, by who leads them now and whom they lead."""
    roster = board.list_members(swarm.id)
    wave = [m for m in roster if m.name in names]
    routes = _routing(ctx, read_settings(ctx), swarm.lead_session_id).of_wave(wave)
    offers = _advice_offers(ctx, wave, routes)
    owner = git_owner(roster)

    def note(member: MemberRecord) -> str:
        led = [m.name for m in roster if m.manager == member.name and m.run_state != "killed"]
        return lane_note(led, member.manager) + (_ADVICE_OFFER if member.name in offers else "")

    return [
        _brief_envelope(swarm.id, m, option=route.option, git_owner=owner, first_note=note(m))
        for m, route in zip(wave, routes, strict=True)
    ]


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


def _wave_notes(
    mode_route: MemberRoute, wave: Sequence[MemberRecord], routes: Sequence[MemberRoute]
) -> list[str]:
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
    ran = [
        (m.option_hint, route.option or route.default_route) for m, route in zip(wave, routes, strict=True)
    ]
    if jobs := [job for job in dict.fromkeys(job for job, on in ran if job != on) if job and is_job(job)]:
        notes.append(
            f"Jobs that run on {runs_on(mode_route)}, not on a route of their own: {', '.join(jobs)}."
        )
    return notes


def _ownerless_warnings(call: _AdminCall, plan: Mapping[str, Any], names: set[str]) -> list[str]:
    portuguese = read_resolved_language(call.ctx) == "pt-BR"
    found = (
        (
            "Tarefas do Plano sem dono" if portuguese else "Plan tasks without an owner",
            ownerless_tasks(plan, names),
        ),
        (
            "Tarefas do Plano que esperam um nome que não está no Swarm"
            if portuguese
            else "Plan tasks that wait for a name that is not on the roster",
            half_known_tasks(plan, names),
        ),
    )
    return [f"{label}: {', '.join(tasks)}" for label, tasks in found if tasks]


_LABEL_NAMES = {
    "en": {
        "goal title": ("goal title", "goal titles"),
        "summary": ("summary", "summaries"),
        "thread title": ("thread title", "thread titles"),
        "task": ("task label", "task labels"),
    },
    "pt-BR": {
        "goal title": ("título do objetivo", "títulos do objetivo"),
        "summary": ("resumo", "resumos"),
        "thread title": ("título de frente", "títulos de frente"),
        "task": ("tarefa", "tarefas"),
    },
}
_LABEL_EXAMPLE_CHARS = 60


def _label_advice(call: _AdminCall, previous: Mapping[str, Any], plan: Mapping[str, Any]) -> list[str]:
    """At most one line, for all the labels that this call brought over the guide length."""
    found = long_labels(previous, plan)
    if not found:
        return []
    portuguese = read_resolved_language(call.ctx) == "pt-BR"
    names = _LABEL_NAMES["pt-BR" if portuguese else "en"]
    counts = [(kind, most, sum(of == kind for of, _ in found)) for kind, most in MAX_WORDS.items()]
    over = "{} {} acima de {} palavras" if portuguese else "{} {} over {} words"
    kinds = ", ".join(over.format(n, names[kind][n > 1], most) for kind, most, n in counts if n)
    example = found[0][1]
    if len(example) > _LABEL_EXAMPLE_CHARS:
        example = f"{example[: _LABEL_EXAMPLE_CHARS - 1]}…"
    if portuguese:
        return [
            f'Longo para o painel: {kinds}, como "{example}". Tudo foi guardado inteiro; '
            "use menos palavras nos próximos rótulos."
        ]
    return [
        f'Long for the pane: {kinds}, such as "{example}". All are stored whole; '
        "use fewer words in the next labels."
    ]


def _require_threads(
    call: _AdminCall, plan: Mapping[str, Any], members: Sequence[MemberSpec], names: set[str]
) -> None:
    if not plan_has_threads(plan):
        return
    workers = [m for m in members if m.role == "worker" and m.thread is None]
    unnamed = any(isinstance(m, JobNamedMember) for m in workers)
    missing = members_in_no_thread(plan, [m.name for m in workers if m.name])
    if not missing and not unnamed:
        return
    portuguese = read_resolved_language(call.ctx) == "pt-BR"
    labels = [f"@{name}" for name in missing]
    if unnamed:
        labels.append("worker sem nome" if portuguese else "unnamed worker")
    more = "e mais {}" if portuguese else "and {} more"
    handles = first_of(labels, more=more)
    threads = first_of(thread_labels(plan), more=more)
    tasks = first_of(ownerless_tasks(plan, names), more=more)
    if portuguese:
        advice = (
            "Informe name e atribua uma tarefa com owner no start ou informe thread no enlist."
            if unnamed
            else "Defina owner no start ou informe thread no enlist."
        )
        raise _invalid(
            f"Workers sem tarefa: {handles}",
            f"{advice} Frentes: {threads}. Tarefas sem dono: {tasks or 'nenhuma'}.",
        )
    advice = (
        "Give each worker a name and set a task owner at start, or supply thread at enlist."
        if unnamed
        else "Set owner at start or supply thread at enlist."
    )
    raise _invalid(
        f"Workers without a task: {handles}",
        f"{advice} Threads: {threads}. Plan tasks without an owner: {tasks or 'none'}.",
    )


def _reload_roster(
    board: SwarmBoard, swarm_id: str
) -> tuple[tuple[MemberRecord, ...], dict[str, MemberRecord]]:
    roster = board.list_members(swarm_id)
    return roster, {m.name: m for m in roster}


def _seats(count: int) -> str:
    return "1 seat" if count == 1 else f"{count} seats"


def _no_room(call: _AdminCall, full: SeatLimitError, swarm: SwarmRecord | None = None) -> _Refusal:
    """The refusal of a Wave: the seats to free for all of it, and the two ways out."""
    seats = seats_view(full.limit, full.used)
    head = (
        f"This Wave needs {_seats(full.wanted)} and {full.free} of {full.limit} are free (max_live_members, "
        f"{full.used} in use). Nobody was enlisted."
    )
    split = f"Split the Wave: enlist at most {full.free} now, and the rest when seats are free."
    if swarm is None:  # before the Swarm there is nobody to retire
        return _Refusal("conflict", head, split, seats=seats, missing=full.missing)
    to_free = _seats(full.missing)
    if full.free:
        ways = f"{split} All of it fits when you free {to_free}."
    elif full.wanted == 1:
        ways = f"It fits when you free {to_free}."
    else:
        ways = (
            "Split the Wave, or free seats for all of it. One Member of it fits when you free "
            f"{_seats(full.missing - full.wanted + 1)}, all of it when you free {to_free}."
        )
    names = finished_members(call.board, swarm, call.settings, _now(call.ctx))
    retire = "No Member can be retired yet: none is finished with its work accepted and nobody waiting."
    if names:
        retire = (
            "Secure their delivery and retire finished Members with "
            f'swarm_admin(action="kill", member="<name>"): {first_of(names)}.'
        )
        if len(names) < full.missing:
            retire += f" That frees {len(names)}."
    return _Refusal("conflict", f"{head} {ways}", retire, seats=seats, missing=full.missing, can_retire=names)


def _next_step(wave: Sequence[MemberRecord], warnings: Sequence[str]) -> dict[str, str]:
    """What a Wave still needs: enlisting starts nobody."""
    if not wave:
        return {}
    names = ", ".join(m.name if m.brief_seq is None else f"{m.name} (brief #{m.brief_seq})" for m in wave)
    first = "Read the warnings first. Then send" if warnings else "Send"
    send = f"{first} all of them in one delegate_task call: one task for each"
    if len(wave) == 1:
        send = f"{first} it with delegate_task"
    return {
        "next_step": f"Nothing was started yet. Enlisted, in order: {names}. {send}, with its header at the "
        "start of the goal, and with its option when it has one."
    }


def _admin_start(call: _AdminCall) -> dict[str, Any]:
    title = _req_str(call.args, "title")
    members = _member_specs(call)
    routing = _wave_routing(call)
    dividing = _dividing(call, routing)
    _refuse_oversized_headers(call.ctx, members, dividing.form)
    existing = call.board.get_active_swarm_for_lead(call.caller.session_id)
    if existing is not None:
        raise _Refusal(
            "conflict",
            f"This Lead session already has active Swarm {existing.id}",
            'Go on with it, or close it with swarm_admin(action="close") before you start another.',
            swarm_id=existing.id,
        )
    plan = _opt_mapping(call.args, "plan")
    plan, members = place_at_start(plan, with_plan_tasks(plan or {}, members))
    mode_route = routing.of_mode()
    resolved_members = tuple(map(routing.settle, members))
    _require_threads(call, plan or {}, members, {COORDINATOR_NAME, *(m.name for m in members)})
    brief_warnings: list[str] = []
    divided: list[Division] = []
    may_divide = _who_can_lead(dividing.form, routing)
    leads_lanes = _who_leads_lanes(call, dividing, routing)
    spec = SwarmSpec(
        title=title,
        lead_session_id=call.caller.session_id,
        lead_conversation_id=call.lead_conversation_id,
        profile=_profile(call.ctx),
        goal=_opt_str(call.args, "goal"),
        plan=plan,
        surface=_surface(call.ctx),
        members=resolved_members,
        max_live_members=call.settings.max_live_members,
        member_models=mode_route.mode,
    )
    try:
        swarm = call.board.create_swarm(
            spec,
            member_models_effective=mode_route.effective_mode,
            warnings=brief_warnings,
            can_lead=may_divide,
            divided=divided,
            lane_lead=leads_lanes,
        )
    except SeatLimitError as full:
        raise _no_room(call, full) from full
    _, by_name = _reload_roster(call.board, swarm.id)
    division = divided[0] if divided else Division()
    wave = [by_name[m.name] for m in name_wave(resolved_members, set())]
    wave += [by_name[lead] for lead, *_ in division.lanes]
    member_routes = routing.of_wave(wave)
    direct = [m for m in wave if m.manager is None]  # whom the Lead dispatches
    warnings = [
        *wave_warnings(direct, wave, call.settings, routes=(mode_route, *member_routes)),
        *_ownerless_warnings(call, swarm.plan, set(by_name)),
        *brief_warnings,
    ]
    directive_line = directive(swarm.id)
    if call.pending_directives is not None:
        call.pending_directives.record(_storage_scope(call.ctx), call.caller.session_id, directive_line)
    owner = git_owner(wave)
    return {
        "swarm_id": swarm.id,
        "title": swarm.title,
        "rev": swarm.rev,
        "directive": directive_line,
        "seats": seats_view(call.settings.max_live_members, seats_used(wave)),
        "members": _shown_members(wave, division),
        "brief_envelopes": _brief_envelopes(
            call.ctx, swarm.id, list(zip(wave, member_routes, strict=True)), owner, division
        ),
        **division_view(division, by_name, _next_step(direct, warnings)),
        "warnings": warnings,
        "notes": [
            _start_directive_note(call.ctx),
            *_label_advice(call, {}, swarm.plan),
            *_wave_notes(mode_route, wave, member_routes),
            *([_git_owner_note(owner)] if owner else []),
            *_declared_worktree_notes(wave, division),
            *_lane_notes(dividing.form, wave, divided[0] if divided else None, leads_lanes),
        ],
    }


def _no_thread_warning(plan: Mapping[str, Any], wave: Sequence[MemberRecord]) -> list[str]:
    if plan_has_threads(plan):
        return []
    missing = members_in_no_thread(plan, [m.name for m in wave])
    if not missing:
        return []
    names = ", ".join(f"@{name}" for name in missing)
    return [
        f"In no Plan thread: {names}. This Swarm's Plan has no threads, so enlist adds no task; "
        'the Colony shows these Members in Other until you revise the Plan with swarm_admin(action="plan").'
    ]


def _admin_enlist(call: _AdminCall) -> dict[str, Any]:
    swarm = call.active_swarm()
    members = _member_specs(call, swarm.id)
    if not members:
        raise _invalid("members must list at least one Member")
    routing = _wave_routing(call)
    dividing = _dividing(call, routing)
    if call.board.division(swarm.id) is None:  # it stays as it began
        dividing = replace(dividing, form=OFF)
    _refuse_oversized_headers(call.ctx, members, dividing.form)
    members = with_plan_tasks(swarm.plan, members)
    mode_route = routing.of_mode()
    resolved_members = tuple(map(routing.settle, members))
    if plan_has_threads(swarm.plan):
        names = {m.name for m in call.board.list_members(swarm.id)}
        _require_threads(call, swarm.plan, members, names | {m.name for m in members})
    brief_warnings: list[str] = []
    divided: list[Division] = []
    may_divide = _who_can_lead(dividing.form, routing)
    leads_lanes = _who_leads_lanes(call, dividing, routing)
    try:
        wave = call.board.enlist_members(
            swarm.id,
            resolved_members,
            max_live_members=call.settings.max_live_members,
            member_models=mode_route.mode,
            member_models_effective=mode_route.effective_mode,
            warnings=brief_warnings,
            can_lead=may_divide,
            divided=divided,
            lane_lead=leads_lanes,
        )
    except SeatLimitError as full:
        raise _no_room(call, full, swarm) from full
    member_routes = routing.of_wave(wave)
    division = divided[0] if divided else Division()
    direct = [m for m in wave if m.manager is None]  # whom the Lead dispatches
    current = call.board.get_swarm(swarm.id)
    roster, by_name = _reload_roster(call.board, swarm.id)
    back = [by_name[name] for name in division.handed_back]
    owner = git_owner(roster)
    plan = current.plan if current is not None else swarm.plan
    warnings = [
        *wave_warnings(direct, roster, call.settings, routes=(mode_route, *member_routes)),
        *brief_warnings,
        *_no_thread_warning(plan, wave[: len(wave) - len(division.lanes)]),
        *_ownerless_warnings(call, plan, set(by_name)),
    ]
    return {
        "swarm_id": swarm.id,
        "rev": current.rev if current is not None else swarm.rev,
        "seats": seats_view(
            call.settings.max_live_members, seats_used(roster, call.board.waiting_managers(swarm.id))
        ),
        "members": _shown_members(wave, division),
        "brief_envelopes": _brief_envelopes(
            call.ctx,
            swarm.id,
            list(zip([*wave, *back], [*member_routes, *routing.of_wave(back)], strict=True)),
            owner,
            division,
        ),
        **division_view(division, by_name, _next_step(direct, warnings)),
        "warnings": warnings,
        "notes": [
            *_label_advice(call, swarm.plan, plan),
            *_wave_notes(mode_route, wave, member_routes),
            *([_git_owner_note(owner)] if owner else []),
            *_declared_worktree_notes(wave, division),
            *_lane_notes(dividing.form, wave, divided[0] if divided else None, leads_lanes),
        ],
    }


def _admin_plan(call: _AdminCall) -> dict[str, Any]:
    swarm = call.active_swarm()
    plan = _opt_mapping(call.args, "plan")
    if plan is None:
        raise _invalid("plan is required")
    updated = call.board.update_plan(swarm.id, plan)
    result: dict[str, Any] = {"swarm_id": updated.id, "rev": updated.rev, "plan": updated.plan}
    if plan_has_threads(updated.plan):
        names = {m.name for m in call.board.list_members(swarm.id)}
        result["warnings"] = _ownerless_warnings(call, updated.plan, names)
    if advice := _label_advice(call, swarm.plan, updated.plan):
        result["notes"] = advice
    return result


def _admin_title(call: _AdminCall) -> dict[str, Any]:
    renamed = call.board.rename_swarm(call.active_swarm().id, _req_str(call.args, "title"))
    return {"swarm_id": renamed.id, "title": renamed.title, "rev": renamed.rev}


def _routes_note(route: MemberRoute, count: int, *, has_jobs: bool) -> str:
    job = f"it is the job of the Member, which runs on {runs_on(route)}."
    if not count:
        return f"No route can be chosen now. Give a name in jobs as option: {job} Free quota is unknown."
    if route.effective_mode == "routes":
        use = "Give one of these names as option."
    else:
        use = f"Member models is '{route.effective_mode}': every Member runs on this route."
    return (
        f"{use} Free quota is unknown: a route in this list can be at its limit. "
        "A route added after this chat started needs a new session."
        f"{f' A name in jobs is also a valid option: {job}' if has_jobs else ''}"
    )


def _fitted_routes(answer: Mapping[str, Any], rows: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
    """The answer within one tool result: the longest descriptions are cut first, a route is left out last."""
    longest = max((len(row["description"]) for row in rows), default=0)
    marked = [index for index, row in enumerate(rows) if "default" in row or "suggested" in row]

    def build(chars: int, count: int) -> dict[str, Any]:
        first = [index for index in range(len(rows)) if index not in marked][: max(count - len(marked), 0)]
        kept = [rows[index] for index in sorted([*marked, *first])]
        cut = sum(len(row["description"]) > chars for row in kept)
        return {
            **answer,
            **({"cut": {"descriptions": cut, "to_chars": chars}} if cut else {}),
            **({"left_out": len(rows) - len(kept)} if len(kept) < len(rows) else {}),
            "routes": [
                {**row, "description": f"{row['description'][: chars - 1]}…"}
                if len(row["description"]) > chars
                else row
                for row in kept
            ],
        }

    def too_long(chars: int, count: int) -> bool:
        return len(_dumps({"ok": True, **build(chars, count)})) > READ_RESULT_BUDGET_CHARS

    chars = bisect_left(range(1, longest + 1), True, key=lambda n: too_long(n, len(rows)))
    if chars or not rows:
        return build(chars, len(rows))
    return build(1, bisect_left(range(1, len(rows) + 1), True, key=lambda n: too_long(1, n)))


def _routed_member(call: _AdminCall) -> MemberRecord | None:
    name = _opt_str(call.args, "member")
    if name is None:
        return None
    swarm = call.active_swarm()
    member = call.board.get_member(swarm.id, name)
    if member is None:
        raise _Refusal("not_found", f"Member {name!r} is not in Swarm {swarm.id}", ROSTER_STEP)
    if member.role == COORDINATOR_NAME or member.run_state == "killed":
        raise _Refusal(
            "conflict",
            f"{name!r} gets no route: it is the Lead or was retired",
            f"Name a live Member, or leave member out. {ROSTER_STEP}",
        )
    return member


def _admin_routes(call: _AdminCall) -> dict[str, Any]:
    member = _routed_member(call)
    delegation, model_section = read_routing_config(call.ctx)
    route, allowed = allowed_routes(
        call.settings.member_models,
        delegation,
        resolve_lead_model(_storage_scope(call.ctx), call.caller.session_id, model_section),
        settled_option(delegation, member.option_hint) if member else None,
        member=member.name if member else None,
    )
    # Without a Member, a warning can name a provider or a model of the configuration.
    warning = member_warning(route, delegation, member.option_hint, member.name) if member else None
    jobs = jobs_without_route(route, delegation)
    answer = {
        "mode": f"auto ({route.effective_mode})" if route.mode == "auto" else route.mode,
        "quota": "unknown",
        "note": _routes_note(route, len(allowed), has_jobs=bool(jobs)),
        **({"warnings": [warning]} if warning else {}),
        **({"jobs": jobs} if jobs else {}),
    }
    rows = [
        {
            "name": item.name,
            "description": item.description,
            **({"default": True} if item.default else {}),
            **({"suggested": True} if item.suggested else {}),
        }
        for item in allowed
    ]
    return _fitted_routes(answer, rows)


def _page_wanted(args: Mapping[str, Any]) -> dict[str, str]:
    """The form and the page of a status, with only the arguments that were given."""
    wanted = {key: _opt_str(args, key) for key in ("detail", "after")}
    return {key: value for key, value in wanted.items() if value is not None}


def _admin_status(call: _AdminCall) -> dict[str, Any]:
    swarm = call.active_swarm()
    reader = StatusReader(is_lead=True, in_read=False)
    return status_page(call.board, swarm, call.settings, _now(call.ctx), reader, **_page_wanted(call.args))


_DECISION_ID_RE = re.compile(r"D([1-9][0-9]{0,17})")


def _decision_fields(call: _AdminCall) -> dict[str, Any]:
    fields = _opt_mapping(call.args, "decision")
    if fields is None:
        raise _invalid("decision is required")
    return dict(fields)


def _decision_number(value: Any) -> int:
    match = _DECISION_ID_RE.fullmatch(value) if isinstance(value, str) else None
    if match is None:
        raise _invalid("id must be a Decision id such as D3", DECISION_STEP)
    return int(match[1])


def _open_without_waiting(path: str, flags: int) -> int:
    return os.open(path, flags | getattr(os, "O_NONBLOCK", 0))


_DETAILS_FILE = (
    "Give the absolute path of a regular file that you can read now, or put the text into details."
)
_IMAGE_FILE = "Give the absolute path of a regular PNG, JPEG or WebP file that you can read now."


def _read_file(path: Any, field: str, limit: int, step: str) -> bytes:
    """Read the file the Lead names in `field`, bounded, without ever waiting on a FIFO or a device."""
    if not isinstance(path, str) or not Path(path).is_absolute():
        raise _invalid(f"{field} must be an absolute path", step)
    try:
        if not stat.S_ISREG(os.stat(path).st_mode):
            raise _invalid(f"{field} must name a regular file", step)
        with open(path, "rb", opener=_open_without_waiting) as file:
            data = file.read(limit + 1)
    except (OSError, ValueError):  # an OSError prints the path, which stays out of the answer
        raise _invalid(f"{field} cannot be read", step) from None
    if len(data) > limit:
        raise _invalid(f"{field} names a file over {limit} bytes")
    return data


def _read_details(path: Any) -> str:
    data = _read_file(path, "details_path", MAX_DETAILS_BYTES, _DETAILS_FILE)
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise _invalid("details_path must name a UTF-8 text file") from exc


def _read_image(value: Any, field: str) -> dict[str, Any]:
    if not isinstance(value, Mapping):
        raise _invalid(f"{field} must be an object with path and caption")
    for key in value:
        if key not in ("path", "caption"):
            raise _invalid(f"Unknown key {field}.{key}; allowed: path, caption")
    data = _read_file(value.get("path"), f"{field}.path", MAX_IMAGE_BYTES, _IMAGE_FILE)
    return {"data": data, "caption": value.get("caption")}


def _read_images(value: Any) -> list[dict[str, Any]]:
    """Copy the images the Lead names; the count is checked before any file is opened."""
    if not isinstance(value, list) or len(value) > MAX_IMAGES:
        raise _invalid(f"images must be a list of at most {MAX_IMAGES} items")
    return [_read_image(item, f"images[{index}]") for index, item in enumerate(value)]


def _on_a_decision(act: Callable[[_AdminCall], dict[str, Any]]) -> Callable[[_AdminCall], dict[str, Any]]:
    def handler(call: _AdminCall) -> dict[str, Any]:
        try:
            with else_step(DECISION_STEP, NotFoundError, ConflictError):
                return act(call)
        except NoSuchPostError as exc:
            head = call.active_swarm().head_seq
            exc.step = "This Board has no post yet: use a link, or leave evidence out."
            if head:
                exc.step = f"The posts of this Board are #1 to #{head}. Name one of them, or use a link."
            raise

    return handler


def _admin_ask(call: _AdminCall) -> dict[str, Any]:
    swarm = call.active_swarm()
    fields = _decision_fields(call)
    decision_id = fields.pop("id", None)
    check = fields.pop("check", None)
    if check is not None and decision_id is None:
        raise _invalid("check needs the id of the Decision that was checked")
    details_path = fields.pop("details_path", None)
    if details_path is not None:
        if fields.get("details") is not None:
            raise _invalid("details and details_path cannot be given together")
        fields["details"] = _read_details(details_path)
    if fields.get("images") is not None:
        fields["images"] = _read_images(fields["images"])
    if decision_id is None:
        record = call.board.ask_decision(swarm.id, fields)
    elif check is not None and not fields:
        record = call.board.confirm_decision(swarm.id, _decision_number(decision_id), check)
    else:
        record = call.board.revise_decision(swarm.id, _decision_number(decision_id), fields, check=check)
    result = {"decision": f"D{record.n}", "seq": record.ask_seq, "rev": record.rev}
    if decision_id is not None and is_classification(fields):
        result["classification_only"] = True
    if check is not None and record.check is not None:
        result["check"] = record.check.result
    return result


def _admin_withdraw(call: _AdminCall) -> dict[str, Any]:
    swarm = call.active_swarm()
    fields = _decision_fields(call)
    number = _decision_number(fields.pop("id", None))
    reason, check = fields.pop("reason", None), fields.pop("check", None)
    if fields:
        raise _invalid(f"withdraw takes only id and reason or check; remove {', '.join(map(str, fields))}")
    if check is None:
        record = call.board.withdraw_decision(swarm.id, number, reason)
        return {"decision": f"D{record.n}", "status": record.status}
    if reason is not None:
        raise _invalid("reason and check cannot be given together: check is the reason")
    record = call.board.withdraw_decision(swarm.id, number, check, checked=True)
    return {"decision": f"D{record.n}", "status": record.status, "check": "withdrawn"}


def _leftover_notice(call: _AdminCall, swarm_id: str, retired: str | None = None) -> LeftoverNotice:
    return leftover_notice(
        call.board,
        swarm_id,
        profile=_profile(call.ctx),
        auto_resume=lambda: read_auto_resume(call.ctx),
        retired=retired,
    )


def _admin_close(call: _AdminCall) -> dict[str, Any]:
    swarm = call.active_swarm()
    try:
        closed = call.board.close_swarm(swarm.id, summary=_opt_str(call.args, "summary"))
    except PostTooLongError as exc:
        raise _invalid(
            f"The summary makes a post of {exc.size} bytes, and a post takes {MAX_POST_BYTES}. "
            "The Swarm is still open",
            f"Make the summary at least {exc.size - MAX_POST_BYTES} bytes shorter, or put the rest into "
            "posts before you close.",
        ) from exc
    still_running = _still_running(call.board, closed.id)
    note = (
        "Closing the Swarm stops no Member. Stop each still-running Member from the Lead."
        if still_running
        else "Closing the Swarm stops no Member."
    )
    warnings = _leftover_notice(call, closed.id).warnings
    return {
        "swarm_id": closed.id,
        "state": closed.state,
        "head_seq": closed.head_seq,
        "rev": closed.rev,
        "still_running": still_running,
        "note": note,
        **({"warnings": warnings} if warnings else {}),
    }


def _admin_kill(call: _AdminCall) -> dict[str, Any]:
    swarm = call.active_swarm()
    name = _req_str(call.args, "member")
    current = call.board.get_member(swarm.id, name)
    if current is None:
        raise _Refusal("not_found", f"Member {name!r} is not in Swarm {swarm.id}", ROSTER_STEP)
    led = _producers_of_lane(call.board, swarm.id, current)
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
    if led and running:
        note += (
            " That also stops who works below it. The result of a Member that works on goes to the retired "
            f"@{name}: read its posts."
        )
    leftover = _leftover_notice(call, swarm.id, retired=name)
    return {
        "swarm_id": swarm.id,
        "member": killed.name,
        "previous_state": current.run_state,
        "run_state": killed.run_state,
        "subagent_id": subagent_id,
        "guidance": stop_call or leftover.owed_stop_call,
        "note": note,
        **(_handed_over(call, swarm, led) if led else {}),
        **({"warnings": leftover.warnings} if leftover.warnings else {}),
    }


def _producers_of_lane(board: SwarmBoard, swarm_id: str, leader: MemberRecord) -> list[str]:
    """Whom this sub-coordinator leads, or nobody when it is none."""
    if leader.role != "scout" or leader.run_state == "killed":
        return []
    members = board.list_members(swarm_id)
    led = [m.name for m in members if m.manager == leader.name and m.run_state != "killed"]
    return led if leader.name in lane_leads(members) else []


def _handed_over(call: _AdminCall, swarm: SwarmRecord, names: Collection[str]) -> dict[str, Any]:
    """The producers of a retired sub-coordinator: where each stands, and what the Lead can call now."""
    snapshot = read_snapshot(call.board.db, swarm.id)
    if snapshot is None:
        return {}
    overview = derive_overview(snapshot, now=_now(call.ctx), stall_minutes=call.settings.stall_minutes)
    members = {m.name: m for m in snapshot.members}
    rows: list[dict[str, Any]] = []
    new: list[str] = []
    for view in overview:
        if view.name not in names:
            continue
        subagent_id = members[view.name].subagent_id
        row: dict[str, Any] = {"member": view.name, "state": view.state}
        if subagent_id is None:
            new.append(view.name)
            row["start"] = "Send it with its header in brief_envelopes."
        elif members[view.name].run_state == "running":
            row["stop"] = f'delegate_task(action="stop", subagent_id="{subagent_id}")'
        else:
            scouts = open_scouts(call.board.db.read(partial(load_lane, swarm_id=swarm.id, manager=view.name)))
            if scouts:
                row["open"] = " and ".join(
                    f"{open_line(scout)}: {call_of_the_lead(scout.member)}"
                    if scout.state == "stopped"
                    else open_line(scout)
                    for scout in scouts
                )
            if view.state not in ("accepted", "done") or any(scout.state == "due" for scout in scouts):
                row["continue"] = call_of_the_lead(members[view.name])
        rows.append(row)
    envelopes = {"brief_envelopes": _producer_envelopes(call.ctx, call.board, swarm, new)} if new else {}
    return {"members_now_yours": rows, **envelopes}


def _still_running(
    board: SwarmBoard,
    swarm_id: str,
    *,
    members: Sequence[MemberRecord] | None = None,
    runs: Sequence[MemberRunRecord] | None = None,
) -> list[dict[str, Any]]:
    member_list = board.list_members(swarm_id) if members is None else members
    run_list: Sequence[MemberRunRecord] = board.list_member_runs(swarm_id) if runs is None else runs
    open_runs: dict[str, str | None] = {}
    for run in run_list:
        if run.ended_at is None:
            run_sid = run.subagent_id if isinstance(run.subagent_id, str) and run.subagent_id else None
            member_name = str(run.member)
            if member_name not in open_runs or run_sid is not None:
                open_runs[member_name] = run_sid
    below = _below_leads(board, swarm_id, member_list, run_list) if members is None else {}
    result: list[dict[str, Any]] = []
    for m in member_list:
        if COORDINATOR_NAME in {m.role, m.name} or any(m.name in names for names in below.values()):
            continue
        if m.name in open_runs:
            subagent_id = open_runs[m.name]
        elif m.run_state in {"starting", "running"}:
            subagent_id = m.subagent_id or None
        else:
            continue
        stop_call = f'delegate_task(action="stop", subagent_id="{subagent_id}")' if subagent_id else None
        stops_too = {"stops_too": below[m.name]} if below.get(m.name) else {}
        result.append({"member": m.name, "subagent_id": subagent_id, "stop_call": stop_call, **stops_too})
    return result


def _below_leads(
    board: SwarmBoard, swarm_id: str, members: Sequence[MemberRecord], runs: Sequence[MemberRunRecord]
) -> dict[str, list[str]]:
    """By sub-coordinator at work, who works in a call below it: Hermes stops them all with it. A Member that
    the Lead continued himself is below nobody."""
    leads = lane_leads(members)
    if not leads:
        return {}
    starters = board.run_starters(swarm_id)
    at_work = {run.id: run.member for run in runs if run.ended_at is None}
    below: dict[str, list[str]] = {}
    for run, name in at_work.items():
        top = run
        while starters.get(top) in at_work:
            top = starters[top]
        if top != run and at_work[top] in leads:
            below.setdefault(at_work[top], []).append(name)
    return below


_ADMIN_ACTIONS: dict[str, Callable[[_AdminCall], dict[str, Any]]] = {
    "start": _admin_start,
    "enlist": _admin_enlist,
    "plan": _admin_plan,
    "title": _admin_title,
    "routes": _admin_routes,
    "status": _admin_status,
    "ask": _on_a_decision(_admin_ask),
    "withdraw": _on_a_decision(_admin_withdraw),
    "kill": _admin_kill,
    "close": _admin_close,
}


def _admin_step(ctx: Any, caller: Caller) -> str:
    """Where a Member turns to. A sub-coordinator leads Members, so it reads what it can do itself."""
    try:
        board = _open_board(ctx, SwarmSettings())
        found = board.lane_of(caller.task_id) if caller.task_id and board.db.open_if_initialized() else None
    except Exception:
        logger.debug("swarm-board could not look who asks", exc_info=True)
        found = None
    leads = found is not None and any(member.role == "worker" for member in found[1].values())
    return _LEADS_A_LANE_STEP if leads else _ADMIN_STEP


def _admin(
    ctx: Any,
    raw_args: Any,
    runtime: Mapping[str, Any],
    *,
    pending_directives: PendingDirectiveTracker | None = None,
) -> dict[str, Any]:
    caller = resolve_caller(ctx, runtime)
    if caller.is_child:
        raise _Refusal("forbidden", ADMIN_FORBIDDEN, _admin_step(ctx, caller))
    args = _args(raw_args)
    if not caller.session_id:
        raise _invalid("swarm_admin needs the Lead session_id from the Hermes runtime", RUNTIME_STEP)
    action = _opt_str(args, "action") or ""
    handler = _ADMIN_ACTIONS.get(action)
    if handler is None:
        raise _invalid(f"action must be one of: {', '.join(_ADMIN_ACTIONS)}")
    _refuse_other_fields(SWARM_ADMIN_SCHEMA, args, action, ADMIN_FIELDS)
    settings = read_settings(ctx)
    board = _open_board(ctx, settings)
    call = _AdminCall(ctx, board, settings, caller, args, pending_directives=pending_directives)
    with write_known(board, _LOOK_AS_LEAD):
        return handler(call)


# --- authoritative identity for swarm_post / swarm_read -------------------------------------


@dataclass(frozen=True, slots=True)
class Identity:
    """Who the caller is on the Board: resolved from runtime ids, never from arguments."""

    board: SwarmBoard
    swarm: SwarmRecord
    member: str
    role: MemberRole


def _not_bound(ctx: Any, board: SwarmBoard, caller: Caller) -> _Refusal:
    hint: dict[str, Any] = {}
    lead_swarm = (
        board.get_active_swarm_for_conversation(caller.conversation_id) if caller.conversation_id else None
    )
    if lead_swarm is not None:
        hint["swarm_id"] = lead_swarm.id
    swarm_id = hint.get("swarm_id", "<id>")
    call = f'swarm_read(action="checkin", swarm_id="{swarm_id}", member="<name>")'
    if read_resolved_language(ctx) == "pt-BR":
        message = (
            f"Esta execução não está vinculada a uma vaga. Use apenas os dados do marcador da sua tarefa "
            f"em {call}. Se não houver marcador, informe isso na resposta final."
        )
    else:
        message = (
            f"This run is not bound to a Swarm Member slot. Use only the values from your brief marker "
            f"in {call}. If you have no marker, say so in your final answer."
        )
    return _Refusal("not_bound", message, **hint)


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
            raise _not_bound(ctx, board, caller)
        swarm, member = found
        if caller.task_id and member.subagent_id and member.subagent_id != caller.task_id:
            raise _Refusal("authorization_error", "This Member slot is now owned by another task")
        if caller.conversation_id and caller.conversation_id != swarm.lead_conversation_id:
            raise _Refusal("authorization_error", "Conversation lineage does not match this Swarm's Lead")
        if member.run_state == "killed":
            raise _Refusal(
                "authorization_error", f"Member {member.name!r} was killed and cannot use the Board"
            )
        name, role = member.name, member.role
    else:
        if not caller.session_id:
            raise _invalid("the Lead session_id is missing from the Hermes runtime", RUNTIME_STEP)
        lead_swarm = board.get_active_swarm_for_lead(caller.session_id)
        if lead_swarm is None:
            raise _Refusal("not_found", "No active Swarm for this Lead session.", NO_SWARM_STEP)
        swarm, name, role = lead_swarm, COORDINATOR_NAME, "coordinator"
    if requested_swarm_id is not None and requested_swarm_id != swarm.id:
        raise _Refusal(
            "authorization_error", f"swarm_id {requested_swarm_id!r} is not the caller's Swarm ({swarm.id})"
        )
    return Identity(board, swarm, name, role)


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
    from .hooks import _process_name, register_checkin, start_without_run  # noqa: PLC0415 - it imports this

    try:
        with (
            write_known(board, _CHECKIN_AGAIN),
            else_step(IDENTITY_STEP, NotFoundError, ConflictError, AuthorizationError),
        ):
            record = board.checkin_member(
                swarm_id,
                member,
                CheckinRequest(
                    conversation_id=caller.conversation_id,
                    subagent_id=caller.task_id,
                    child_session_id=caller.session_id or None,
                    process=_process_name(),
                    host_start=start_without_run(ctx, caller.session_id) if caller.session_id else None,
                ),
            )
    except UnassignedSlotError as exc:
        if read_resolved_language(ctx) != "pt-BR":
            raise
        problem, step = (
            "O Lead enviou sua tarefa sem marcador. Você não tem vaga.",
            "Informe isso na resposta final.",
        )
        if exc.hint:
            problem, step = "Esta vaga não é sua.", f"Faça Check-in na sua vaga com {exc.hint}."
        raise _Refusal("authorization_error", problem, step) from exc
    register_checkin(ctx, board, caller.session_id, caller.task_id, record.swarm_id)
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


@dataclass(frozen=True, slots=True)
class _Asked:
    """The checked arguments of one read."""

    since: int | None
    seqs: tuple[int, ...] | None
    before_seq: int | None  # a read from the end: the page keeps the newest posts that fit
    offset: int | None
    limit: int
    status: bool

    @property
    def from_cursor(self) -> bool:
        return (self.since, self.seqs, self.before_seq) == (None, None, None)

    def further(self, last: int, head: int, offset: int | None) -> dict[str, Any]:
        """The arguments of the call that goes on after post `last`, or inside it at `offset`."""
        if self.before_seq is not None:
            return {"before_seq": last} if offset is None else {"before_seq": last + 1, "offset": offset}
        if self.seqs is None:
            return {"since": last} if offset is None else {"since": last - 1, "offset": offset}
        left = sorted(seq for seq in self.seqs if last < seq <= head)
        if offset is None:
            return {"seqs": left}
        return {"seqs": [last, *left], **({"offset": offset} if offset else {})}


def _asked(args: Mapping[str, Any]) -> _Asked:
    try:
        since = _opt_int(args, "since", minimum=0, maximum=MAX_SEQ)
    except _Refusal as refusal:
        raise _invalid(refusal.problem, _SINCE_FORM) from refusal
    try:
        seqs = _opt_int_list(args, "seqs")
    except _Refusal as refusal:
        raise _invalid(refusal.problem, _SEQS_FORM) from refusal
    if seqs is not None and max(seqs, default=0) > MAX_SEQ:
        raise _invalid("seqs has a number that no post can have", _SEQS_FORM)
    if seqs is not None and len(seqs) > MAX_READ_LIMIT:
        raise _invalid(f"seqs has {len(seqs)} different numbers", _SEQS_FORM)
    try:
        offset = _opt_int(args, "offset", minimum=0)
    except _Refusal as refusal:
        raise _invalid(refusal.problem, _OFFSET_FORM) from refusal
    try:
        tail = _opt_int(args, "tail", minimum=1, maximum=MAX_READ_LIMIT)
    except _Refusal as refusal:
        raise _invalid(refusal.problem, _TAIL_FORM) from refusal
    try:
        before_seq = _opt_int(args, "before_seq", minimum=1, maximum=MAX_SEQ)
    except _Refusal as refusal:
        raise _invalid(refusal.problem, _BEFORE_FORM) from refusal
    if sum(x is not None for x in (since, seqs, tail, before_seq)) > 1:
        raise _invalid("since, seqs, tail and before_seq are mutually exclusive", "Give one of them.")
    if offset is not None and since is None and not seqs and before_seq is None:
        raise _invalid("offset needs since, seqs or before_seq", _OFFSET_FORM)
    limit = _opt_int(args, "limit", minimum=1, maximum=MAX_READ_LIMIT)
    if tail is not None:
        if limit is not None:
            raise _invalid("tail is a limit already, so leave limit out", _TAIL_FORM)
        before_seq, limit = MAX_SEQ, tail
    return _Asked(since, seqs, before_seq, offset, limit or DEFAULT_READ_LIMIT, _opt_bool(args, "status"))


def _known_offset(offset: int, first: MessageRecord | None) -> int:
    if first is None:
        raise _invalid("offset needs a post that exists", _OFFSET_FORM)
    if offset >= len(first.text):
        raise _invalid(
            f"offset is outside post {first.seq}, which has {len(first.text)} characters",
            f'Use the arguments in next, or read the post from its start with {{"seqs": [{first.seq}]}}.',
        )
    return offset


def _call_view(seq: int, returned: int) -> dict[str, Any]:
    """A post that calls the reader, and the call that returns the rest of it and skips nothing."""
    return {"seq": seq, "read": {"seqs": [seq], **({"offset": returned} if returned else {})}}


def _cut(view: dict[str, Any], start: int, fits: Callable[[int], bool], *, lists_wait: bool) -> int | None:
    """Where the text of a post that does not fit whole stops in this answer.

    When not enough of the text fits, the post gives up its mentions and then its refs, and `omitted` names
    them. With `lists_wait` it keeps them and the result is None: the next call has more room.
    """
    total = len(view["text"])
    least = min(start + _LEAST_PART_CHARS, total)
    if lists_wait and not fits(least):
        return None
    for name in ("mentions", "refs"):
        if view[name] and not fits(least):
            del view[name]
            view.setdefault("omitted", []).append(name)
    return start + bisect_left(range(start + 1, total + 1), True, key=lambda at: not fits(at))


def _read_board(ctx: Any, caller: Caller, args: Mapping[str, Any]) -> dict[str, Any]:
    asked = _asked(args)
    who = resolve_identity(ctx, caller, _opt_str(args, "swarm_id"))
    settings, now = read_settings(ctx), _now(ctx)
    # One transaction, so the page, the Cursor, the head, the revision and the status are one state.
    with write_known(who.board, _LOOK_AS_MEMBER):
        return who.board.in_one_transaction(
            lambda board: _read_page(
                replace(who, board=board), asked, settings, now, _lane(ctx, replace(who, board=board))
            ),
            tell=False,
        )


def _older_posts(who: Identity, asked: _Asked, peek: ReadResult) -> dict[str, Any]:
    """In the first read of a late Member: the posts before its Wave, which it was not given."""
    if not (asked.from_cursor and peek.cursor_before):
        return {}
    before = who.board.member_starts(who.swarm.id, who.member).get(who.member)
    if before != peek.cursor_before:
        return {}
    return {"older": {"posts": before, "read": {"before_seq": before + 1}}}


def _lane(ctx: Any, who: Identity) -> dict[str, Any]:
    """For a producer that leads its checkers and for a sub-coordinator, `lane`: what it does next and the
    exact calls."""
    if who.role not in ("worker", "scout"):
        return {}
    step = lane_step(who.board, who.swarm.id, who.member, read_call_size(ctx))
    return {"lane": step.view()} if step is not None else {}


def _read_page(
    who: Identity, asked: _Asked, settings: SwarmSettings, now: int, lane: Mapping[str, Any]
) -> dict[str, Any]:
    board, sid, me = who.board, who.swarm.id, who.member
    # 1. Look without moving the Cursor.
    peek = board.read_messages(
        sid,
        reader=me,
        query=ReadQuery(asked.since, asked.before_seq, asked.seqs, asked.limit, advance_cursor=False),
    )
    head = peek.head_seq
    # A page grows from its first post on, or from its last one back.
    back = asked.before_seq is not None
    first = peek.messages[-1 if back else 0] if peek.messages else None
    text = first.text if first else ""
    start = peek.resume_offset if asked.offset is None else _known_offset(asked.offset, first)
    views = [_message_view(m) for m in ((first,) if start and first else peek.messages)]
    older = _older_posts(who, asked, peek)
    missing = sorted(seq for seq in asked.seqs or () if seq > head)

    def page(count: int) -> list[dict[str, Any]]:
        return views[len(views) - count :] if back else views[:count]

    def answer(
        count: int, end: int | None, after: ReadResult, call: tuple[int, int] | None, extra: Mapping[str, Any]
    ) -> dict[str, Any]:
        """The result with the first `count` posts; with `end`, the text of the only one stops there."""
        messages, cut, going_on = page(count), {}, {}
        next_offset = end if end is not None and end < len(text) else None
        if views and not count:  # the missing numbers alone: `next` starts where this read did
            next_offset = start
        if end is not None:
            place = {"offset": start, "next_offset": next_offset, "total_chars": len(text)}
            cut = {"partial": {"seq": messages[0]["seq"], **place}}
            messages = [{**messages[0], "text": text[start:end]}]
        if next_offset is not None or count < len(peek.messages) or peek.has_more:
            going_on = {
                "next": asked.further(page(max(count, 1))[0 if back else -1]["seq"], head, next_offset),
                "cut_by": "part" if cut else "size" if count < len(peek.messages) else "limit",
            }
        return {
            **cut,
            **going_on,
            **({"calls_you": _call_view(*call)} if call else {}),
            **older,
            **({"missing_seqs": missing} if missing else {}),
            "swarm_id": sid,
            "member": me,
            "messages": messages,
            "head_seq": head,
            "rev": after.rev,
            "cursor_before": peek.cursor_before,
            "cursor_after": after.cursor_after,
            "has_more": bool(going_on),
            **extra,
        }

    # 2. Everything that can fail or grow is settled before the Cursor moves: the page is measured with
    #    the longest values that the read can bring.
    widest = replace(peek, rev=peek.rev * 10 + 9, cursor_after=head)
    # A long post that `next` goes on with is not named, unless text before `start` is missing.
    named = any(
        not first or post.seq != first.seq or post.offset < start for post in board.unread_posts(sid, me)[:2]
    )
    widest_call = (head, MAX_POST_BYTES) if named else None

    def fits(count: int, end: int | None, extra: Mapping[str, Any], spare: int = 0) -> bool:
        result = {"ok": True, **answer(count, end, widest, widest_call, extra)}
        return len(_dumps(result)) + spare <= READ_RESULT_BUDGET_CHARS

    end = len(text) if start else None
    fitted = min(len(views), 1)
    extra = {**lane, **(_status_block(who, settings, now) if asked.status else {})}
    if "status" in extra and not fits(fitted, end, extra, _SPARE_CHARS):
        extra = {**lane, **_STATUS_GAVE_WAY}
    while fitted < len(views) and fits(fitted + 1, None, extra, _SPARE_CHARS):
        fitted += 1
    if fitted == 1 and not fits(1, end, extra):
        end = _cut(page(1)[0], start, lambda at: fits(1, at, extra), lists_wait=bool(missing))
        fitted = 0 if end is None else 1
    # 3. Record exactly the text that goes into the returned string (fit -> markSeen).
    settled = peek
    if fitted:
        returned = ReadQuery(
            seqs=tuple(v["seq"] for v in page(fitted)),
            limit=fitted,
            part=(start, end) if end is not None else None,
            hold_cursor=back,
        )
        settled = board.read_messages(sid, reader=me, query=returned)
    # 4. The rest of the answer is from after the read.
    calls = [(post.seq, post.offset) for post in board.unread_posts(sid, me)[:2]]
    if first and end is not None and end < len(text):
        calls = [c for c in calls if c[0] != first.seq or c[1] < end]
    if "status" in extra and settled.rev != peek.rev:
        extra = {**lane, **_status_block(who, settings, now)}
    result = answer(fitted, end, settled, calls[0] if calls else None, extra)
    if "status" in extra and len(_dumps({"ok": True, **result})) > READ_RESULT_BUDGET_CHARS:
        result = answer(fitted, end, settled, calls[0] if calls else None, {**lane, **_STATUS_GAVE_WAY})
    return result


def _reader(who: Identity) -> StatusReader:
    return StatusReader(is_lead=who.role == "coordinator", in_read=True, member=who.member)


def _status_block(who: Identity, settings: SwarmSettings, now: int) -> dict[str, Any]:
    """The optional status, or a status_error: it never costs the caller the posts."""
    try:
        return {"status": status_page(who.board, who.swarm, settings, now, _reader(who))}
    except Exception as exc:
        return {"status_error": f"status unavailable ({type(exc).__name__}): try {_READ_STATUS_CALL}"}


def _read_status(ctx: Any, caller: Caller, args: Mapping[str, Any]) -> dict[str, Any]:
    """The status alone: no post is returned and the Cursor stays."""
    who = resolve_identity(ctx, caller, _opt_str(args, "swarm_id"))
    wanted, reader = _page_wanted(args), _reader(who)
    settings, now = read_settings(ctx), _now(ctx)
    status, lane = who.board.in_one_read(
        lambda board: (
            status_page(board, who.swarm, settings, now, reader, **wanted),
            _lane(ctx, replace(who, board=board)),
        )
    )
    answer = {"swarm_id": who.swarm.id, "member": who.member, "status": status}
    with_lane = {**answer, **lane}
    if len(_dumps({"ok": True, **with_lane})) <= READ_RESULT_BUDGET_CHARS:
        return with_lane
    if len(_dumps({"ok": True, **answer})) > READ_RESULT_BUDGET_CHARS:
        way = (
            'Call swarm_admin(action="status") with the same detail and after'
            if reader.is_lead
            else "Ask @coordinator for the part that you need"
        )
        raise _Refusal(
            "too_large", "This page of the status does not fit in one swarm_read result", f"{way}."
        )
    return answer


def _read(
    ctx: Any, raw_args: Any, runtime: Mapping[str, Any], advice: Advice | None = None
) -> dict[str, Any]:
    caller = resolve_caller(ctx, runtime)
    args = _args(raw_args)
    action = _opt_str(args, "action") or "read"
    if action not in READ_FIELDS:
        raise _invalid('action must be "read", "status" or "checkin"')
    asks_status = action == "read" and _page_wanted(args)
    hint = f" detail and after go with the status alone: {_READ_STATUS_CALL}." if asks_status else ""
    _refuse_other_fields(SWARM_READ_SCHEMA, args, action, READ_FIELDS, hint=hint)
    if action == "checkin":
        return _checkin(ctx, caller, args)
    if action == "status":
        return _read_status(ctx, caller, args)
    if action == "advice" and advice is not None:
        who = resolve_identity(ctx, caller, _opt_str(args, "swarm_id"))
        return advice.ask(who, caller, _opt_str(args, "question"))
    return _read_board(ctx, caller, args)


# --- swarm_post -----------------------------------------------------------------------------


_MARKER_OR_ADDRESS_RE = re.compile(r"\[(?:done|checkpoint)\]|[@#][\w-]+", re.IGNORECASE)


def _post_hints(message: MessageRecord, role: MemberRole) -> list[str]:
    """Advice on a stored post; it never refuses one."""
    marker = opening_marker(message.text)
    if marker is None:
        return []
    hints: list[str] = []
    if not re.search(r"[^\W_]", _MARKER_OR_ADDRESS_RE.sub(" ", message.text)):
        hints.append(f"This {marker} has no text. Post it again with what changed and what was checked.")
    called = set(message.mentions) - {message.author}
    # A verifier's post that names a Member links the two for the review, so it is never a copy.
    is_review_link = role == "verifier" and bool(called - {COORDINATOR_NAME})
    if (
        marker == CHECKPOINT_MARKER
        and role != "coordinator"
        and not is_review_link
        and (message.mention_all or (COORDINATOR_NAME in called and len(called) > 1))
    ):
        hints.append(
            "This [checkpoint] calls the Lead and another Member. A call by name asks somebody to act: "
            "next time name only who must act."
        )
    return hints


def _post_picture(ctx: Any, value: Any) -> ImageFile | None:
    """The checked copy of the picture of a post, or None when the post has none."""
    if value is None:
        return None
    if not read_work_pictures(ctx):
        raise _invalid(
            "Pictures on posts are turned off in the settings of the plugin. Nothing was stored.",
            "Post again without picture.",
        )
    return validate_image(_read_image(value, "picture"), "picture")


def _post(ctx: Any, raw_args: Any, runtime: Mapping[str, Any]) -> dict[str, Any]:
    caller = resolve_caller(ctx, runtime)
    args = _args(raw_args)
    refuse_fields("swarm_post", args, tuple(SWARM_POST_SCHEMA["parameters"]["properties"]))
    text = args.get("text")
    if not isinstance(text, str) or not text.strip():
        raise _invalid("text is required")
    refs = _opt_int_list(args, "refs") or ()
    if len(refs) > MAX_POST_REFS:
        raise _invalid(f"refs accepts at most {MAX_POST_REFS} seqs")
    key = _opt_str(args, "key")
    who = resolve_identity(ctx, caller, _opt_str(args, "swarm_id"))
    count = parse_count(args["count"]) if args.get("count") is not None else None
    draft = MessageDraft(author=who.member, text=text, refs=refs, count=count)
    picture = _post_picture(ctx, args.get("picture"))  # before the store is locked
    try:
        with write_known(who.board, _LOOK_AT_POSTS):
            return who.board.post_once(
                who.swarm.id,
                draft,
                key,
                lambda board, result: _posted(ctx, replace(who, board=board), result),
                picture=picture,
            )
    except PostTooLongError as exc:
        _count_oversized_post(who, exc.size)
        raise _invalid(
            f"Your post has {exc.size} bytes, and a post takes {MAX_POST_BYTES}. Nothing was stored.",
            "Put the whole text into a file and post a short summary with its path, or post numbered parts "
            "such as 1/2 and cite them in the last one with refs.",
        ) from exc
    except PostLimitError as full:
        raise _Refusal("rate_limited", full.problem, full.step, retry_after_seconds=full.wait) from full


def _count_oversized_post(who: Identity, size: int) -> None:
    try:
        who.board.count_oversized_post(who.swarm.id, who.member, size)
    except Exception:
        logger.debug("swarm-board could not count a post that is too long", exc_info=True)


def _posted(ctx: Any, who: Identity, result: PostResult) -> dict[str, Any]:
    """The answer to a post that was just stored; `who.board` still is inside its transaction."""
    message = result.message
    posted: dict[str, Any] = {
        "swarm_id": who.swarm.id,
        "seq": message.seq,
        "rev": result.rev,
        "author": message.author,
        "mentions": list(message.mentions),
        "mention_all": message.mention_all,
        "refs": list(message.refs),
        "warnings": [
            *result.warnings,
            *_post_hints(message, who.role),
            *delivery_warnings(who.board, message, who.role),
        ],
    }
    if result.count is not None:
        posted["count"] = dict(result.count)
    if result.reject_rounds:
        posted["reject_rounds"] = [reject_round_view(r) for r in result.reject_rounds]
    if opening_marker(message.text) == DONE_MARKER:
        posted |= _lane(ctx, who)
    return posted


def _with_new_calls(
    ctx: Any, runtime: Mapping[str, Any], turns: LeadTurns, answer: dict[str, Any]
) -> dict[str, Any]:
    """A successful answer to the Lead, and last in it the calls of this turn that no answer has told it.

    `calls_you` of a page names only the oldest unread call, which may be from before the turn. A page and a
    status keep their own limits.
    """
    caller = resolve_caller(ctx, runtime)
    if caller.is_child or not caller.session_id:
        return answer
    in_answer = {post["seq"] for post in answer.get("messages", ())}
    if "calls_you" in answer:
        in_answer.add(answer["calls_you"]["seq"])

    def fits(note: str) -> bool:
        text = _dumps({"ok": True, **answer, "new_calls": note})
        if "messages" in answer or "status" in answer:
            return len(text) <= READ_RESULT_BUDGET_CHARS
        return (
            "detail" not in answer or len(text.encode("utf-8", "surrogatepass")) <= ADMIN_STATUS_LIMIT_BYTES
        )

    try:
        board = _open_board(ctx, SwarmSettings())
        if not board.db.open_if_initialized():  # an answer that needs no store creates none
            return answer
        note = turns.new_calls(board, _storage_scope(ctx), caller.session_id, in_answer, fits)
    except Exception:
        logger.debug("swarm-board could not look for new calls to the Lead", exc_info=True)
        return answer
    return {**answer, "new_calls": note} if note else answer


def tool_specs(
    ctx: Any,
    *,
    pending_directives: PendingDirectiveTracker | None = None,
    lead_turns: LeadTurns | None = None,
    advice: Advice | None = None,
) -> tuple[ToolSpec, ...]:
    """Descriptors plus lazy handlers; building them touches no disk, database or thread."""
    turns = lead_turns if lead_turns is not None else LeadTurns()

    def swarm_admin(args: Any, **runtime: Any) -> str:
        def body() -> dict[str, Any]:
            return _admin(ctx, args, runtime, pending_directives=pending_directives)

        return _run(lambda: _with_new_calls(ctx, runtime, turns, body()))

    def swarm_post(args: Any, **runtime: Any) -> str:
        return _run(lambda: _with_new_calls(ctx, runtime, turns, _post(ctx, args, runtime)))

    def swarm_read(args: Any, **runtime: Any) -> str:
        return _run(lambda: _with_new_calls(ctx, runtime, turns, _read(ctx, args, runtime, advice)))

    handlers: dict[str, Handler] = {
        "swarm_admin": swarm_admin,
        "swarm_post": swarm_post,
        "swarm_read": swarm_read,
    }
    return tuple(
        ToolSpec(schema["name"], schema, handlers[schema["name"]], schema["description"])
        for schema in (SWARM_ADMIN_SCHEMA, SWARM_POST_SCHEMA, SWARM_READ_SCHEMA)
    )
