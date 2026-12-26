"""Listen to the turns of the Lead: when one begins and ends, and while a form in it waits for the operator.

Hermes tells it to every plugin, for every chat. Only the chat that leads an active Swarm is written down,
and nothing of what is said in it. A question in plain chat is no event, so nobody guesses one.
"""

from __future__ import annotations

import functools
import os
import threading
from collections import OrderedDict
from collections.abc import Mapping
from contextlib import nullcontext
from dataclasses import dataclass, field
from typing import Any

from ..core.lead_activity import LeadRecord, busy_record, store_lead_record
from ..core.lead_wake import EndedTurn
from ..core.models import BusyTimeoutError
from ..host_start import read_host_pid
from .hooks import (
    Hook,
    _existing_optional_board,
    _fail_open,
    _optional_db_path,
    _record_optional_write_skipped,
    _text,
)
from .lead_wake import wake_after_turn
from .open_request_notice import LeadTurns
from .tools import _now, _storage_scope

# A turn waits this long at most for another writer. What was not written then is tried again at the next
# request to a model. After an end that can take a while, so an end waits longer.
_WAIT_MS = 50
_WAIT_AT_END_MS = 1000
_MAX_TURNS = 512


@dataclass(slots=True)
class _Turn:
    turn_id: str
    began: int
    forms: set[str] = field(default_factory=set)  # the open ones, by their id
    waits_since: int = 0
    leads: bool = False  # an active Swarm, when this was last written
    unsaved: bool = False
    # Hooks of one chat can come from several threads: the last one to write must know what the others did.
    lock: threading.Lock = field(default_factory=threading.Lock)


class LeadTurnListener:
    """The turns that run now, in memory: one entry for each chat, gone with the end of its turn."""

    def __init__(self, ctx: Any, told: LeadTurns) -> None:
        self._ctx = ctx
        self._told = told
        self._lock = threading.Lock()
        self._turns: OrderedDict[tuple[str, str], _Turn] = OrderedDict()
        self._unsaved_ends: dict[tuple[str, str], LeadRecord] = {}

    def beside(self, name: str, callback: Hook) -> Hook:
        """The plugin's own hook with ours after it, so that a hook still has one callback and one result."""
        mine = {
            "pre_llm_call": self.on_begin,
            "pre_api_request": self.on_request,
            "post_tool_call": self.on_tool,
            "on_session_end": self.on_end,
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
        return (
            ("on_human_input_request", _fail_open("on_human_input_request", self.on_form)),
            ("on_human_input_resolved", _fail_open("on_human_input_resolved", self.on_answer)),
        )

    # Hooks

    def on_begin(self, **payload: Any) -> None:
        if (key := self._lead_key(payload)) is not None:
            self._save(key, self._start(key, _text(payload.get("turn_id"))))

    def on_tool(self, **payload: Any) -> None:
        """A Swarm can start in the middle of a turn. Its Lead is then at work since the begin of the turn."""
        if payload.get("tool_name") != "swarm_admin" or (key := self._lead_key(payload)) is None:
            return
        self._save(key, self._turns.get(key) or self._start(key, _text(payload.get("turn_id"))))

    def on_request(self, **payload: Any) -> None:
        """Before each request to the model, for every chat and Member: a look into memory, nearly always."""
        for ended, idle in list(self._unsaved_ends.items()):
            self._save_end(ended, idle, _WAIT_MS)
        key = (_storage_scope(self._ctx), _text(payload.get("session_id")))
        turn = self._turns.get(key)
        if turn is not None and turn.unsaved:
            self._save(key, turn)

    def on_form(self, **payload: Any) -> None:
        key, form = self._lead_key(payload), _text(payload.get("request_id"))
        if key is None or not form:
            return
        turn = self._turns.get(key)
        if turn is not None:
            with turn.lock:
                if not turn.forms:
                    turn.waits_since = _now(self._ctx)
                turn.forms.add(form)
            if turn.leads or turn.unsaved:
                self._save(key, turn)
        else:
            self._store(key[1], self._busy("waiting", _now(self._ctx)), in_turn=True)

    def on_answer(self, **payload: Any) -> None:
        key, form = self._lead_key(payload), _text(payload.get("request_id"))
        if key is None or not form:
            return
        turn = self._turns.get(key)
        if turn is None:  # the plugin was loaded again meanwhile, or the turn is over
            self._store(key[1], self._busy("working", _now(self._ctx)), in_turn=True)
            return
        with turn.lock:
            was_open = form in turn.forms
            turn.forms.discard(form)
        if was_open and (turn.leads or turn.unsaved):
            self._save(key, turn)

    def on_end(self, **payload: Any) -> None:
        if (key := self._lead_key(payload)) is None:
            return
        with self._lock:
            turn, turn_id = self._turns.get(key), _text(payload.get("turn_id"))
            if turn is not None and turn_id and turn.turn_id and turn_id != turn.turn_id:
                return  # the late end of an earlier turn
            self._turns.pop(key, None)
        if turn is None or turn.leads or turn.unsaved:
            with turn.lock if turn is not None else nullcontext():
                idle = LeadRecord("idle", _now(self._ctx))
                leads = self._save_end(key, idle, _WAIT_AT_END_MS, in_turn=turn is None)
            # Whoever presses Stop wants quiet: that end starts no new turn.
            if leads and turn is not None and not payload.get("interrupted"):
                told = functools.partial(self._told.head_at_begin, *key)
                wake_after_turn(self._ctx, EndedTurn(key[1], turn.began, idle.since, told))

    # What they share

    def _lead_key(self, payload: Mapping[str, Any]) -> tuple[str, str] | None:
        """The chat of this event. A Member has a chat of its own, which leads no Swarm."""
        session = _text(payload.get("session_id"))
        if not session or payload.get("platform") == "subagent" or _text(payload.get("parent_session_id")):
            return None
        return _storage_scope(self._ctx), session

    def _start(self, key: tuple[str, str], turn_id: str) -> _Turn:
        turn = _Turn(turn_id, _now(self._ctx))
        with self._lock:
            self._unsaved_ends.pop(key, None)
            self._turns[key] = turn
            self._turns.move_to_end(key)
            while len(self._turns) > _MAX_TURNS:
                self._turns.popitem(last=False)
        return turn

    def _busy(self, state: Any, since: int) -> LeadRecord:
        # The plugin host is a child of the process that runs the turn, and can start again during the turn.
        pid = os.getppid() if os.environ.get("HERMES_PLUGIN_HOST_PROCESS") == "1" else os.getpid()
        path = _optional_db_path(self._ctx)
        return busy_record(
            state, since, pid=pid, gateway_pid=read_host_pid(path) if path is not None else None
        )

    def _save(self, key: tuple[str, str], turn: _Turn) -> None:
        with turn.lock:
            if self._turns.get(key) is not turn:
                return  # it ended while this waited
            busy = ("waiting", turn.waits_since) if turn.forms else ("working", turn.began)
            leads = self._store(key[1], self._busy(*busy))
            turn.unsaved = leads is None
            turn.leads = bool(leads)

    def _save_end(
        self, key: tuple[str, str], idle: LeadRecord, wait_ms: int, *, in_turn: bool = False
    ) -> bool | None:
        leads = self._store(key[1], idle, wait_ms, in_turn=in_turn)
        if leads is None:
            self._unsaved_ends[key] = idle
        else:
            self._unsaved_ends.pop(key, None)
        return leads

    def _store(
        self, session: str, record: LeadRecord, wait_ms: int = _WAIT_MS, *, in_turn: bool = False
    ) -> bool | None:
        """Whether this chat leads an active Swarm. None when another writer had the lock all the time."""
        try:
            board = _existing_optional_board(self._ctx, wait_ms)
            return board is not None and store_lead_record(board.db, session, record, in_turn=in_turn)
        except BusyTimeoutError:
            if in_turn:  # no turn is known that would try it again
                _record_optional_write_skipped()
            return None
