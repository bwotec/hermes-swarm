"""The calls of a subagent to a verifier or scout that a producer leads: the plugin writes every word of them.

`fill` puts the whole task text in the place of the short form, before `check` compares. Whatever else could
reach the checker is refused: other words, another field, the old single-goal form of `delegate_task`,
or a steer.

A sub-coordinator writes what it wants to the producers of its Lane, after the text of the plugin, and starts
nobody else.
"""

from __future__ import annotations

import json
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from ..core import BusyTimeoutError, MemberRecord, SwarmBoard, SwarmRecord
from .config import LANES, read_call_size, read_divides, read_division
from .division_view import names_of
from .lane_calls import LaneStep, lane_step, marker_of
from .tools import producer_tasks, resolve_caller

_BUSY = "Nothing was sent: the Board is busy. Send the same call again."
_WRITTEN = (
    "The plugin writes the whole text for the Members that check a producer, so nobody steers the check of "
    "their own work: words of yours, a context, an image, a schema and a steer are refused."
)
_NOT_DUE = "This call is not due now."
# What may stand in a call beside the text. Every other field that is set could carry words to the checker.
_CALL_FIELDS = frozenset({"action", "tasks", "background", "subagent_id", "message"})
_TASK_FIELDS = frozenset({"goal", "group", "option"})


@dataclass(frozen=True, slots=True)
class _Call:
    """One `delegate_task` call, read as Hermes reads it."""

    args: Mapping[str, Any]
    action: str
    tasks: Sequence[Any]
    marked: tuple[tuple[str, str], ...]  # Swarm and Member of every marker anywhere in a start
    subagent_id: str


def _read_call(args: Any) -> _Call | None:
    """None for a call that brings no word to a Member: a start without a marker, a `list`, a `stop`."""
    from .hooks import MARKER_RE  # noqa: PLC0415 - hooks calls this module
    from .middleware import _spawn_tasks  # noqa: PLC0415 - and so does the middleware

    if not isinstance(args, Mapping):
        return None
    action = str(args.get("action") or "").strip().lower()
    subagent_id = str(args.get("subagent_id") or "").strip()
    if action in ("continue", "steer"):
        return _Call(args, action, (), (), subagent_id)
    if action not in ("", "spawn"):
        return None
    tasks = _spawn_tasks(args) or []
    everything = json.dumps({**args, "tasks": tasks}, ensure_ascii=False, default=str)
    marked = tuple((found[1], found[2]) for found in MARKER_RE.finditer(everything))
    return _Call(args, action, tasks, marked, subagent_id) if marked else None


@dataclass(frozen=True, slots=True)
class _Producer:
    """The caller, when it is a worker that leads verifiers or scouts."""

    swarm_id: str
    checkers: Mapping[str, MemberRecord]
    step: LaneStep

    def refuse(self, name: str, reason: str) -> str:
        calls = f" next_calls: {json.dumps(list(self.step.next_calls))}" if self.step.next_calls else ""
        return f"Nothing was sent to @{name}. {reason} {self.step.next_step}{calls}"


def _producer(ctx: Any, board: SwarmBoard, task_id: str) -> _Producer | None:
    """Who the caller is comes from Hermes' own id for it and from the store, never from the call."""
    found = board.find_member_by_runtime_id(subagent_id=task_id) if task_id else None
    if found is None or found[1].role != "worker":
        return None
    swarm, me = found
    step = lane_step(board, swarm.id, me.name, read_call_size(ctx))
    if step is None:
        return None
    led = [m for m in board.list_members(swarm.id) if m.manager == me.name and m.role != "worker"]
    return _Producer(swarm.id, {m.name: m for m in led}, step)


@dataclass(frozen=True, slots=True)
class _SubCoordinator:
    """The caller, when it leads producers."""

    swarm: SwarmRecord
    producers: Mapping[str, MemberRecord]
    step: LaneStep

    def named_in(self, task: Any) -> str | None:
        """The producer whose marker a task begins with."""
        goal = str(task.get("goal") or "").strip() if isinstance(task, Mapping) else ""
        return next((n for n in self.producers if goal.startswith(marker_of(self.swarm.id, n))), None)

    def due(self) -> set[str]:
        return {n for n in self.producers if marker_of(self.swarm.id, n) in self.step.short_forms()}

    def refuse(self, reason: str) -> str:
        calls = f" next_calls: {json.dumps(list(self.step.next_calls))}" if self.step.next_calls else ""
        return f"No task was sent. {reason}{calls}"


def _sub_coordinator(ctx: Any, board: SwarmBoard, task_id: str) -> _SubCoordinator | None:
    """Who the caller is comes from the same two places as for a producer."""
    found = board.find_member_by_runtime_id(subagent_id=task_id) if task_id else None
    if found is None or found[1].role != "scout":
        return None
    swarm, me = found
    led = [m for m in board.list_members(swarm.id) if m.manager == me.name and m.run_state != "killed"]
    producers = {m.name: m for m in led if m.role == "worker"}
    step = lane_step(board, swarm.id, me.name, read_call_size(ctx)) if producers else None
    return _SubCoordinator(swarm, producers, step) if step is not None else None


def _with_tasks(ctx: Any, board: SwarmBoard, me: _SubCoordinator, call: _Call) -> dict[str, Any] | None:
    """The whole text of the plugin in the place of each marker, with the words after it, and the option of
    the producer's own record."""
    named = [me.named_in(task) for task in call.tasks]
    whole = producer_tasks(ctx, board, me.swarm, [name for name in named if name in me.due()])
    options = {
        task["goal"]: task["option"]
        for next_call in me.step.next_calls
        for task in next_call.get("tasks", ())
        if "option" in task
    }

    def filled(task: Any, name: str | None) -> Any:
        if name is None or name not in whole:
            return task
        goal, marker = str(task["goal"]).strip(), marker_of(me.swarm.id, name)
        if not goal.startswith(whole[name]):
            words = goal.removeprefix(marker).strip()
            goal = f"{whole[name]}\n\n{words}" if words else whole[name]
        option = {"option": options[marker]} if marker in options else {}
        return {**{key: value for key, value in task.items() if key != "option"}, "goal": goal, **option}

    tasks = [filled(task, name) for task, name in zip(call.tasks, named, strict=True)]
    return {**call.args, "tasks": tasks} if tasks != list(call.tasks) else None


def _refuse_start_in_lane(
    ctx: Any, board: SwarmBoard, me: _SubCoordinator, call: _Call, payload: Mapping[str, Any]
) -> str | None:
    if not call.tasks:
        return me.refuse("Send each Member as an entry of tasks.")
    named = [me.named_in(task) for task in call.tasks]
    if None in named:
        return (
            f"No task was sent. You start only the Members of your Lane: {names_of(list(me.producers))}. "
            f"tasks[{named.index(None)}] is none of them. For anybody else ask @coordinator with swarm_post."
        )
    if late := [name for name in named if name not in me.due()]:
        return me.refuse(f"@{late[0]} had its start already.")
    if twice := [name for name in named if named.count(name) > 1]:
        return me.refuse(f"@{twice[0]} stands in it twice.")
    whole = _with_tasks(ctx, board, me, call)
    if whole is not None and any(
        a["goal"] != b["goal"] for a, b in zip(whole["tasks"], call.tasks, strict=True)
    ):
        return _BUSY  # nobody could fill it in a moment ago
    return _with_the_right_route(ctx, call, payload)


def _with_the_right_route(ctx: Any, call: _Call, payload: Mapping[str, Any]) -> str | None:
    """The texts are right; the routes are when the middleware changes nothing more."""
    from .middleware import apply_request  # noqa: PLC0415 - it uses this module

    sent = apply_request(ctx, payload)
    return None if sent is None or sent["args"]["tasks"] == call.tasks else _BUSY


def _refuse_message_in_lane(board: SwarmBoard, me: _SubCoordinator, call: _Call) -> str | None:
    """It writes to its producers. For an id that is no Member here Hermes decides."""
    found = board.find_member_by_runtime_id(subagent_id=call.subagent_id) if call.subagent_id else None
    if found is None or found[0].id != me.swarm.id or found[1].name in me.producers:
        return None
    target = found[1]
    if target.manager in me.producers:
        return (
            f"Nothing was sent to @{target.name}. Only @{target.manager} continues it: continue "
            f"@{target.manager} and say what is missing."
        )
    return f"Nothing was sent to @{target.name}. It is not in your Lane. Ask @coordinator with swarm_post."


def fill(ctx: Any, payload: Mapping[str, Any]) -> dict[str, Any] | None:
    """The arguments with the whole text in the place of each short form that is due, or None.

    A start also gets the option of the checker's own record, whatever stands there.

    A busy Board raises after a short wait: `check` then refuses the call, which has no text.
    """
    from .hooks import _existing_optional_board  # noqa: PLC0415 - hooks calls this module

    caller = resolve_caller(ctx, payload)
    call = _read_call(payload.get("args")) if caller.is_child else None
    if call is None or call.action == "steer" or (board := _existing_optional_board(ctx)) is None:
        return None
    if (me := _producer(ctx, board, caller.task_id)) is None:
        lead = _sub_coordinator(ctx, board, caller.task_id) if call.marked else None
        return _with_tasks(ctx, board, lead, call) if lead is not None else None
    due = me.step.short_forms()
    if call.action == "continue":  # by the subagent: the short messages of two checkers are equal
        if call.subagent_id not in due or _flat(call.args.get("message")) != due[call.subagent_id]:
            return None
        return {**call.args, "message": me.step.texts[call.subagent_id]}
    own = me.step.starts()
    tasks = [
        {**{name: value for name, value in task.items() if name != "option"}, **own[goal]}
        if isinstance(task, Mapping) and (goal := _flat(task.get("goal"))) in own
        else task
        for task in call.tasks
    ]
    return {**call.args, "tasks": tasks} if tasks != list(call.tasks) else None


def check(ctx: Any, payload: Mapping[str, Any]) -> dict[str, str] | None:
    """The refusal of a call of a subagent that would bring other words to a checker, or None."""
    from .hooks import _existing_optional_board  # noqa: PLC0415 - hooks calls this module

    call = _read_call(payload.get("args"))
    if call is None:
        return _check_free_start(ctx, payload)
    try:
        board = _existing_optional_board(ctx)
        refuse = _refuse_start if call.marked else _refuse_message
        message = refuse(ctx, board, call, payload) if board is not None else None
    except BusyTimeoutError:  # nobody can compare now, so nothing goes out
        message = _BUSY if read_divides(ctx) else None
    return {"action": "block", "message": message} if message is not None else None


def _check_free_start(ctx: Any, payload: Mapping[str, Any]) -> dict[str, str] | None:
    """A start without any marker, which only a sub-coordinator is refused. A busy Board lets it pass."""
    from .hooks import _existing_optional_board  # noqa: PLC0415 - hooks calls this module
    from .middleware import _spawn_tasks  # noqa: PLC0415 - it uses this module

    args, caller = payload.get("args"), resolve_caller(ctx, payload)
    if not caller.is_child or read_division(ctx) != LANES or not isinstance(args, Mapping):
        return None
    if str(args.get("action") or "").strip().lower() not in ("", "spawn"):
        return None
    try:
        board = _existing_optional_board(ctx)
        me = _sub_coordinator(ctx, board, caller.task_id) if board is not None else None
        call = _Call(args, "", _spawn_tasks(args) or [], (), "")
        message = _refuse_start_in_lane(ctx, board, me, call, payload) if board is not None and me else None
    except BusyTimeoutError:
        return None
    return {"action": "block", "message": message} if message is not None else None


def _refuse_start(ctx: Any, board: SwarmBoard, call: _Call, payload: Mapping[str, Any]) -> str | None:
    task_id = resolve_caller(ctx, payload).task_id
    if (lead := _sub_coordinator(ctx, board, task_id)) is not None:
        return _refuse_start_in_lane(ctx, board, lead, call, payload)
    me = _producer(ctx, board, task_id)
    named = [n for swarm, n in call.marked if me and swarm == me.swarm_id and n in me.checkers]
    if me is None or not named:
        return None
    given = {} if _others(call.args, _CALL_FIELDS) else _goals(call.tasks)
    wrong = [
        name for name in named if given.get(key := marker_of(me.swarm_id, name)) != me.step.texts.get(key)
    ]
    wrong += [name for name in named if marker_of(me.swarm_id, name) not in me.step.texts]
    if not wrong and len(named) == len(given.keys() & me.step.texts.keys()):
        return _with_the_right_route(ctx, call, payload)
    name = wrong[0] if wrong else named[0]
    key = marker_of(me.swarm_id, name)
    if key not in me.step.texts:
        return me.refuse(name, _NOT_DUE)
    return _BUSY if _flat(given.get(key)) == me.step.short_forms()[key] else me.refuse(name, _WRITTEN)


def _goals(tasks: Sequence[Any]) -> dict[str, str]:
    """By the marker with which it begins, the goal of each task that has nothing beside it."""
    plain = [task for task in tasks if isinstance(task, Mapping) and not _others(task, _TASK_FIELDS)]
    return {str(task["goal"]).strip().split("]")[0] + "]": str(task["goal"]).strip() for task in plain}


def _target_for(board: SwarmBoard, task_id: str, subagent_id: str) -> tuple[str, MemberRecord] | None:
    """The Swarm and the Member that `subagent_id` is, when the caller is a Member of that same Swarm.

    For anybody else it is an unknown id: no word of this Swarm goes out, and Hermes decides about the call.
    """
    caller = board.find_member_by_runtime_id(subagent_id=task_id) if task_id else None
    found = board.find_member_by_runtime_id(subagent_id=subagent_id) if caller and subagent_id else None
    if caller is None or found is None or found[0].id != caller[0].id:
        return None
    return found[0].id, found[1]


def _refuse_message(ctx: Any, board: SwarmBoard, call: _Call, payload: Mapping[str, Any]) -> str | None:
    task_id = resolve_caller(ctx, payload).task_id
    if (lead := _sub_coordinator(ctx, board, task_id)) is not None:
        return _refuse_message_in_lane(board, lead, call)
    if (found := _target_for(board, task_id, call.subagent_id)) is None:
        return None
    swarm_id, target = found
    me = _producer(ctx, board, task_id)
    if me is None or target.name not in me.checkers:
        return _refuse_other_member(board, swarm_id, target)
    return _refuse_to_checker(me, call, target.name)


def _refuse_to_checker(me: _Producer, call: _Call, checker: str) -> str | None:
    whole = me.step.texts.get(call.subagent_id)
    if call.action == "steer":
        return me.refuse(checker, _WRITTEN)
    if whole is None:
        return me.refuse(checker, _NOT_DUE)
    given = _flat(call.args.get("message"))
    if _others(call.args, _CALL_FIELDS) or given not in (whole, me.step.short_forms()[call.subagent_id]):
        return me.refuse(checker, _WRITTEN)
    return None if given == whole else _BUSY


def _refuse_other_member(board: SwarmBoard, swarm_id: str, checker: MemberRecord) -> str | None:
    """A manager that was retired still has the subagents of its former Members. Without a division no
    subagent has any of a Member, and without Lanes none has a worker."""
    division = board.division(swarm_id)
    if division is None or (checker.role == "worker" and division != LANES):
        return None
    who = f"@{checker.manager}" if checker.manager is not None else "the Lead"
    return f"Nothing was sent to @{checker.name}. You do not lead it: {who} does."


def _others(given: Mapping[str, Any], known: frozenset[str]) -> list[str]:
    return [name for name, value in given.items() if value and name not in known]


def _flat(text: Any) -> str:
    return " ".join(text.split()) if isinstance(text, str) else ""


__all__ = ["check", "fill"]
