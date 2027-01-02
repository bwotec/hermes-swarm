"""``/swarm-board``: the in-session slash command over the calling session's active Swarm.

The handler gets the raw argument text plus the session id Hermes passes to every plugin command
(``hermes_cli/plugin_command_dispatch.py``). The Swarm is the one this session leads; storage and
config are resolved on each call, never at registration, and no read path creates the database.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from ..core import MAX_READ_LIMIT, SwarmBoard, SwarmBoardError, SwarmRecord
from .cli import (
    _CONTROL_CHARS,
    DEFAULT_TAIL,
    _evidence_text,
    _needs_you_text,
    _open_session,
    _post_line,
    _Stop,
)
from .config import PLUGIN_ID, read_auto_resume, read_settings
from .status import status_view
from .tools import _now, _open_board, _profile, _still_running, directive
from .unfinished_notice import leftover_notice

SKILL_NAMESPACE = PLUGIN_ID  # Hermes names plugin skills "<plugin name>:<skill>"
# Hermes refuses (returns None for) a name a built-in command already owns; the next one is tried.
COMMAND_NAMES = ("swarm-board", "swarmboard")
# Bare invocation already means status. An args_hint puts Desktop in text-entry mode,
# so advertise optional subcommands here instead; the handler still receives raw arguments.
COMMAND_DESCRIPTION = "This session's Swarm: [status | board [--tail N] | open | close]"
# Read-only inspection must work while the Lead's turn runs (Hermes holds other commands).
COMMAND_BUSY_POLICY = "dispatch"

USAGE = """\
Usage:
  /{cmd} [status]          this session's active Swarm
  /{cmd} board [--tail N]  latest Board posts
  /{cmd} open              how to follow the Board from a terminal
  /{cmd} close             close the active Swarm with a [done] post

Start a Swarm with /{skill}:coordinator <goal> (or /swarm <goal> if the separate skill is installed)."""
DESKTOP_HINT = (
    "In Hermes Desktop, the Swarm Board command in the command palette (Cmd+K or Ctrl+K) "
    "opens the Swarm Board pane."
)


def _active_swarm(ctx: Any, session_id: str) -> tuple[SwarmBoard, SwarmRecord] | None:
    """The Swarm this session leads, or None; never creates the database."""
    if not session_id:
        return None
    board = _open_board(ctx, read_settings(ctx))
    if not board.db.exists():
        return None
    swarm = board.get_active_swarm_for_lead(session_id)
    return None if swarm is None else (board, swarm)


def _usage(cmd: str) -> str:
    """USAGE for the registered name; only that name, never typed text, goes through format."""
    return USAGE.format(cmd=cmd, skill=SKILL_NAMESPACE)


def _escaped(text: str) -> str:
    """Model-written text reaches the terminal with control characters shown as ``\\x1b``, the
    same way ``hermes swarm-board`` prints them. Newline and tab pass."""
    return _CONTROL_CHARS.sub(lambda m: f"\\x{ord(m.group()):02x}", text)


@dataclass(frozen=True, slots=True)
class _Call:
    """One invocation: who typed it, under which command name, with which arguments."""

    ctx: Any
    cmd: str
    session_id: str
    args: tuple[str, ...]

    def no_active(self) -> str:
        return (
            f"No active Swarm in this session. /{self.cmd} checks progress; it does not start a Swarm.\n"
            f"{DESKTOP_HINT}\n\n{_usage(self.cmd)}"
        )


def _status(call: _Call) -> str:
    found = _active_swarm(call.ctx, call.session_id)
    if found is None:
        return call.no_active()
    board, swarm = found
    settings = read_settings(call.ctx)
    view = status_view(board, swarm, settings, _now(call.ctx))
    head = view["swarm"]
    stall = "STALLED" if view["stalled"] else "no"
    stall_line = f"Stall: {stall} (idle {view['idle_seconds']}s, threshold {view['stall_minutes']} min)"
    stall_info = view.get("stall")
    if stall_info is not None:
        evidence = _evidence_text(stall_info["evidence_seq"])
        needs_you = _needs_you_text(stall_info["needs_you"])
        stall_line += (
            f"  reason {stall_info['reason']}  evidence {evidence}"
            f"  next {stall_info['next_actor'] or '-'}  needs you {needs_you}"
        )
    roster_lines: list[str] = []
    for m in view["roster"]:
        state = "killed (Run still open)" if m["run_state"] == "killed" and m["run_open"] else m["run_state"]
        line = f"  @{m['name']}  {m['role']}  {state}  {m['rule']}  unread {m['unread_mentions']}"
        if m.get("reason") is not None:
            evidence = _evidence_text(m.get("evidence_seq"))
            line += f"  reason {m['reason']}  evidence {evidence}  next {m.get('next_actor') or '-'}"
        roster_lines.append(line)
    lines = [
        f"Swarm {head['id']}: {head['title']}",
        f"State: {head['state']}  head #{head['head_seq']}  Members: {len(view['roster'])}",
        f"Goal: {head['goal'] or '-'}",
        *roster_lines,
        stall_line,
    ]
    return "\n".join(lines)


def _tail_count(args: tuple[str, ...]) -> int | None:
    """``()`` or ``("--tail", "<N>")`` with N from 1 to MAX_READ_LIMIT; None for anything else."""
    if not args:
        return DEFAULT_TAIL
    if len(args) != 2 or args[0] != "--tail" or not args[1].isdecimal():
        return None
    count = int(args[1])
    return count if 1 <= count <= MAX_READ_LIMIT else None


def _board(call: _Call) -> str:
    count = _tail_count(call.args)
    if count is None:
        return f"Usage: /{call.cmd} board [--tail N], N from 1 to {MAX_READ_LIMIT} (default {DEFAULT_TAIL})."
    found = _active_swarm(call.ctx, call.session_id)
    if found is None:
        return call.no_active()
    _, swarm = found
    # The same read and the same lines as `hermes swarm-board tail <id> --tail N`: no Cursor moves.
    session = _open_session(call.ctx)
    try:
        body = session.get(f"/swarms/{swarm.id}/messages", limit=str(count))
    except _Stop as stop:
        return stop.message
    posts = body["messages"][-count:]
    if not posts:
        return "No Board posts yet."
    return "\n".join(_post_line(session, message) for message in posts)


def _open(call: _Call) -> str:
    """Text on every surface: the command cannot tell Desktop from a terminal."""
    found = _active_swarm(call.ctx, call.session_id)
    if found is None:
        return call.no_active()
    _, swarm = found
    profile = _profile(call.ctx)
    return (
        f"/{call.cmd} open only prints instructions; it opens no pane.\n"
        f"{directive(swarm.id)}\n"
        "Follow this Swarm's Board from a terminal (same profile):\n"
        f"  hermes -p {profile} swarm-board tail {swarm.id} --follow\n"
        f"{DESKTOP_HINT}"
    )


def _close(call: _Call) -> str:
    """Only the Swarm this session leads: identity is the session id Hermes passed, nothing else."""
    found = _active_swarm(call.ctx, call.session_id)
    if found is None:
        return (
            "No active Swarm in this session; nothing to close. "
            "Only the Lead session that started a Swarm can close it."
        )
    board, swarm = found
    closed = board.close_swarm(swarm.id)
    still_running = _still_running(board, closed.id)
    first = f"Closed Swarm {closed.id} with [done] at #{closed.head_seq}."
    warnings = leftover_notice(
        board, closed.id, profile=_profile(call.ctx), auto_resume=lambda: read_auto_resume(call.ctx)
    ).warnings
    if not still_running:
        return "\n".join([first, "Closing the Swarm stops no Member.", *warnings])
    lines = [
        first,
        "Closing the Swarm stops no Member. Stop each still-running Member from the Lead:",
    ]
    for item in still_running:
        detail = item["stop_call"] or "no subagent id recorded"
        if below := item.get("stops_too"):
            detail += f" (also stops {', '.join(f'@{name}' for name in below)})"
        lines.append(f"  @{item['member']}: {detail}")
    return "\n".join([*lines, *warnings])


_SUBCOMMANDS: dict[str, Callable[[_Call], str]] = {
    "status": _status,
    "board": _board,
    "open": _open,
    "close": _close,
}


_NO_ARGUMENTS = frozenset({"status", "open", "close"})


def _dispatch(call: _Call, sub: str) -> str:
    run = _SUBCOMMANDS.get(sub)
    if run is None:
        # The typed word is concatenated, never passed through str.format.
        return f"Unknown subcommand: {sub}\n\n" + _usage(call.cmd)
    if sub in _NO_ARGUMENTS and call.args:
        return f"Usage: /{call.cmd} {sub}"
    return run(call)


def command_handler(ctx: Any, cmd: str) -> Callable[..., str]:
    """The handler registered as ``/<cmd>``; building it touches no disk, database or thread."""

    def swarm_board(raw_args: str, *, session_id: str = "") -> str:
        try:
            text = raw_args.strip()
            words = text.split()
            if not words:
                return _escaped(_status(_Call(ctx, cmd, session_id or "", ())))
            call = _Call(ctx, cmd, session_id or "", tuple(words[1:]))
            return _escaped(_dispatch(call, words[0].lower()))
        except Exception as exc:
            if isinstance(exc, SwarmBoardError):
                return _escaped(f"/{cmd} could not finish: {str(exc)[:300]}")
            return _escaped(
                f"/{cmd} could not finish ({type(exc).__name__}). "
                "Check the Swarm Board database with hermes swarm-board doctor under the same profile."
            )

    return swarm_board
