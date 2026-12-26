"""Keep what each Member does now, write it beside the store and wake the panes, once a second at most.

A hook only changes memory. One thread writes for the whole process, and is gone when nothing waits. It leaves
the event to the sender of `pane_news`, because a client can hold that call for seconds. What is
known is plain data on the interpreter: two copies of the plugin, or one that was loaded again in the middle
of a tool, share it, so they keep one file and one rate.
"""

from __future__ import annotations

import json
import os
import sys
import threading
import time
from collections import OrderedDict
from collections.abc import Callable
from contextlib import suppress
from dataclasses import asdict
from pathlib import Path
from time import sleep
from typing import Any

from .core.lead_activity import busy_record
from .core.live_file import KEPT_SECONDS, folder_of, remove_live, remove_old, write_live
from .host_start import read_host_pid
from .pane_news import tell_panes

STATE_NAME = "_swarm_board_last_actions_1"  # another number when the shape below changes
THREAD_NAME = "swarm-board-last-actions"
GAP_SECONDS = 1.0
MAX_RUNS = 256  # of one home; so many fit into what a reader takes
MAX_TOOLS = 32  # of one Run, side by side

_Kept = dict[str, Any]
_Runs = OrderedDict[int, _Kept]


def _state() -> dict[str, Any]:
    state: dict[str, Any] = vars(sys).setdefault(
        STATE_NAME,
        {
            "lock": threading.Lock(),  # for the data below; never held while a file is written
            "at_work": threading.Lock(),  # never waited for
            "waiting": threading.Event(),
            "wake": False,
            "homes": {},  # by the path of the store: its Runs by id, the one heard of last at the end
            "unwritten": set(),
            "written": set(),
        },
    )
    return state


def _tell(state: dict[str, Any]) -> None:
    state["waiting"].set()
    if not state["at_work"].acquire(blocking=False):
        return  # the thread that has it looks again before and after it gives it back
    try:
        threading.Thread(target=_work, args=(state,), name=THREAD_NAME, daemon=True).start()
    except BaseException:
        state["at_work"].release()
        raise


def _work(state: dict[str, Any]) -> None:
    try:
        while state["waiting"].is_set():
            state["waiting"].clear()
            with state["lock"]:
                wake, state["wake"] = state["wake"], False
            _write(state)
            if wake:
                with suppress(Exception):  # no thread for the event: a pane finds the file with its next poll
                    tell_panes()
            sleep(GAP_SECONDS)
    finally:
        state["at_work"].release()
    if state["waiting"].is_set():
        _tell(state)


def _write(state: dict[str, Any]) -> None:
    with state["lock"]:
        unwritten, state["unwritten"] = state["unwritten"], set()
        homes = {
            home: {run: _entry(kept) for run, kept in state["homes"].get(home, {}).items()}
            for home in unwritten
        }
    for home, runs in homes.items():
        with suppress(Exception):  # a full disk, or a folder that is not ours: the next event writes it all
            _write_home(Path(home), runs, is_first=home not in state["written"])
            state["written"].add(home)


def _entry(kept: _Kept) -> _Kept:
    entry = {"swarm": kept["swarm"], "seen": kept["seen"]}
    if kept["done"] is not None:
        entry["done"] = kept["done"]
    if kept["tools"]:  # the one that runs longest, so that the row does not jump between them
        entry["running"] = min(kept["tools"].values(), key=lambda tool: tool[1])
    return entry


def _write_home(db_path: Path, runs: dict[int, _Kept], *, is_first: bool) -> None:
    folder = folder_of(db_path)
    if is_first:
        with suppress(OSError):
            remove_old(folder, time.time())
    if not runs:
        remove_live(folder)
        return
    process = asdict(busy_record("working", 0, pid=os.getpid(), gateway_pid=read_host_pid(db_path)))
    named = {name: process[name] for name in ("pid", "is_gateway", "machine", "uptime")}
    write_live(folder, json.dumps({"process": named, "runs": runs}, separators=(",", ":")))


def _change(db_path: Path, change: Callable[[_Runs], bool], *, wake: bool) -> None:
    state, home = _state(), str(db_path)
    with state["lock"]:
        runs = state["homes"].setdefault(home, OrderedDict())
        is_changed = change(runs)
        if not runs:
            del state["homes"][home]
        if is_changed:
            state["unwritten"].add(home)
            state["wake"] = state["wake"] or wake
    if is_changed:
        _tell(state)


def note(  # noqa: PLR0913 - one event of one Run
    db_path: Path,
    run_id: int,
    swarm_id: str,
    now: int,
    *,
    call: str = "",
    starts: str | None = None,
    done: str | None = None,
) -> None:
    """A tool of this Run starts, or gave a result: the one names its kind. `call` is the id of the call."""

    def change(runs: _Runs) -> bool:
        kept = runs.setdefault(run_id, {"swarm": swarm_id, "seen": now, "done": None, "tools": {}})
        runs.move_to_end(run_id)
        kept["seen"] = now
        if done is not None:
            kept["tools"].pop(call, None)
            kept["done"] = [done, now]
        elif len(kept["tools"]) < MAX_TOOLS:
            kept["tools"][call] = [starts, now]
        while len(runs) > MAX_RUNS or next(iter(runs.values()))["seen"] < now - KEPT_SECONDS:
            runs.popitem(last=False)
        return True

    _change(db_path, change, wake=True)


def no_tool_runs(db_path: Path, run_id: int) -> None:
    """The Member asks its model again, so each of its tools is over, also one whose end never came."""

    def change(runs: _Runs) -> bool:
        kept = runs.get(run_id)
        if kept is None or not kept["tools"]:
            return False
        kept["tools"].clear()
        return True

    _change(db_path, change, wake=True)


def forget(db_path: Path, run_id: int) -> None:
    """The Run is over, or nothing may be kept of it. Its end wakes the panes itself."""
    _change(db_path, lambda runs: runs.pop(run_id, None) is not None, wake=False)


def wake_soon() -> None:
    """Wake the panes at the rate of these writes: for the activity that the store gets once a minute."""
    state = _state()
    with state["lock"]:
        state["wake"] = True
    _tell(state)
