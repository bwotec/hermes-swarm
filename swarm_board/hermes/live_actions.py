"""Listen to the tools of the Members: which kind runs, and which one ended last.

Hermes tells it to every plugin, for every chat. Only an open Run of a Member is followed, and only the kind
of the tool is kept: no name, argument, path or output.
"""

from __future__ import annotations

import functools
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from .. import live_actions
from ..core.actions import action_kind
from .config import read_show_last_action
from .hooks import (
    _ACTIVITY,
    _ACTIVITY_LOCK,
    Hook,
    _Activity,
    _fail_open,
    _optional_db_path,
    _restore_activity,
    _text,
    member_activity,
)
from .tools import _now, _storage_scope


class LiveActionListener:
    """It holds nothing itself: the plugin can be loaded again while a tool runs."""

    def __init__(self, ctx: Any) -> None:
        self._ctx = ctx

    def beside(self, name: str, callback: Hook) -> Hook:
        """The plugin's own hook with ours after it, so that a hook still has one callback and one result."""
        if name in ("subagent_start", "subagent_stop"):
            return self._with_change_of_run(name, callback)
        mine = {
            "post_tool_call": self.on_result,
            "pre_api_request": self.on_request,
            "on_session_end": self.on_own_end,
        }.get(name)
        if mine is None:
            return callback
        after = _fail_open(name, mine)

        @functools.wraps(callback)
        def both(**payload: Any) -> Any:
            result = callback(**payload)
            after(**payload)
            return result

        return both

    def own_hooks(self) -> tuple[tuple[str, Hook], ...]:
        return (("on_tool_start", _fail_open("on_tool_start", self.on_start)),)

    # Hooks

    def on_start(self, **payload: Any) -> None:
        """A call without an id comes from a script, whose own call runs already and is the older one."""
        call, run = _text(payload.get("tool_call_id")), self._run(payload)
        if call and run is not None:
            live_actions.note(*run, _now(self._ctx), call=call, starts=action_kind(payload.get("tool_name")))

    def on_result(self, **payload: Any) -> None:
        call, run = _text(payload.get("tool_call_id")), self._run(payload)
        if run is not None:
            live_actions.note(*run, _now(self._ctx), call=call, done=action_kind(payload.get("tool_name")))

    def on_request(self, **payload: Any) -> None:
        run = self._run(payload)
        if run is not None:
            live_actions.no_tool_runs(*run[:2])

    def on_own_end(self, **payload: Any) -> None:
        """The last turn of a Member ended its Run. Another turn takes that back, and is followed again."""
        entry = self._entry(session=payload.get("session_id"))
        if entry is not None and entry.ended is not None:
            self._forget(entry)

    def _with_change_of_run(self, name: str, callback: Hook) -> Hook:
        """The plugin's own hook drops the entry at the end of a Run, and at a new start in its session."""
        entry_of, forget = _fail_open(name, self._entry), _fail_open(name, self._forget_replaced)

        @functools.wraps(callback)
        def both(**payload: Any) -> Any:
            session = payload.get("child_session_id")
            entry = entry_of(session=session)
            result = callback(**payload)
            if entry is not None:
                forget(entry=entry, session=session)
            return result

        return both

    # What they share

    def _entry(self, *, session: Any) -> _Activity | None:
        return _ACTIVITY.get((_storage_scope(self._ctx), _text(session)))

    def _forget_replaced(self, *, entry: _Activity, session: Any) -> None:
        if self._entry(session=session) is not entry:
            self._forget(entry)

    def _forget(self, entry: _Activity) -> None:
        path = _optional_db_path(self._ctx)
        if path is not None and entry.run_id is not None:
            live_actions.forget(path, entry.run_id)

    def _run(self, payload: Mapping[str, Any]) -> tuple[Path, int, str] | None:
        """The store, the id and the Swarm of the open Run that this event belongs to."""
        session, task = _text(payload.get("session_id")), _text(payload.get("task_id"))
        if not session or not task:
            return None
        scope = _storage_scope(self._ctx)
        if (scope, session) not in _ACTIVITY:
            with _ACTIVITY_LOCK:
                _restore_activity(self._ctx, scope)  # once for each profile and process
        entry, path = member_activity(self._ctx, session, task), _optional_db_path(self._ctx)
        if entry is None or entry.run_id is None or entry.ended is not None or path is None:
            return None
        if not read_show_last_action(self._ctx):
            live_actions.forget(path, entry.run_id)
            return None
        return path, entry.run_id, entry.swarm_id
