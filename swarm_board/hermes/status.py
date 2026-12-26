"""The status of a Swarm: a short form by default, and a full form in pages that do not move."""

from __future__ import annotations

import json
import re
from collections import Counter
from collections.abc import Callable, Collection, Iterable, Iterator, Mapping, Sequence
from dataclasses import asdict, dataclass
from typing import Any

from ..core import COORDINATOR_NAME, MemberRecord, NotFoundError, SwarmBoard, SwarmRecord, ValidationError
from ..core.board import seats_used
from ..core.decisions import DecisionRecord, is_being_checked
from ..core.jobs import member_job
from ..core.member_groups import lane_leads
from ..core.models import MemberRunRecord
from ..core.open_requests import OpenRequests
from ..core.projection import (
    MemberOverview,
    StallInfo,
    SwarmSnapshot,
    derive_overview,
    detect_stall,
    hold_calls,
    read_snapshot,
)
from ..core.verdicts import RejectRound
from ..core.write_sets import git_owner as write_set_git_owner
from .config import SwarmSettings
from .division_view import SUB_COORDINATOR
from .failure_notice import failure_views
from .open_request_notice import MAX_NAMED, continue_call, stall_candidate

# UTF-8 bytes of one status, without what the tool puts around it. A swarm_read result has at most 8,000
# characters, and its posts and envelope need some of them.
ADMIN_STATUS_BYTES = 11_900
READ_STATUS_BYTES = 7_200
_FULL_HEAD_BYTES = 1_900  # what the full form keeps free for its first fields, so its pages stay the same
_NEXT_BYTES = 130
_CUT_BYTES = 600  # of a title or a goal that does not fit in a read
_PART_BYTES = 120  # what `note_part` takes
_LEAST_PART_CHARS = 256  # of a note in parts, so that none takes thousands of calls
# The `after` of a page that goes on inside a note: the Decision and the character.
_IN_A_NOTE_RE = re.compile(r"(D[1-9][0-9]*)@([1-9][0-9]{0,8})")
# A full row is counted as what never changes in it and room for the rest, so no page depends on a Run.
_FIXED_ROW_KEYS = ("name", "role", "option_hint", "workspace_policy", "owned_paths")
_CHANGING_ROW_BYTES = 300


@dataclass(frozen=True, slots=True)
class StatusReader:
    """Who reads, from the runtime identity: only the Lead gets Decisions, failures and calls."""

    is_lead: bool
    # In swarm_read a text or a write set that would fill the answer is cut, and its size is given.
    in_read: bool
    member: str = COORDINATOR_NAME

    def lane_in(self, members: Sequence[MemberRecord]) -> frozenset[str] | None:
        """Whom a sub-coordinator reads about: itself, its producers and their checkers. None for all others,
        who read about everybody."""
        if self.is_lead or self.member not in lane_leads(members):
            return None
        led = {m.name for m in members if m.manager == self.member}
        return frozenset({self.member, *led, *(m.name for m in members if m.manager in led)})

    @property
    def room(self) -> int:
        return READ_STATUS_BYTES if self.in_read else ADMIN_STATUS_BYTES


@dataclass(frozen=True, slots=True)
class _Item:
    """One entry of a list in the status. `after` finds it by `place`, also when it is only counted."""

    place: str
    section: str
    view: Mapping[str, Any] | None
    size: int = 0
    counted: Mapping[str, Any] | None = None  # of a Decision that is only counted: its note may still be read


def _size(value: Any) -> int:
    text = json.dumps(value, ensure_ascii=False, default=str)
    return len(text.encode("utf-8", "surrogatepass")) + 2


# --- views that other answers use too --------------------------------------------------------


def _lane_view(member: MemberRecord, leads: Collection[str]) -> dict[str, Any]:
    """In the row of a sub-coordinator what it is, and in the row of its producer who leads it."""
    if member.name in leads:
        return {"role": SUB_COORDINATOR}
    return {"led_by": member.manager} if member.manager in leads else {}


def member_view(member: MemberRecord) -> dict[str, Any]:
    return {
        "name": member.name,
        "role": member.role,
        "option_hint": member.option_hint,
        "workspace_policy": member.workspace_policy,
        "owned_paths": list(member.owned_paths),
        "run_state": member.run_state,
    }


def git_owner(members: Sequence[MemberRecord]) -> str | None:
    """ADR 0006: the Member whose write set holds ``.git/``, else the Lead; None without ``paths`` Members."""
    writers = [m for m in members if m.workspace_policy == "paths" and m.run_state != "killed"]
    if not writers:
        return None
    return write_set_git_owner([(m.name, m.owned_paths) for m in writers]) or COORDINATOR_NAME


def reject_round_view(reached: RejectRound) -> dict[str, Any]:
    return {
        "producer": reached.producer,
        "key": reached.key,
        "count": reached.count,
        "seqs": list(reached.seqs),
        "capped": reached.capped,
    }


def seats_view(limit: int, used: int) -> dict[str, int]:
    return {"limit": limit, "used": used, "free": max(0, limit - used)}


def _status_goal(plan: Mapping[str, Any] | None, start_goal: str | None) -> str | None:
    """Resolve the displayed goal with the pane's ``planText(plan.goal)`` fallback rule."""
    raw = plan.get("goal") if isinstance(plan, Mapping) else None
    if raw is None:
        return start_goal
    if isinstance(raw, str):
        return raw or start_goal
    if isinstance(raw, Mapping):
        for key in ("title", "label", "name", "id"):
            candidate = raw.get(key)
            if isinstance(candidate, str):
                return candidate or start_goal
    try:
        text = json.dumps(raw, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    except (TypeError, ValueError, RecursionError):
        return start_goal
    return text or start_goal


def _decision_view(record: DecisionRecord, lead_cursor: int) -> dict[str, Any]:
    head: dict[str, Any] = {"id": f"D{record.n}", "status": record.status, "title": record.title}
    if record.subject is not None:
        head["subject"] = record.subject
    if record.status == "open":
        view = {**head, "rev": record.rev}
        request = record.context
        if request is not None and request.rev == record.rev:
            view["context"] = {"wants": list(request.wants), "note": request.note}
        if is_being_checked(record):
            view["check"] = "waiting"
        return view
    answer = record.answer
    labels = {option.key: option.label for option in record.options}
    return {
        **head,
        "choice": answer.choice if answer is not None else None,
        "label": labels.get(answer.choice) if answer is not None else None,
        "note": answer.note if answer is not None else None,
        "answer_seq": record.answer_seq,
        "lead_read": record.answer_seq is not None and record.answer_seq <= lead_cursor,
    }


def _note_from(item: _Item, start: int, room: int) -> tuple[dict[str, Any], int | None] | None:
    """A Decision with its note from `start` on, as far as `room` allows, and where the next part starts.

    None when there is nothing to cut or to go on with: another kind of row, or no note after `start`.
    """
    view = item.view or item.counted or {}
    request = view.get("context")
    whole = (request or view).get("note")
    if whole is None or start >= len(whole):
        return None

    def holding(note: str) -> dict[str, Any]:
        return {**view, "context": {**request, "note": note}} if request else {**view, "note": note}

    note = whole[start:]
    left = room - _size(holding("")) - _PART_BYTES
    while len(note) > _LEAST_PART_CHARS and _size(note) > left:
        note = note[: max(_LEAST_PART_CHARS, len(note) * max(left, 0) // _size(note))]
    end = start + len(note) if start + len(note) < len(whole) else None
    if not start and end is None:
        return None
    part = {"offset": start, "next_offset": end, "total_chars": len(whole)}
    return {**holding(note), "note_part": part}, end


def _stall_view(stall: StallInfo, snapshot: SwarmSnapshot) -> dict[str, Any]:
    view: dict[str, Any] = {
        "reason": stall.reason,
        "evidence_seq": stall.evidence_seq,
        "next_actor": stall.next_actor,
        "needs_you": stall.needs_you,
    }
    if (candidate := stall_candidate(snapshot, stall)) is not None:
        view["candidate"] = asdict(candidate)
    return view


# --- one consistent state --------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class _Facts:
    board: SwarmBoard
    settings: SwarmSettings
    now: int
    snapshot: SwarmSnapshot
    overview: tuple[MemberOverview, ...]

    @classmethod
    def load(
        cls,
        board: SwarmBoard,
        swarm: SwarmRecord,
        settings: SwarmSettings,
        now: int,
        *,
        verdicts: bool = False,
    ) -> _Facts:
        snapshot = read_snapshot(board.db, swarm.id, include_verdicts=verdicts, include_requests=True)
        if snapshot is None:
            raise NotFoundError(f"Swarm {swarm.id} no longer exists")
        snapshot = hold_calls(snapshot, now=now, stall_minutes=settings.stall_minutes)
        overview = derive_overview(snapshot, now=now, stall_minutes=settings.stall_minutes)
        return cls(board, settings, now, snapshot, overview)

    @property
    def stall(self) -> StallInfo:
        return detect_stall(
            self.snapshot, now=self.now, stall_minutes=self.settings.stall_minutes, overview=self.overview
        )

    @property
    def cursors(self) -> dict[str, int]:
        return {c.member: c.last_read_seq for c in self.snapshot.cursors}

    @property
    def seats(self) -> dict[str, int]:
        used = seats_used(self.snapshot.members, self.snapshot.waiting_managers)
        return seats_view(self.settings.max_live_members, used)


# --- the full form ---------------------------------------------------------------------------


def status_view(
    board: SwarmBoard, swarm: SwarmRecord, settings: SwarmSettings, now: int, *, for_lead: bool = False
) -> dict[str, Any]:
    """The whole roster, Run counts, unread mentions and Stall, all from one projection snapshot.

    `for_lead` adds what only the Lead can act on: the failed Members and the calls to continue them.
    """
    return _whole_view(_Facts.load(board, swarm, settings, now), for_lead=for_lead)


def _whole_view(facts: _Facts, *, for_lead: bool) -> dict[str, Any]:
    snapshot, stall = facts.snapshot, facts.stall
    swarm = snapshot.swarm
    runs_by_member = Counter(r.member for r in snapshot.runs)
    open_runs = {r.member for r in snapshot.runs if r.ended_at is None and r.member != COORDINATOR_NAME}
    roster: list[dict[str, Any]] = []
    leads = lane_leads(snapshot.members)
    for m, row in zip(snapshot.members, facts.overview, strict=True):
        known = snapshot.facts[m.name]
        entry: dict[str, Any] = {
            **member_view(m),
            **_lane_view(m, leads),
            "subagent_id": m.subagent_id,
            "runs": runs_by_member[m.name],
            "run_open": m.name in open_runs,
            "unread_mentions": known.unread_mentions,
            "rule": row.rule,
        }
        if known.dispatch in ("reserved", "sent", "missing"):
            entry["dispatch"] = known.dispatch
        if row.reason is not None:
            entry["reason"] = row.reason
            entry["evidence_seq"] = row.evidence_seq
            entry["next_actor"] = row.next_actor
        if known.later_requests is not None:
            entry["open_requests"] = list(known.later_requests.seqs[:MAX_NAMED])
        roster.append(entry)
    view: dict[str, Any] = {
        "swarm": {
            "id": swarm.id,
            "title": swarm.title,
            "goal": _status_goal(swarm.plan, swarm.goal),
            "state": swarm.state,
            "head_seq": swarm.head_seq,
            "rev": swarm.rev,
        },
        "roster": roster,
        "runs_total": len(snapshot.runs),
        "idle_seconds": stall.idle_seconds,
        "stall_minutes": facts.settings.stall_minutes,
        "stalled": stall.stalled,
        "reject_rounds": [reject_round_view(r) for r in facts.board.reject_rounds(swarm.id)],
    }
    if stall.stalled:
        view["stall"] = _stall_view(stall, snapshot)
    if for_lead and snapshot.failed_members:
        view["failed_members"] = failure_views(snapshot.failed_members)
    owner = git_owner(snapshot.members)
    if owner is not None:
        view["git_owner"] = owner
    return view


def _cut(record: dict[str, Any], key: str, room: int) -> None:
    """Keep the start of a text or a list that does not fit, and say how long all of it is."""
    whole = record[key]
    if whole is None or _size(whole) <= room:
        return
    kept = whole
    while kept and _size(kept) > room:
        kept = kept[: len(kept) * room // _size(kept)]
    record[key] = kept
    record[f"{key}_{'chars' if isinstance(whole, str) else 'count'}"] = len(whole)


def _full(facts: _Facts, reader: StatusReader) -> tuple[dict[str, Any], list[_Item], int]:
    head = _whole_view(facts, for_lead=reader.is_lead)
    room = reader.room - _FULL_HEAD_BYTES - _NEXT_BYTES
    if reader.in_read:
        _cut(head["swarm"], "title", _CUT_BYTES)
        _cut(head["swarm"], "goal", _CUT_BYTES)
        for row in head["roster"]:
            _cut(row, "owned_paths", room - _CHANGING_ROW_BYTES - 500)
    items: list[_Item] = []
    if reader.is_lead:
        cursor = facts.cursors.get(COORDINATOR_NAME, 0)
        for record in facts.board.list_decisions(facts.snapshot.swarm.id):
            view = _decision_view(record, cursor)
            items.append(_Item(view["id"], "decisions", view, _size(view)))
        head["config"] = asdict(facts.settings)
        head["seats"] = facts.seats
    else:
        del head["stall_minutes"]  # a setting
    mine = reader.lane_in(facts.snapshot.members)
    rounds = [
        _Item(_reject_place(r), "reject_rounds", r if mine is None or r["producer"] in mine else None, size)
        for r, size in ((r, _size(r)) for r in head.pop("reject_rounds"))
    ]
    roster: list[_Item] = []
    for row in head.pop("roster"):
        fixed = _size({key: row[key] for key in _FIXED_ROW_KEYS})
        shown = row if mine is None or row["name"] in mine else None
        roster.append(_Item(row["name"], "roster", shown, fixed + _CHANGING_ROW_BYTES))
    # The roster comes first: a Decision or a reject round that grows would move its pages.
    return {"detail": "full", **head}, [*_as_they_joined(facts, roster), *items, *rounds], room


def _as_they_joined(facts: _Facts, roster: Iterable[_Item]) -> list[_Item]:
    """In an order that a later `enlist` can only add to, so the place of a page stays where it is."""
    order = {name: i for i, name in enumerate(facts.board.member_order(facts.snapshot.swarm.id))}
    return sorted(roster, key=lambda item: order[item.place])


def _reject_place(view: Mapping[str, Any]) -> str:
    return f"{view['producer']}/{view['key']}"


# --- the short form --------------------------------------------------------------------------


def _newest_runs(runs: Sequence[MemberRunRecord]) -> dict[str, MemberRunRecord]:
    return {run.member: run for run in sorted(runs, key=lambda run: run.id)}


def _open_matter(run: MemberRunRecord | None, unread_call: int | None) -> tuple[str, int | None] | None:
    """Why a retired Member still concerns the Lead, with the oldest post to the Lead that it did not read."""
    if run is not None and run.ended_at is None:
        return "run_open", unread_call
    return ("unread_by_lead", unread_call) if unread_call is not None else None


def _why(row: MemberOverview, matter: tuple[str, int | None] | None) -> dict[str, Any]:
    if row.reason is not None:
        return {"reason": row.reason, "evidence_seq": row.evidence_seq, "next_actor": row.next_actor}
    if matter is not None:
        return {"reason": matter[0], "evidence_seq": matter[1], "next_actor": COORDINATOR_NAME}
    if row.state_reason is not None:
        is_reject = row.state_reason == "rejected" and row.verdict is not None
        seq = row.verdict.seq if is_reject and row.verdict is not None else row.last_post_seq
        return {"reason": row.state_reason, "evidence_seq": seq, "next_actor": row.acting}
    return {"waiting_on": list(row.waiting_on), "evidence_seq": row.last_post_seq} if row.waiting_on else {}


def _route(
    member: MemberRecord, run: MemberRunRecord | None, models: Mapping[str, str] | None
) -> dict[str, Any]:
    view: dict[str, Any] = {}
    if run is not None and run.requested_option is not None:
        view["route"] = run.requested_option
    elif member.option_hint is not None:
        view["option_hint"] = member.option_hint  # suggested, and not known to be the route of a Run
    if models:
        view["models"] = models  # by who gave the name; none of them proves which model ran
    return view


def _call(
    member: MemberRecord,
    run: MemberRunRecord | None,
    failed_calls: Mapping[str, str],
    later: OpenRequests | None,
    *,
    is_held: bool,
) -> dict[str, Any]:
    """What the Lead needs to reach the subagent: the whole call, or its id until the host takes one."""
    subagent = (run.subagent_id if run is not None else None) or member.subagent_id
    if subagent is None:
        return {}
    if member.run_state == "killed":
        return {"stop": f'delegate_task(action="stop", subagent_id="{subagent}")'}
    if member.run_state != "stopped" or is_held:
        return {"subagent_id": subagent}
    if member.name in failed_calls:
        return {"continue": failed_calls[member.name]}
    if later is not None:
        return {"continue": continue_call(subagent, later.seqs)}
    generic = f'delegate_task(action="continue", subagent_id="{subagent}", message="<next instruction>")'
    return {"continue": generic}


def _short_rows(facts: _Facts, reader: StatusReader, failed_calls: Mapping[str, str]) -> Iterator[_Item]:
    snapshot, cursors = facts.snapshot, facts.cursors
    runs = _newest_runs(snapshot.runs)
    models = facts.board.named_models(snapshot.swarm.id)
    starts = facts.board.member_starts(snapshot.swarm.id)
    unread_calls = facts.board.unread_calls(snapshot.swarm.id, COORDINATOR_NAME)
    leads, mine = lane_leads(snapshot.members), reader.lane_in(snapshot.members)
    for member, row in zip(snapshot.members, facts.overview, strict=True):
        known, run = snapshot.facts[member.name], runs.get(member.name)
        is_retired = member.run_state == "killed"
        matter = _open_matter(run, unread_calls.get(member.name)) if is_retired else None
        if (is_retired and matter is None) or (mine is not None and member.name not in mine):
            yield _Item(member.name, "roster", None)
            continue
        route = _route(member, run, models.get(run.id) if run is not None else None)
        view: dict[str, Any] = {
            "name": member.name,
            "job": member_job(member.role, route.get("route"), None, member.option_hint),
            "role": member.role,
            "state": row.state,
            "run_state": member.run_state,
            "read_to": cursors.get(member.name, 0),
            "unread_mentions": known.unread_mentions,
            **_lane_view(member, leads),
        }
        if known.latest_post is not None:
            view["last_post_seq"] = known.latest_post.seq
            view["last_post_at"] = known.latest_post.created_at
        if member.name in starts:
            view["reads_from"] = starts[member.name] + 1  # what is before it was not read
        view |= _why(row, matter)
        if known.dispatch in ("reserved", "sent", "missing"):
            view["dispatch"] = known.dispatch
        view |= route
        if known.later_requests is not None:
            view["open_requests"] = list(known.later_requests.seqs[:MAX_NAMED])
        can_reach = reader.is_lead or (mine is not None and member.manager == reader.member)
        if can_reach and member.name != COORDINATOR_NAME and (matter is None or matter[0] == "run_open"):
            is_held = member.name in snapshot.held
            view |= _call(member, run, failed_calls, known.later_requests, is_held=is_held)
        yield _Item(member.name, "roster", view, _size(view))


def _short_decisions(facts: _Facts) -> tuple[list[_Item], dict[str, Any]]:
    """Open Decisions and the answers that the Lead has not settled; the settled ones are counted."""
    sid, cursor = facts.snapshot.swarm.id, facts.cursors.get(COORDINATOR_NAME, 0)
    settled_answers = facts.board.settled_answers(sid)
    items: list[_Item] = []
    settled: list[DecisionRecord] = []
    for record in facts.board.list_decisions(sid):
        view = _decision_view(record, cursor)
        if record.status == "withdrawn" or record.n in settled_answers:
            settled.append(record)
            items.append(_Item(view["id"], "decisions", None, counted=view))
        else:
            items.append(_Item(view["id"], "decisions", view, _size(view)))
    subjects = list(dict.fromkeys(d.subject for d in settled if d.subject is not None))
    return items, {"count": len(settled), "subjects": subjects}


def _short(facts: _Facts, reader: StatusReader) -> tuple[dict[str, Any], list[_Item], int]:
    snapshot, stall = facts.snapshot, facts.stall
    swarm = snapshot.swarm
    retired = {m.name for m in snapshot.members if m.run_state == "killed"}
    head: dict[str, Any] = {
        "detail": "short",
        "full": {"action": "status", "detail": "full"},
        "now": facts.now,
        "swarm": {"id": swarm.id, "state": swarm.state, "head_seq": swarm.head_seq, "rev": swarm.rev},
        "idle_seconds": stall.idle_seconds,
        "stalled": stall.stalled,
        "retired": len(retired),
    }
    if stall.stalled:
        head["stall"] = _stall_view(stall, snapshot)
    if (owner := git_owner(snapshot.members)) is not None:
        head["git_owner"] = owner
    items: list[_Item] = []
    failed_calls: dict[str, str] = {}
    if reader.is_lead:
        head["seats"] = facts.seats
        if snapshot.failed_members:
            # The call of each Member is in its row.
            groups = failure_views(snapshot.failed_members)
            for group in groups:
                failed_calls |= group.pop("continue")
            head["failed_members"] = groups
        items, head["decisions_settled"] = _short_decisions(facts)
        waiting = [
            m.name
            for m in snapshot.members
            if m.manager is None and snapshot.facts[m.name].dispatch in ("reserved", "missing")
        ]
        if left := [name for name in waiting if name not in retired]:
            head["not_dispatched"] = left
            _cut(head, "not_dispatched", _CUT_BYTES)
    items += _as_they_joined(facts, _short_rows(facts, reader, failed_calls))
    of_retired = 0
    mine = reader.lane_in(snapshot.members)
    for view in map(reject_round_view, facts.board.reject_rounds(swarm.id)):
        if mine is not None and view["producer"] not in mine:
            continue
        is_shown = view["producer"] not in retired
        of_retired += not is_shown
        items.append(_Item(_reject_place(view), "reject_rounds", view if is_shown else None, _size(view)))
    if of_retired:
        head["reject_rounds_retired"] = of_retired
    return head, items, reader.room - _size(head) - _NEXT_BYTES


# --- pages -----------------------------------------------------------------------------------

_FORMS: dict[str, Callable[[_Facts, StatusReader], tuple[dict[str, Any], list[_Item], int]]] = {
    "short": _short,
    "full": _full,
}


def status_page(  # noqa: PLR0913 - the state to read, who reads it and which page
    board: SwarmBoard,
    swarm: SwarmRecord,
    settings: SwarmSettings,
    now: int,
    reader: StatusReader,
    *,
    detail: str = "short",
    after: str | None = None,
) -> dict[str, Any]:
    """One page of the short or the full status. `after` is the place that the page before it gave.

    A page starts after a place and not at a number, and each list only grows at its end, so nothing of the
    first page's time is lost or repeated when a list changes. The reject rounds, which any verdict can add
    to, are the last list. Only the note of a Decision that is too long for a page of its own is ever cut, and
    the next page then starts inside it.
    """
    if detail not in _FORMS:
        raise ValidationError('detail must be "short" or "full"')
    head, items, room = _FORMS[detail](_Facts.load(board, swarm, settings, now), reader)
    rest, note_at = items, 0
    if after is not None:
        inside = _IN_A_NOTE_RE.fullmatch(after)
        place, note_at = (inside[1], int(inside[2])) if inside else (after, 0)
        at = next((i for i, item in enumerate(items) if item.place == place), None)
        if at is None or (note_at and _note_from(items[at], note_at, room) is None):
            raise ValidationError(
                "after must be the value that next has in a status", step="Leave it out to start again."
            )
        rest = items[at:] if note_at else items[at + 1 :]
        same = {key: head["swarm"][key] for key in ("id", "head_seq", "rev")}
        head = {"detail": detail, "swarm": same}
    page: dict[str, list[Any]] = {"reject_rounds": [], "roster": []}
    if reader.is_lead:
        page = {"decisions": [], **page}
    last, used, stops = "", 0, False
    for item in rest:
        view, size, goes_on = item.view, item.size, None
        if note_at or (not last and size > room):
            part = _note_from(item, note_at, room)
            note_at = 0
            if part is not None:
                view, goes_on = part
                size = _size(view)
        if view is None:
            continue
        used += size
        stops = bool(last) and used > room
        if stops:
            break
        page[item.section].append(view)
        last = item.place
        if goes_on is not None:
            last, stops = f"{last}@{goes_on}", True
            break
    if stops:
        form = {"detail": "full"} if detail == "full" else {}
        return {"next": {"action": "status", **form, "after": last}, **head, **page}
    return {**head, **page}


# --- seats -----------------------------------------------------------------------------------


def finished_members(board: SwarmBoard, swarm: SwarmRecord, settings: SwarmSettings, now: int) -> list[str]:
    """The Members that can be retired now: their work is accepted, and nobody waits for them.

    A worker is finished when its delivery was accepted. A verifier or a scout is finished when the Lead has
    read its `[done]`, no Member waits for it, and no producer that it rejected still owes a fix.
    """
    facts = _Facts.load(board, swarm, settings, now, verdicts=True)
    live = {row.name: row for row in facts.overview if row.state not in ("retired", "lead")}
    needed = {name for row in live.values() for name in row.waiting_on}
    latest = {(event.by, event.producer): event.kind for event in facts.snapshot.verdicts}
    needed |= {
        by
        for (by, producer), kind in latest.items()
        if kind == "rejected" and producer in live and live[producer].state != "accepted"
    }
    cursor = facts.cursors.get(COORDINATOR_NAME, 0)
    return [
        row.name
        for row in live.values()
        if row.run_state == "stopped"
        and row.name not in needed
        and (row.state == "accepted" or (row.state == "done" and (row.last_post_seq or 0) <= cursor))
    ]
