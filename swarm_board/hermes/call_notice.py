"""Tell a working Member, in its next request to the model, that a post calls it (ADR 0013).

The same line carries one hint in a Run whose commands hit the time limit of the host twice.

Hermes copies the request of every conversation while any plugin has an ``llm_request`` callback, so ours
is there only while a Member works. It is taken away from a hook, never from the callback itself: Hermes
walks the list of callbacks at that moment and would skip the next one.

A line that was sent stays in every later request of that history, also after the setting is turned off, a
close, a restart or a continue: the newest Claude models sign their thinking together with all that stood
before it and refuse a request in which an earlier line is gone. So each line is recorded before it goes out.
"""

from __future__ import annotations

import functools
import logging
import sqlite3
import threading
import time
from collections import OrderedDict
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any, TypeVar

from ..core.call_notice import (
    NoticeLine,
    OpenRun,
    SentLine,
    find_open_run,
    goes_in_result,
    new_calls,
    notice_text,
    place_at_end,
    record_line,
    recorded_lines,
    with_lines,
)
from ..core.db import SwarmDB
from ..core.time_limit import HINT_AT, hint_text, hit_time_limit
from .config import read_call_notice
from .hooks import Hook, _existing_optional_board, _fail_open, _text, member_activity
from .open_request_notice import told_in_answer
from .tools import _now, _storage

logger = logging.getLogger(__name__)

T = TypeVar("T")

KIND = "llm_request"
MAX_LINES = 5  # for each Run
_MAX_TASKS = 512
_BUSY_TIMEOUT_MS = 50
_MAX_LOOKUP_SECONDS = 0.1
_DROPS_THE_LINE = frozenset({"moa"})  # this provider builds its own requests from the stored history


@dataclass(slots=True)
class _Task:
    """What is known about one subagent that is or was a Member. Its history outlives a Run."""

    swarm_id: str
    session: str  # of its last start
    last_session: str  # a compaction gives it a new one
    working: bool = True
    over: bool = False  # the Run ended, the Member was killed or the Swarm closed: no new line
    run: OpenRun | None = None
    sent: list[SentLine] | None = None  # None: the store could not be read yet
    time_limits: int = 0  # of the commands of this Run, as this process saw them


class CallNotice:
    """The state of one registration of the plugin, so of one profile. Building it touches no disk."""

    def __init__(self, ctx: Any) -> None:
        self._ctx = ctx
        self._lock = threading.RLock()
        self._tasks: OrderedDict[str, _Task] = OrderedDict()
        self._callback = _fail_open(KIND, self.on_request)
        self._handle: Any = None
        self._check = False  # the door may be open for nothing
        # Unloaded, or a host that has no such door or cannot take a callback away again.
        self._gone = not callable(getattr(ctx, "register_middleware", None))
        on_unload = getattr(ctx, "on_unload", None)
        if callable(on_unload):
            on_unload(self.on_unload)

    # Hooks

    def beside(self, name: str, callback: Hook) -> Hook:
        """The plugin's own hook with ours after it, so that a hook still has one callback and one result."""
        mine = {
            "subagent_start": self.on_start,
            "pre_llm_call": self.on_turn,
            "post_tool_call": self.on_tool,
            "subagent_stop": self.on_stop,
            "pre_api_request": self.on_sent,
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

    def on_start(self, **payload: Any) -> None:
        self._works(
            _text(payload.get("child_session_id")), _text(payload.get("child_subagent_id")), starts=True
        )

    def on_turn(self, **payload: Any) -> None:
        """Another turn of a Member can open its Run again (ADR 0009)."""
        name = _text(payload.get("task_id"))
        task = self._tasks.get(name)
        if task is not None and task.over:
            with self._lock:
                task.over = not self._is_open(name, task)
                self._settle()

    def on_tool(self, **payload: Any) -> None:
        if payload.get("tool_name") == "swarm_admin":
            self._look_who_is_over()
        session, name = _text(payload.get("session_id")), _text(payload.get("task_id"))
        self._works(session, name, starts=False)
        self._count_time_limit(session, name, payload)

    def on_stop(self, **payload: Any) -> None:
        session = _text(payload.get("child_session_id"))
        with self._lock:
            for name, task in self._tasks.items():
                if task.working and session in (task.session, task.last_session):
                    # A late stop of an earlier Run in the same session leaves the new Run open.
                    task.working = session == task.session and self._is_open(name, task)
            self._settle()

    def on_sent(self, **_: Any) -> None:
        """Right after the callbacks of a request ran."""
        if self._check:
            with self._lock:
                self._check = False
                self._settle()

    def on_unload(self) -> None:
        """Without the lock: Hermes holds its own while it unloads a plugin."""
        self._gone = True
        self._close()

    def _works(self, session: str, name: str, *, starts: bool) -> None:
        entry = member_activity(self._ctx, session, name) if name and not self._gone else None
        if entry is None:
            return
        with self._lock:
            task = self._tasks.get(name)
            settled = task is not None and task.working and not starts and self._handle is not None
            if task is None or starts:
                known = task.sent if task is not None else None
                task = self._tasks[name] = _Task(entry.swarm_id, session, session, sent=known)
            if task.sent is None:
                self._load(name, task)
            task.working = True
            self._tasks.move_to_end(name)
            while len(self._tasks) > _MAX_TASKS:
                self._tasks.popitem(last=False)
            if not settled:  # so the setting is not read at each step
                self._settle()

    def _count_time_limit(self, session: str, name: str, payload: Mapping[str, Any]) -> None:
        task = self._tasks.get(name)
        if task is None or member_activity(self._ctx, session, name) is None:
            return
        if hit_time_limit(payload.get("tool_name"), payload.get("result"), payload.get("error_type")):
            with self._lock:
                task.time_limits += 1

    def _look_who_is_over(self) -> None:
        with self._lock:
            for name, task in self._tasks.items():
                if task.working and not task.over:
                    task.over = not self._is_open(name, task)
            self._settle()

    # The door

    def _settle(self) -> None:
        """Under the lock: the callback is there exactly while a request can need it."""
        working = [task for task in self._tasks.values() if task.working]
        needed = any(task.sent is None or task.sent for task in working) or (
            any(not task.over for task in working) and read_call_notice(self._ctx)
        )
        if needed and self._handle is None and not self._gone:
            self._open()
        elif not needed:
            self._close()

    def _open(self) -> None:
        try:
            handle = self._ctx.register_middleware(KIND, self._callback)
        except Exception:
            logger.debug("swarm-board could not register %s; no line", KIND, exc_info=True)
            handle = None
        if not callable(getattr(handle, "dispose", None)):
            self._gone = True
            return
        self._handle = handle
        if self._gone:  # unloaded meanwhile
            self._close()

    def _close(self) -> None:
        handle, self._handle = self._handle, None
        if handle is not None:
            handle.dispose()

    # The request

    def on_request(self, **payload: Any) -> dict[str, Any] | None:
        if self._gone:
            return None
        name = _text(payload.get("task_id"))
        # Another conversation ends here: it reads no setting and never waits for the lookup of a Member.
        task = self._tasks.get(name)
        if task is None or not task.working or payload.get("provider") in _DROPS_THE_LINE:
            return None
        on = read_call_notice(self._ctx)
        if not on:
            self._check = True
        with self._lock:
            task.last_session = _text(payload.get("session_id")) or task.last_session
            if task.sent is None:
                self._load(name, task)
                self._check = True
            if task.sent is None:
                return None
            if on and not task.over:
                self._add_line(name, task, task.sent, payload)
            request = payload.get("request")
            if not isinstance(request, Mapping) or not task.sent:
                return None
            changed = with_lines(request, payload.get("api_mode"), [one.line for one in task.sent])
        return None if changed is None else {"request": changed, "source": "swarm-board"}

    def _add_line(self, name: str, task: _Task, sent: list[SentLine], payload: Mapping[str, Any]) -> None:
        api_mode = payload.get("api_mode")
        in_result = goes_in_result(api_mode, payload.get("model"), payload.get("provider"))
        lines = [one.line for one in sent]
        place = place_at_end(payload.get("request"), api_mode, in_result=in_result, lines=lines)
        if place is None:
            return
        try:
            run, seqs = self._look(name, task, sent)
            if run is None:
                return
            hint = task.time_limits >= HINT_AT and not any(s.hint and s.run_id == run.id for s in sent)
            texts = [hint_text(in_result=in_result)] if hint else []
            if seqs:
                texts.append(notice_text(seqs, in_result=in_result))
            if not texts:
                return
            line = NoticeLine(place, "\n".join(texts), in_result)
            new = SentLine(line, run_id=run.id, up_to=seqs[-1] if seqs else 0, hint=hint)
            self._record(run, name, new)
        except Exception:
            logger.debug("swarm-board could not look for or record a new line; none is sent", exc_info=True)
            return
        sent.append(new)

    # The store

    def _look(self, name: str, task: _Task, sent: list[SentLine]) -> tuple[OpenRun | None, tuple[int, ...]]:
        """The open Run and the posts that no line of it named yet; none once the Run has all its lines."""

        def look(conn: sqlite3.Connection) -> tuple[OpenRun | None, tuple[int, ...]]:
            run = task.run or find_open_run(conn, task.swarm_id, name)
            if run is None:
                return None, ()
            named = [one.up_to for one in sent if one.run_id == run.id and one.up_to]
            (began,) = conn.execute("SELECT started_at FROM member_runs WHERE id = ?", (run.id,)).fetchone()
            named_in_answer = told_in_answer(conn, run.swarm_id, run.member, began)
            seqs = new_calls(conn, run, max([*named, named_in_answer]))
            if seqs is None:
                return None, ()
            return run, seqs if len(named) < MAX_LINES else ()

        found = self._read_store(look)
        if found is None:  # no store, or one of another version
            return None, ()
        task.run = found[0]
        if task.run is None:
            task.over = self._check = True
        return found

    def _record(self, run: OpenRun, name: str, new: SentLine) -> None:
        """One short write that waits 50 ms at most. It raises when it fails, and then no line is sent."""
        board = _existing_optional_board(self._ctx)
        if board is None:
            raise LookupError("No store to record the line in")
        at = _now(self._ctx)
        board.db.write_transaction(lambda conn: record_line(conn, run, name, new, at), tell=False)

    def _load(self, name: str, task: _Task) -> None:
        """Once for each Member and process: the lines that its history already has."""
        try:
            task.sent = self._read_store(lambda conn: recorded_lines(conn, task.swarm_id, name)) or []
        except Exception:
            logger.debug("swarm-board could not read the lines of a Member; it tries again", exc_info=True)

    def _is_open(self, name: str, task: _Task) -> bool:
        try:
            return self._read_store(lambda conn: find_open_run(conn, task.swarm_id, name)) is not None
        except Exception:
            logger.debug("swarm-board could not read the Run of a Member", exc_info=True)
            return False

    def _read_store(self, fn: Callable[[sqlite3.Connection], T]) -> T | None:
        """One short read-only connection. It never creates, migrates or writes the store."""

        def bounded(conn: sqlite3.Connection) -> T:
            until = time.monotonic() + _MAX_LOOKUP_SECONDS
            conn.set_progress_handler(lambda: time.monotonic() > until, 1000)
            return fn(conn)

        path = _storage(self._ctx)[0]
        return SwarmDB(path, busy_timeout_ms=_BUSY_TIMEOUT_MS, max_retries=0).read_existing(bounded)
