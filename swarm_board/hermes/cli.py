"""``hermes swarm-board``: the operator CLI over the active profile's Swarm Board.

``list``, ``show``, ``history`` and ``doctor`` print what the read-only HTTP API returns (the same
handlers and DTOs, rendered as text unless ``--json``). ``unfinished`` only reads the store. ``prune``
and ``close`` default to a preview that changes no Swarm data. No CLI command creates a missing
database or moves a Cursor.
The handler receives only the parsed argparse namespace; the plugin context comes from
``register(ctx)`` and storage is resolved on each invocation, never at registration.
"""

from __future__ import annotations

import argparse
import contextlib
import inspect
import json
import math
import re
import sqlite3
import sys
import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import asdict, dataclass
from datetime import datetime, tzinfo
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from ..api.handlers import MAX_ACTIVITY_LIMIT, ApiContext, dispatch
from ..core import (
    COORDINATOR_NAME,
    DEFAULT_RETENTION_DAYS,
    MAX_READ_LIMIT,
    ConflictError,
    MemberRecord,
    NotFoundError,
    ReadQuery,
    SwarmBoard,
    SwarmBoardError,
)
from .config import PLUGIN_ID, auto_resume_on, read_settings, resolve_language
from .lead_wake import wakes_lead
from .middleware import dispatch_enforcement_missing
from .tools import _clock, _open_board, _profile, _storage, division_report
from .unfinished_notice import UNCONFIRMED_STEP, UNCONFIRMED_STEP_PT, leftover_notice, unfinished_lines

CLI_NAME = "swarm-board"
CLI_HELP = "Inspect, close, and prune Swarms in the active profile's Swarm Board"
CLI_DESCRIPTION = (
    "Read-only views of the active profile's Swarm Board database (list, show, tail, history, "
    "doctor, unfinished), a preview-by-default close for orphaned active Swarms, and a dry-run-by-default "
    "prune of old closed Swarms."
)
STATES = ("active", "closed", "abandoned", "all")
SHOW_POSTS = 10
DEFAULT_TAIL = 20
DEFAULT_INTERVAL = 1.5
DEFAULT_HISTORY_LIMIT = 50
MAX_OLDER_THAN_DAYS = 36_500
RETENTION_KEY = "retention_days"
OPERATOR_ACTOR = "operator"
_RUNNING_STATES: frozenset[str] = frozenset({"starting", "running"})
_SHORT_ID_LEN = 12
# C0 controls except newline and tab, DEL, and C1 controls (U+0080-U+009F).
_CONTROL_CHARS = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]")
_SWARM_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}")
SWARM_SKILL_NAME = "swarm"
SWARM_SKILL_INSTALL_CMD = "hermes skills install bwotec/hermes-swarm/skills/swarm"
_SWARM_SKILL_MISSING = f"Swarm skill (/swarm): missing (run: {SWARM_SKILL_INSTALL_CMD})"
_SWARM_SKILL_NO_RUNTIME = "Swarm skill (/swarm): unavailable (requires Hermes runtime)"
_SWARM_SKILL_LOOKUP_FAILED = "Swarm skill (/swarm): unavailable (lookup failed)"
_LEGACY_COMPRESSION_WARNING = (
    "  warning: compression.in_place is false (not supported); the Lead loses its Swarm at the next "
    "compression. Recover an orphaned Swarm with hermes swarm-board close <id> --yes."
)

ConfigReader = Callable[[], Mapping[str, Any] | None]


class _Stop(Exception):
    """End the command early: code 0 prints to stdout, any other code to stderr."""

    def __init__(self, code: int, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def _config_reader(ctx: Any) -> ConfigReader:
    reader: ConfigReader | None = getattr(ctx, "swarm_board_config_reader", None)
    if reader is None:
        from .config import _hermes_config  # noqa: PLC0415 - Hermes runtime only, lazy

        reader = _hermes_config
    return reader


def _zone(reader: ConfigReader) -> tzinfo | None:
    """Hermes' configured ``timezone``, or None for the system zone."""
    try:
        config = reader()
        name = config.get("timezone") if isinstance(config, Mapping) else None
        return ZoneInfo(name) if isinstance(name, str) and name.strip() else None
    except Exception:
        return None


@dataclass(frozen=True, slots=True)
class _Session:
    """Everything one invocation needs, resolved after argument parsing."""

    board: SwarmBoard
    api: ApiContext
    zone: tzinfo | None
    sleep: Callable[[float], None]
    max_polls: int | None
    swarm_skill_line: Callable[[], str]
    wakes_lead: Callable[[], bool]
    division: Callable[[], dict[str, Any]]
    profile: str

    @property
    def db_path(self) -> Path:
        return self.board.db.path

    def db_exists(self) -> bool:
        return self.board.db.exists()

    def no_database(self) -> str:
        return f"No Swarm Board database yet at {self.db_path}."

    def get(self, path: str, **query: str | None) -> dict[str, Any]:
        """One read-only API call; a missing database is a clean stop, other errors exit 1."""
        response = dispatch(self.api, "GET", path, {k: v for k, v in query.items() if v is not None})
        if response.status == 200:
            return response.body
        if not self.db_exists():
            raise _Stop(0, self.no_database())
        error = response.body.get("error")
        message = error.get("message") if isinstance(error, Mapping) else None
        raise _Stop(1, str(message or f"request failed with status {response.status}"))

    def when(self, ts: Any) -> str:
        if not isinstance(ts, int) or isinstance(ts, bool):
            return "-"
        moment = datetime.fromtimestamp(ts, tz=self.zone).astimezone(self.zone)
        return moment.isoformat(sep=" ", timespec="seconds")


def _open_session(ctx: Any) -> _Session:
    board = _open_board(ctx, read_settings(ctx))
    reader = _config_reader(ctx)
    _, policy = _storage(ctx)
    api = ApiContext(db_path=board.db.path, config_reader=reader, clock=_clock(ctx), journal_policy=policy)
    sleep: Callable[[float], None] = getattr(ctx, "swarm_board_sleep", None) or time.sleep
    max_polls = getattr(ctx, "swarm_board_max_polls", None)
    return _Session(
        board=board,
        api=api,
        zone=_zone(reader),
        sleep=sleep,
        max_polls=max_polls if isinstance(max_polls, int) else None,
        swarm_skill_line=lambda: _swarm_skill_line(ctx),
        wakes_lead=lambda: wakes_lead(ctx),
        division=lambda: division_report(ctx),
        profile=_profile(ctx),
    )


# --- output -----------------------------------------------------------------------------------


def _emit(text: str, *, err: bool = False) -> None:
    """The only place the CLI writes: control characters from model-written text are shown
    escaped (``\\x1b``), never sent raw to the operator's terminal. Newline and tab pass."""
    escaped = _CONTROL_CHARS.sub(lambda m: f"\\x{ord(m.group()):02x}", text)
    print(escaped, file=sys.stderr if err else sys.stdout, flush=True)


def _json_text(value: Any, indent: int | None = None) -> str:
    """JSON with no raw control character: json.dumps escapes C0; DEL and C1 (kept raw by
    ensure_ascii=False) get \\u escapes too, so it decodes to the same value."""
    text = json.dumps(value, indent=indent, ensure_ascii=False, sort_keys=indent is None)
    return _CONTROL_CHARS.sub(lambda m: f"\\u{ord(m.group()):04x}", text)


def _print_json(body: Any) -> None:
    _emit(_json_text(body, indent=2))


def _table(rows: Sequence[Sequence[str]]) -> str:
    """Left-aligned columns two spaces apart; the last column is never padded."""
    widths = [max(len(row[i]) for row in rows) for i in range(len(rows[0]) - 1)]
    lines = [
        "  ".join([*(cell.ljust(w) for cell, w in zip(row, widths, strict=False)), row[-1]]) for row in rows
    ]
    return "\n".join(line.rstrip() for line in lines)


# --- list -------------------------------------------------------------------------------------


def _list(s: _Session, args: argparse.Namespace) -> int:
    body = s.get("/swarms", state=args.state)
    if args.json:
        _print_json(body)
        return 0
    if not s.db_exists():
        raise _Stop(0, s.no_database())
    swarms = body["swarms"]
    if not swarms:
        _emit("No Swarms." if args.state == "all" else f"No {args.state} Swarms.")
        return 0
    rows = [("ID", "STATE", "MEMBERS", "HEAD", "LAST ACTIVITY", "TITLE")]
    rows += [
        (
            str(sw["id"]),
            f"{sw['state']} (stalled)" if sw["stalled"] else str(sw["state"]),
            str(sw["member_count"]),
            f"#{sw['head_seq']}",
            s.when(sw["updated_at"]),
            str(sw["title"]),
        )
        for sw in swarms
    ]
    _emit(_table(rows))
    return 0


# --- show -------------------------------------------------------------------------------------


def _indent(text: str, prefix: str = "  ") -> str:
    return "\n".join(prefix + line for line in text.splitlines())


def _post_line(s: _Session, message: Mapping[str, Any]) -> str:
    text = str(message["text"]).replace("\n", "\n    ")
    return f"#{message['seq']} {s.when(message['created_at'])} @{message['author']}: {text}"


def _evidence_text(evidence_seq: int | None) -> str:
    return "-" if evidence_seq is None else f"#{evidence_seq}"


def _needs_you_text(needs_you: object) -> str:
    return "yes" if needs_you else "no"


def _stall_line(stall: Mapping[str, Any]) -> str:
    timing = f"idle {stall['idle_seconds']}s, threshold {stall['threshold_seconds']}s"
    if stall["stalled"]:
        evidence = _evidence_text(stall["evidence_seq"])
        needs_you = _needs_you_text(stall["needs_you"])
        return (
            f"Stall: STALLED ({stall['reason']}): {timing}\n"
            f"  next: {stall['next_actor'] or '-'}  evidence: {evidence}  needs you: {needs_you}"
        )
    return f"Stall: not stalled ({timing})"


def _render_show(s: _Session, body: Mapping[str, Any]) -> str:
    swarm, overview = body["swarm"], body["overview"]
    counts = ", ".join(f"{status} {n}" for status, n in overview["counts"].items())
    members = [("MEMBER", "ROLE", "RUN", "STATUS", "RULE", "UNREAD", "LAST POST")]
    members += [
        (
            str(m["name"]),
            str(m["role"]),
            str(m["run_state"]),
            str(m["status"]),
            str(m["rule"]),
            str(m["unread_mentions"]),
            "-" if m["last_post_seq"] is None else f"#{m['last_post_seq']}",
        )
        for m in overview["members"]
    ]
    attention = [
        f"  @{m['name']}  {m['reason']}  {_evidence_text(m['evidence_seq'])}  next: {m['next_actor'] or '-'}"
        for m in overview["members"]
        if m["reason"] is not None
    ]
    attention_block = ["", "Attention:", *attention] if attention else []
    plan = json.dumps(body["plan"], indent=2, ensure_ascii=False) if body["plan"] else "(none)"
    recent = body["messages"][-SHOW_POSTS:]
    posts = "\n".join(_post_line(s, m) for m in recent) if recent else "(none)"
    return "\n".join(
        [
            f"Swarm {swarm['id']}: {swarm['title']}",
            f"State: {swarm['state']}  head #{swarm['head_seq']}  rev {swarm['rev']}",
            f"Goal: {swarm['goal'] or '-'}",
            f"Created: {s.when(swarm['created_at'])}  Updated: {s.when(swarm['updated_at'])}"
            f"  Closed: {s.when(swarm['closed_at'])}",
            _stall_line(body["stall"]),
            f"Overview: {counts}",
            "",
            _table(members),
            *attention_block,
            "",
            "Plan:",
            _indent(plan),
            "",
            f"Recent posts ({len(recent)} of #{swarm['head_seq']}):",
            _indent(posts),
        ]
    )


def _show(s: _Session, args: argparse.Namespace) -> int:
    body = s.get(f"/swarms/{args.swarm_id}")
    if args.json:
        _print_json(body)
    else:
        _emit(_render_show(s, body))
    return 0


# --- tail -------------------------------------------------------------------------------------


def _print_post(s: _Session, message: Mapping[str, Any]) -> None:
    _emit(_post_line(s, message))


def _follow(s: _Session, swarm_id: str, last: int, interval: float) -> None:
    """Poll by ``seq`` (strictly after the last printed) until Ctrl-C or the poll cap."""
    polls, drained = 0, True
    while s.max_polls is None or polls < s.max_polls:
        if drained:
            s.sleep(interval)
        polls += 1
        # No reader: a plain read that never touches a Cursor.
        page = s.board.read_messages(
            swarm_id, query=ReadQuery(since=last, limit=MAX_READ_LIMIT, advance_cursor=False)
        )
        for message in page.messages:
            if message.seq > last:
                _print_post(s, asdict(message))
                last = message.seq
        drained = not page.has_more


def _tail(s: _Session, args: argparse.Namespace) -> int:
    # The newest window and the head it was read against come from one snapshot.
    body = s.get(f"/swarms/{args.swarm_id}/messages", limit=str(max(args.tail, 1)))
    window = body["messages"][-args.tail :] if args.tail else []
    for message in window:
        _print_post(s, message)
    if not args.follow:
        return 0
    with contextlib.suppress(KeyboardInterrupt):  # Ctrl-C is the normal way to stop following
        _follow(s, args.swarm_id, int(body["head_seq"]), args.interval)
    return 0


# --- history ----------------------------------------------------------------------------------


def _history(s: _Session, args: argparse.Namespace) -> int:
    body = s.get("/activity", swarm_id=args.swarm_id, limit=str(args.limit))
    if args.json:
        _print_json(body)
        return 0
    if not s.db_exists():
        raise _Stop(0, s.no_database())
    events = body["events"]
    if not events:
        _emit("No History events.")
        return 0
    rows = [("#", "AT", "SWARM", "ACTOR", "ACTION", "DETAIL")]
    rows += [
        (
            str(e["id"]),
            s.when(e["at"]),
            str(e["swarm_id"] or "-"),
            str(e["actor"]),
            str(e["action"]),
            _json_text(e["detail"]),
        )
        for e in events
    ]
    _emit(_table(rows))
    return 0


# --- doctor -----------------------------------------------------------------------------------


def _hermes_find_all_skills() -> Any:
    from tools.skills_tool import find_all_skills  # noqa: PLC0415 - Hermes runtime only, lazy

    return find_all_skills()


def _hermes_locate_skill(name: str) -> Any:
    from tools.skills_tool import locate_skill, skill_search_dirs  # noqa: PLC0415 - Hermes runtime only

    return locate_skill(name, None, skill_search_dirs()[0])


def _has_swarm_skill(skills: Any) -> bool | None:
    if (
        not isinstance(skills, Sequence)
        or isinstance(skills, (str, bytes, bytearray))
        or any(not isinstance(item, Mapping) for item in skills)
    ):
        return None
    return any(item.get("name") == SWARM_SKILL_NAME for item in skills)


def _skill_folder(located: Any) -> str | None:
    if not isinstance(located, Sequence) or isinstance(located, (str, bytes, bytearray)) or len(located) != 3:
        return None
    err, skill_dir, _skill_md = located
    if err is not None or not isinstance(skill_dir, (str, Path)):
        return None
    return str(skill_dir).strip() or None


def _swarm_skill_line(ctx: Any) -> str:
    def seam(name: str, default: Any) -> Any:
        found = getattr(ctx, name) if inspect.getattr_static(ctx, name, None) is not None else None
        if found is not None:
            return found
        return None if getattr(ctx, "swarm_board_db_path", None) is not None else default

    try:
        find_fn = seam("swarm_board_find_all_skills", _hermes_find_all_skills)
        if find_fn is None:
            return _SWARM_SKILL_NO_RUNTIME
        present = _has_swarm_skill(find_fn())
        if not present:
            return _SWARM_SKILL_LOOKUP_FAILED if present is None else _SWARM_SKILL_MISSING
        locate_fn = seam("swarm_board_locate_skill", _hermes_locate_skill)
        if locate_fn is None:
            return _SWARM_SKILL_NO_RUNTIME
        folder = _skill_folder(locate_fn(SWARM_SKILL_NAME))
    except ImportError:
        return _SWARM_SKILL_NO_RUNTIME
    except Exception:
        return _SWARM_SKILL_LOOKUP_FAILED
    return (
        _SWARM_SKILL_LOOKUP_FAILED
        if folder is None
        else f"Swarm skill (/swarm): installed ({_one_line(folder)})"
    )


def _legacy_compression(reader: ConfigReader) -> bool:
    try:
        config = reader()
        compression = config.get("compression") if isinstance(config, Mapping) else None
        return isinstance(compression, Mapping) and compression.get("in_place") is False
    except Exception:
        return False


def _flag(value: Any) -> str:
    return "unknown" if value is None else str(value).lower()


def _member_models_line(body: Mapping[str, Any], config: Mapping[str, Any]) -> str:
    mode = config["member_models"]
    if mode != "auto":
        return f"  member_models: {mode}"
    eff = body.get("member_models_effective")
    eff_label = eff.strip() if isinstance(eff, str) and eff.strip() else "unknown"
    return f"  member_models: auto ({eff_label})"


def _division_lines(found: Mapping[str, Any] | None) -> list[str]:
    if found is None:
        return ["  division: unknown"]
    default = " (default)" if found["is_default"] else ""
    lines = [f"  division: {found['setting']}{default}, in effect: {found['in_effect']}"]
    if found["reasons"]:
        lines += [f"    {text}" for text in (*found["reasons"], f"To allow it: {found['to_allow_it']}")]
    return [*lines, f"  lane_size: {found['lane_size']}"]


def _unconfirmed_step(config: Mapping[str, Any]) -> str:
    if resolve_language(config["language"], config.get("hermes_language")) == "pt-BR":
        return f"  Próximo passo: na sessão do Lead, {UNCONFIRMED_STEP_PT}."
    return f"  Next step: from the Lead session, {UNCONFIRMED_STEP}."


def _render_doctor(
    body: Mapping[str, Any],
    *,
    swarm_skill_line: str,
    wakes_lead: bool = False,
    division: Mapping[str, Any] | None = None,
) -> str:
    db, config = body["db"], body["config"]
    unconfirmed = int(body["unconfirmed_runs"])
    lines = [f"Swarm Board doctor (plugin {body['version'] or 'unknown'})", f"Database: {db['path']}"]
    if db["exists"]:
        lines += [
            "  exists: yes",
            f"  journal_mode: {db['journal_mode']}",
            f"  user_version: {db['user_version']}",
            f"  foreign_keys: {_flag(db['foreign_keys'])}",
            f"  Swarms: {db['active_swarms']} active of {db['total_swarms']}",
        ]
        if db["journal_mode"] != "wal":
            lines.append("  warning: the database is not in WAL mode")
    else:
        lines.append("  exists: no (created by the first swarm_admin start)")
    lines.append(f"Unconfirmed Runs in active Swarms: {unconfirmed}")
    if unconfirmed > 0:
        lines.append(_unconfirmed_step(config))
    lines += [
        "Config (read-only):",
        f"  delegation.independent_completions: {_flag(config['independent_completions'])}",
    ]
    if config["independent_completions"] is False:
        lines.append(
            "    recommended: true (each Member's result reaches the Lead as it finishes; "
            "Swarm Board never changes this setting, so set it in your Hermes configuration)"
        )
    lines += [
        f"  delegation.worktree_isolation: {_flag(config['worktree_isolation'])}",
        f"  plugins.entries.swarm-board.allow_gateway_injection: {_flag(config['allow_gateway_injection'])}",
        "    a [blocked] post wakes an idle Lead, which costs one turn"
        if wakes_lead
        else "    a [blocked] post does not wake an idle Lead (docs/operations.md: Waking the Lead)",
        *_division_lines(division),
        f"  stall_minutes: {config['stall_minutes']}",
        f"  language: {config['language']}",
        f"  display.language: {config.get('hermes_language') or 'not set'}",
        _member_models_line(body, config),
    ]
    avail = body.get("member_models_available")
    reason = body.get("member_models_reason")
    lines.append(f"  member_models_available: {_flag(avail)} ({_flag(reason)})")
    if dispatch_enforcement_missing():
        lines.append(
            "  member_models_enforced: no "
            "(this Hermes has no plugin middleware; the mode is an instruction to the Lead only)"
        )
    default_route = body.get("default_route")
    model_routes = body.get("model_routes")
    if isinstance(default_route, str) and default_route:
        lines.append(f"  default route: {default_route}")
    elif model_routes is True:
        lines.append("  default route: none (the Lead's model)")
    elif model_routes is False:
        lines.append("  default route: n/a (model routes off)")
    else:
        lines.append("  default route: unknown")
    message = body.get("member_models_message")
    if message:
        lines.append(f"  note: {message}")
    if body.get("legacy_compression") is True:
        lines.append(_LEGACY_COMPRESSION_WARNING)
    lines.append(swarm_skill_line)
    return "\n".join(lines)


def _doctor(s: _Session, args: argparse.Namespace) -> int:
    body = s.get("/health")
    # The HTTP API hides the file path; the local operator needs it.
    body["db"] = {"path": str(s.db_path), **body["db"]}
    body["legacy_compression"] = _legacy_compression(s.api.config_reader)
    if args.json:
        _print_json(body)
    else:
        is_known = body["config"]["independent_completions"] is not None  # the Hermes config could be read
        _emit(
            _render_doctor(
                body,
                swarm_skill_line=s.swarm_skill_line(),
                wakes_lead=s.wakes_lead(),
                division=s.division() if is_known else None,
            )
        )
    return 0


# --- prune ------------------------------------------------------------------------------------


def _plural(count: int, word: str) -> str:
    return f"{count} {word}" if count == 1 else f"{count} {word}s"


def _retention_setting(config: Mapping[str, Any]) -> tuple[bool, Any]:
    """``(present, raw value)`` of ``retention_days`` where ``ctx.get_config`` looks: the plugin's
    ``settings``, then the legacy ``config`` subtree. Never coerced."""
    entry: Any = config
    for key in ("plugins", "entries", PLUGIN_ID):
        entry = entry.get(key) if isinstance(entry, Mapping) else None
    for subtree in ("settings", "config"):
        node = entry.get(subtree) if isinstance(entry, Mapping) else None
        if isinstance(node, Mapping) and RETENTION_KEY in node:
            return True, node[RETENTION_KEY]
    return False, None


def _threshold(s: _Session, older_than: int | None) -> tuple[int, str]:
    """Days and where they came from; an unusable setting is refused, never replaced by 30."""
    if older_than is not None:
        return older_than, "the --older-than flag"
    try:
        config = s.api.config_reader()
    except Exception:
        config = None
    if not isinstance(config, Mapping):
        raise _Stop(2, f"cannot read the Hermes config to check {RETENTION_KEY}; pass --older-than <N>d")
    present, value = _retention_setting(config)
    if not present:
        return DEFAULT_RETENTION_DAYS, "the built-in default"
    if type(value) is not int or not 1 <= value <= MAX_OLDER_THAN_DAYS:
        raise _Stop(
            2,
            f"the {RETENTION_KEY} setting is {value!r}, not a whole number of days from 1 to "
            f"{MAX_OLDER_THAN_DAYS}; fix plugins.entries.{PLUGIN_ID}.settings.{RETENTION_KEY} "
            "in config.yaml or pass --older-than <N>d",
        )
    return value, f"the {RETENTION_KEY} setting"


def _prune(s: _Session, args: argparse.Namespace) -> int:
    """Dry run unless --apply; only ``closed`` Swarms older than the threshold, never active ones.

    Deleting needs an explicit --older-than: config can be silently replaced by Hermes' last good
    copy or its defaults, so the setting and the default only ever drive the dry run."""
    if args.apply and args.older_than is None:
        raise _Stop(
            2,
            "deleting needs an explicit threshold: pass --older-than <N>d --apply "
            f"(the {RETENTION_KEY} setting and the {DEFAULT_RETENTION_DAYS}-day default "
            "only drive the dry run)",
        )
    if not s.db_exists():
        raise _Stop(0, f"{s.no_database()} Nothing to prune.")
    days, source = _threshold(s, args.older_than)
    # Show what would go first (read-only), so the deleted list can carry titles.
    preview = s.board.prune_closed_swarms(retention_days=days, apply=False)
    known = {sid: s.board.get_swarm(sid) for sid in preview.candidate_ids}
    result = s.board.prune_closed_swarms(retention_days=days, apply=True) if args.apply else preview
    ids = result.deleted_ids if args.apply else result.candidate_ids
    scope = f"older than {_plural(days, 'day')} (from {source}, closed before {s.when(result.cutoff_ts)})"
    if not ids:
        _emit(f"No closed Swarms {scope}. Nothing to delete.")
        return 0
    verb = "Deleted" if args.apply else "Dry run: would delete"
    rows = [("ID", "CLOSED", "TITLE")]
    for sid in ids:
        record = known.get(sid)
        closed = s.when(record.closed_at or record.updated_at) if record else "-"
        rows.append((sid, closed, record.title if record else "?"))
    _emit(f"{verb} {_plural(len(ids), 'closed Swarm')} {scope}:")
    _emit(_table(rows))
    if not args.apply:
        _emit(
            "Nothing was deleted. To delete them, run the same hermes invocation again with: "
            f"prune --older-than {days}d --apply"
        )
    return 0


def _older_than(text: str) -> int:
    """``<N>d``: a positive whole number of days, nothing else."""
    match = re.fullmatch(r"([0-9]{1,6})d", text)
    days = int(match.group(1)) if match else 0
    if not 1 <= days <= MAX_OLDER_THAN_DAYS:
        raise argparse.ArgumentTypeError(
            f"expected a positive number of days like 30d (1d-{MAX_OLDER_THAN_DAYS}d), got {text!r}"
        )
    return days


# --- close ------------------------------------------------------------------------------------


def _short_id(value: str) -> str:
    return value if len(value) <= _SHORT_ID_LEN else f"{value[:_SHORT_ID_LEN]}..."


def _running_members(members: Sequence[MemberRecord]) -> list[MemberRecord]:
    return [m for m in members if m.name != COORDINATOR_NAME and m.run_state in _RUNNING_STATES]


def _running_member_lines(running: Sequence[MemberRecord]) -> list[str]:
    if not running:
        return ["Running Members: none"]
    lines = [f"Running Members ({len(running)}):"]
    if any(member.subagent_id for member in running):
        lines.append("  Stop calls (run from the Hermes session that dispatched them, not this shell):")
    for member in running:
        if member.subagent_id:
            lines.append(
                f"  @{member.name} ({member.run_state}): "
                f'delegate_task(action="stop", subagent_id={json.dumps(member.subagent_id)})'
            )
        else:
            lines.append(f"  @{member.name} ({member.run_state}): no subagent id recorded")
    return lines


_LINE_ESCAPES = str.maketrans(
    {"\n": "\\n", "\r": "\\r", "\t": "\\t", "\u2028": "\\u2028", "\u2029": "\\u2029"}
)


def _one_line(text: str) -> str:
    return text.translate(_LINE_ESCAPES)


def _auto_resume(s: _Session) -> bool:
    try:
        config = s.api.config_reader()
    except Exception:
        config = None
    return isinstance(config, Mapping) and auto_resume_on(config)


def _leftover_lines(s: _Session, swarm_id: str) -> list[str]:
    return leftover_notice(s.board, swarm_id, profile=s.profile, auto_resume=lambda: _auto_resume(s)).warnings


def _unfinished(s: _Session, args: argparse.Namespace) -> int:
    """Every Member that the warning of kill and close can only count, in a Swarm of any state."""
    if not s.db_exists():
        raise _Stop(1, s.no_database())
    swarm = s.board.get_swarm(args.swarm_id)
    if swarm is None:
        raise NotFoundError(f"Swarm {args.swarm_id!r} not found")
    lines = unfinished_lines(s.board, swarm.id, auto_resume=_auto_resume(s))
    _emit("\n".join([f"Swarm {swarm.id}: {_one_line(swarm.title)}", *lines]))
    return 0


def _close(s: _Session, args: argparse.Namespace) -> int:
    """Preview (default) or close an active orphaned Swarm as the operator."""
    if not s.db_exists():
        raise _Stop(1, s.no_database())
    summary = args.summary.strip() or None if args.summary is not None else None
    if not args.yes:
        swarm = s.board.get_swarm(args.swarm_id)
        if swarm is None:
            raise NotFoundError(f"Swarm {args.swarm_id!r} not found")
        if swarm.state != "active":
            raise ConflictError(f"Swarm {args.swarm_id!r} is {swarm.state}, not active")
        running = _running_members(s.board.list_members(swarm.id))
        lines = [
            f"Swarm {swarm.id}: {_one_line(swarm.title)}",
            f"Lead session: {_one_line(_short_id(swarm.lead_session_id))}",
            f"Posts: {swarm.head_seq}",
            *_running_member_lines(running),
            *_leftover_lines(s, swarm.id),
        ]
        if summary is not None:
            lines.append(f"Summary: {_one_line(summary)}")
        lines += [
            "Closing stops no Member. The Board will no longer serve this Swarm to its Members, "
            "and late stop hooks will still end their Runs.",
            "Nothing changed. Add --yes to close.",
        ]
        _emit("\n".join(lines))
        return 0
    closed = s.board.close_swarm(args.swarm_id, actor=OPERATOR_ACTOR, summary=summary, source="the CLI")
    running = _running_members(s.board.list_members(closed.id))
    lines = [
        f"Closed Swarm {closed.id}: {_one_line(closed.title)} "
        f"(post #{closed.head_seq}, actor {OPERATOR_ACTOR})",
        f"Lead session: {_one_line(_short_id(closed.lead_session_id))}",
        *_running_member_lines(running),
        *_leftover_lines(s, closed.id),
        "No Member was stopped. The Board no longer serves this Swarm to its Members, "
        "and late stop hooks still end their Runs.",
    ]
    _emit("\n".join(lines))
    return 0


# --- argparse tree ----------------------------------------------------------------------------

Command = Callable[[_Session, argparse.Namespace], int]
_COMMANDS: dict[str, Command] = {
    "list": _list,
    "show": _show,
    "tail": _tail,
    "history": _history,
    "doctor": _doctor,
    "prune": _prune,
    "close": _close,
    "unfinished": _unfinished,
}


def _bounded_int(low: int, high: int) -> Callable[[str], int]:
    def parse(text: str) -> int:
        try:
            value = int(text)
        except ValueError:
            raise argparse.ArgumentTypeError(f"expected an integer, got {text!r}") from None
        if not low <= value <= high:
            raise argparse.ArgumentTypeError(f"must be between {low} and {high}, got {value}")
        return value

    return parse


def _swarm_id(text: str) -> str:
    """A bare id: anything with a ``/`` would address another HTTP API route."""
    if not _SWARM_ID.fullmatch(text):
        raise argparse.ArgumentTypeError(f"not a Swarm id: {text!r}")
    return text


def _positive_seconds(text: str) -> float:
    try:
        value = float(text)
    except ValueError:
        raise argparse.ArgumentTypeError(f"expected seconds, got {text!r}") from None
    if not math.isfinite(value) or value <= 0:
        raise argparse.ArgumentTypeError(f"must be a positive number of seconds, got {text!r}")
    return value


def _setup(parser: argparse.ArgumentParser) -> None:
    sub = parser.add_subparsers(dest="swarm_board_command", metavar="<command>", required=True)
    p = sub.add_parser("list", help="List Swarms with state, Members, head #seq and last activity")
    p.add_argument("--state", choices=STATES, default="all", help="Filter by state (default: all)")
    p.add_argument("--json", action="store_true", help="Print the HTTP API list DTO")
    p = sub.add_parser("show", help="Overview, Plan, Member roster, Stall and recent posts of one Swarm")
    p.add_argument("swarm_id", metavar="<id>", type=_swarm_id, help="Swarm id (sw_...)")
    p.add_argument("--json", action="store_true", help="Print the HTTP API detail DTO")
    p = sub.add_parser("tail", help="Print recent Board posts; --follow polls for new ones by #seq")
    p.add_argument("swarm_id", metavar="<id>", type=_swarm_id, help="Swarm id (sw_...)")
    p.add_argument(
        "--tail",
        type=_bounded_int(0, MAX_READ_LIMIT),
        default=DEFAULT_TAIL,
        help=f"How many recent posts to print first (0-{MAX_READ_LIMIT}, default {DEFAULT_TAIL})",
    )
    p.add_argument("--follow", action="store_true", help="Keep polling for new posts until Ctrl-C")
    p.add_argument(
        "--interval",
        type=_positive_seconds,
        default=DEFAULT_INTERVAL,
        help=f"Seconds between polls with --follow (default {DEFAULT_INTERVAL})",
    )
    p = sub.add_parser("history", help="Sanitized History (audit events) of one Swarm or the whole profile")
    p.add_argument(
        "swarm_id", metavar="<id>", nargs="?", default=None, type=_swarm_id, help="Swarm id (default: all)"
    )
    p.add_argument(
        "--limit",
        type=_bounded_int(1, MAX_ACTIVITY_LIMIT),
        default=DEFAULT_HISTORY_LIMIT,
        help=f"Newest events to print (1-{MAX_ACTIVITY_LIMIT}, default {DEFAULT_HISTORY_LIMIT})",
    )
    p.add_argument("--json", action="store_true", help="Print the HTTP API activity DTO")
    p = sub.add_parser(
        "doctor",
        help=(
            "Health: database, WAL, schema version, config flags "
            "(read-only once schema is current; first access to an older active DB migrates it)"
        ),
    )
    p.add_argument("--json", action="store_true", help="Print the health DTO, path and legacy_compression")
    p = sub.add_parser(
        "prune",
        allow_abbrev=False,
        help="List closed Swarms older than a threshold; delete them only with --older-than <N>d --apply",
        description=(
            "Without --apply this is a dry run that deletes nothing; its threshold is --older-than, else "
            f"the {RETENTION_KEY} setting, else {DEFAULT_RETENTION_DAYS} days. Deleting always needs an "
            "explicit --older-than: the setting and the default only drive the dry run."
        ),
    )
    p.add_argument(
        "--older-than",
        type=_older_than,
        default=None,
        metavar="<N>d",
        help=(
            f"Age threshold in days, e.g. 30d; required with --apply (the dry run falls back to the "
            f"{RETENTION_KEY} setting, then {DEFAULT_RETENTION_DAYS} days)"
        ),
    )
    p.add_argument(
        "--apply",
        action="store_true",
        help="Really delete; needs --older-than (the setting and the default only drive the dry run)",
    )
    p = sub.add_parser(
        "close",
        allow_abbrev=False,
        help="Preview or close an active orphaned Swarm; changes Swarm data only with --yes",
        description=(
            "Without --yes this prints a preview of the Swarm and changes no Swarm data. "
            "With --yes it closes the Swarm as actor operator and appends a system [done] post; "
            "it stops no Member."
        ),
    )
    p.add_argument("swarm_id", metavar="<id>", type=_swarm_id, help="Swarm id (sw_...)")
    p.add_argument(
        "--yes",
        action="store_true",
        help="Close the Swarm; without --yes this prints a preview and changes no Swarm data",
    )
    p.add_argument(
        "--summary",
        default=None,
        metavar="TEXT",
        help="Optional note appended to the [done] Board post",
    )
    p = sub.add_parser(
        "unfinished", help="List every Member whose declared worktree has no accepted delivery"
    )
    p.add_argument("swarm_id", metavar="<id>", type=_swarm_id, help="Swarm id (sw_...)")


def _handler(ctx: Any) -> Callable[[argparse.Namespace], int]:
    def run(args: argparse.Namespace) -> int:
        command = _COMMANDS[args.swarm_board_command]
        try:
            return command(_open_session(ctx), args)
        except _Stop as stop:
            if stop.code == 0:
                _emit(stop.message)
            else:
                _emit(f"swarm-board: {stop.message}", err=True)
            return stop.code
        except (SwarmBoardError, sqlite3.Error, OSError) as exc:
            _emit(f"swarm-board: {type(exc).__name__}: {exc}", err=True)
            return 1
        except KeyboardInterrupt:
            return 130

    return run


def cli_command(
    ctx: Any,
) -> tuple[Callable[[argparse.ArgumentParser], None], Callable[[argparse.Namespace], int]]:
    """``(setup_fn, handler_fn)`` for ``ctx.register_cli_command``; building them touches nothing."""
    return _setup, _handler(ctx)
