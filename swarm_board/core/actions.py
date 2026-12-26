"""The kind of a Member's last action: all that is ever stored about a tool call (ADR 0011)."""

from __future__ import annotations

from typing import Literal, cast, get_args

ActionKind = Literal["read", "edit", "run", "search", "delegate", "board", "other"]

_KINDS: frozenset[str] = frozenset(get_args(ActionKind))

# Whole names only. A guess from part of a name would let an MCP server choose the word the pane shows.
_KIND_BY_TOOL: dict[str, ActionKind] = {
    "read_file": "read",
    "web_extract": "read",
    "vision_analyze": "read",
    "video_analyze": "read",
    "skill_view": "read",
    "skills_list": "read",
    "write_file": "edit",
    "patch": "edit",
    "skill_manage": "edit",
    "terminal": "run",
    "process_manage": "run",
    "execute_code": "run",
    "search_files": "search",
    "web_search": "search",
    "x_search": "search",
    "session_search": "search",
    "delegate_task": "delegate",
    "swarm_read": "board",
    "swarm_post": "board",
    "swarm_admin": "board",
}


def action_kind(tool_name: object) -> ActionKind:
    """The kind of the tool with exactly this name; ``other`` for every name outside the table."""
    return _KIND_BY_TOOL.get(tool_name, "other") if isinstance(tool_name, str) else "other"


def stored_action_kind(value: object) -> ActionKind | None:
    """A kind read back from the store, or None for anything that is not one of the seven."""
    return cast(ActionKind, value) if isinstance(value, str) and value in _KINDS else None
