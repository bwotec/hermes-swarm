"""The line for a working Member, about a post that calls it or a hint: its text and its place in a request.

The host stores no such line, so each later request gets it again at the place where it first stood.
A place is found by the tool result there, never by a bare index: after a compaction that result is gone,
and the line then goes too instead of moving. Three request formats are known, by the host's names.

A line is a message of its own after the results, or, where that costs the cache of the provider, a text
block at the end of the last result (ADR 0013).
"""

from __future__ import annotations

import hashlib
import json
import sqlite3
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from .board import _audit_detail_fits, _AuditEntry, _insert_audit
from .lane_state import leads_a_lane
from .models import CALL_NOTICE_ACTION
from .projection import _read_transaction
from .unread import load_unread

MAX_NAMED_POSTS = 5
_ITEMS_KEY = {"chat_completions": "messages", "anthropic_messages": "messages", "codex_responses": "input"}


@dataclass(frozen=True, slots=True)
class Place:
    """Right after the item whose last tool result has this call id and this text."""

    call_id: str
    digest: str
    index: int  # tells apart equal results, from a server that gives each first call the same id


@dataclass(frozen=True, slots=True)
class NoticeLine:
    place: Place
    text: str
    in_result: bool = False


@dataclass(frozen=True, slots=True)
class SentLine:
    line: NoticeLine
    run_id: int
    up_to: int  # the newest post that the line names; 0 when it names none
    hint: bool = False  # it has the hint about the time limit


@dataclass(frozen=True, slots=True)
class OpenRun:
    id: int
    swarm_id: str
    member: str


def goes_in_result(api_mode: Any, model: Any, provider: Any) -> bool:
    """Whether a message of its own could cost the cache: it ends the thinking turn of a Claude model."""
    names = f"{model} {provider}".lower()
    return api_mode == "anthropic_messages" or "claude" in names


def automatic_line(*, in_result: bool = False) -> str:
    """The last sentence of each line: who wrote it."""
    not_from = "not part of the tool result and not" if in_result else "not"
    return f"This is an automatic line of the plugin, {not_from} a message from the operator."


def notice_text(seqs: Sequence[int], *, in_result: bool = False) -> str:
    """How many posts call the Member and which. Never a word or the author of a post."""
    if len(seqs) == 1:
        what, them = f"Post #{seqs[0]} calls you", "it"
    else:
        named = ", ".join(f"#{seq}" for seq in seqs[:MAX_NAMED_POSTS])
        more = f" and {len(seqs) - MAX_NAMED_POSTS} more" if len(seqs) > MAX_NAMED_POSTS else ""
        what, them = f"{len(seqs)} posts call you: {named}{more}", "them"
    return (
        f"[swarm-board] {what}. Read {them} with swarm_read before you deliver. "
        f"{automatic_line(in_result=in_result)}"
    )


def _items(request: Any, api_mode: Any) -> list[Any] | None:
    key = _ITEMS_KEY.get(api_mode) if isinstance(api_mode, str) else None
    items = request.get(key) if key is not None and isinstance(request, Mapping) else None
    return items if isinstance(items, list) else None


def _text(content: Any) -> str:
    """The text of a result. The host wraps it in a block while a cache mark stands on it."""
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    return "".join(
        part["text"] for part in content if isinstance(part, Mapping) and isinstance(part.get("text"), str)
    )


def _blocks(item: Mapping[str, Any]) -> list[Mapping[str, Any]]:
    content = item.get("content")
    return [b for b in content if isinstance(b, Mapping)] if isinstance(content, list) else []


def _results(item: Any, api_mode: str) -> list[tuple[Any, str]]:
    """The ``(call id, text)`` of each tool result in one item of a request."""
    if not isinstance(item, Mapping):
        return []
    if api_mode == "codex_responses":
        found = item.get("type") == "function_call_output"
        return [(item.get("call_id"), _text(item.get("output")))] if found else []
    if api_mode == "chat_completions":
        return [(item.get("tool_call_id"), _text(item.get("content")))] if item.get("role") == "tool" else []
    if item.get("role") != "user":
        return []
    return [
        (b.get("tool_use_id"), _text(b.get("content")))
        for b in _blocks(item)
        if b.get("type") == "tool_result"
    ]


def _calls(item: Any, api_mode: str) -> list[Any]:
    """The id of each tool call in one item of a request."""
    if not isinstance(item, Mapping):
        return []
    if api_mode == "codex_responses":
        return [item.get("call_id")] if item.get("type") == "function_call" else []
    if item.get("role") != "assistant":
        return []
    if api_mode == "chat_completions":
        calls = item.get("tool_calls")
        return [c.get("id") for c in calls if isinstance(c, Mapping)] if isinstance(calls, list) else []
    return [b.get("id") for b in _blocks(item) if b.get("type") == "tool_use"]


def _digest(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8", "surrogatepass")).hexdigest()


def place_at_end(
    request: Any, api_mode: Any, *, in_result: bool = False, lines: Sequence[NoticeLine] = ()
) -> Place | None:
    """The end of the request, when it ends with the result of every open tool call; else None.

    Also None when one of `lines` stands there, and, for a line in the result, when that has no text.
    """
    items = _items(request, api_mode)
    if not items or not (last := _results(items[-1], api_mode)):
        return None
    if api_mode == "anthropic_messages" and _blocks(items[-1])[-1].get("type") != "tool_result":
        return None
    answered: list[Any] = []
    asked: list[Any] = []
    at = len(items) - 1
    while at >= 0 and (results := _results(items[at], api_mode)):
        answered += [call_id for call_id, _ in results]
        at -= 1
    while at >= 0 and (calls := _calls(items[at], api_mode)):
        asked += calls
        at -= 1
    if not all(isinstance(i, str) and i for i in answered + asked) or set(asked) != set(answered):
        return None
    call_id, text = last[-1]
    end = len(items) - 1
    if (in_result and not text.strip()) or any(_find(items, api_mode, line) == end for line in lines):
        return None
    return Place(call_id, _digest(text), end)


def _find(items: Sequence[Any], api_mode: str, line: NoticeLine) -> int | None:
    """The index of the item that holds the result of the line, or None when it has no place here."""
    place = line.place
    found = [
        i
        for i, item in enumerate(items)
        if (results := _results(item, api_mode))
        and results[-1][0] == place.call_id
        and _digest(results[-1][1]) == place.digest
    ]
    index = found[0] if len(found) == 1 else place.index
    if index not in found:
        return None
    splits = index + 1 < len(items) and bool(_results(items[index + 1], api_mode))
    return None if splits and not line.in_result else index


def _item(text: str, api_mode: str) -> dict[str, Any]:
    if api_mode == "codex_responses":
        return {"role": "user", "content": [{"type": "input_text", "text": text}]}
    return {"role": "user", "content": text}


def _with_text(content: Any, text: str, kind: str = "text") -> list[Any]:
    """The content of a result with one more text block. What stood there stays a block of its own."""
    before = [{"type": kind, "text": content}] if isinstance(content, str) else list(content)
    return [*before, {"type": kind, "text": text}]


def _with_result_text(item: Mapping[str, Any], text: str, api_mode: str) -> dict[str, Any]:
    if api_mode == "codex_responses":
        return {**item, "output": _with_text(item["output"], text, "input_text")}
    if api_mode == "chat_completions":
        return {**item, "content": _with_text(item["content"], text)}
    blocks = list(item["content"])
    at = max(i for i, b in enumerate(blocks) if isinstance(b, Mapping) and b.get("type") == "tool_result")
    blocks[at] = {**blocks[at], "content": _with_text(blocks[at]["content"], text)}
    return {**item, "content": blocks}


def with_lines(
    request: Mapping[str, Any], api_mode: Any, lines: Sequence[NoticeLine]
) -> dict[str, Any] | None:
    """The request with each line that has a place in it, or None when none has. `request` stays as it is."""
    items = _items(request, api_mode)
    if not items:
        return None
    out = list(items)
    after: dict[int, list[dict[str, Any]]] = {}
    for line in lines:
        index = _find(items, api_mode, line)
        if index is None:
            continue
        if line.in_result:
            out[index] = _with_result_text(out[index], line.text, api_mode)
        after.setdefault(index, [])
        if not line.in_result:
            after[index].append(_item(line.text, api_mode))
    if not after:
        return None
    return {
        **request,
        _ITEMS_KEY[api_mode]: [one for i, item in enumerate(out) for one in (item, *after.get(i, ()))],
    }


# A Run counts while it is open, its Member is not killed and its Swarm is active.
_OPEN_RUN_SQL = (
    "FROM member_runs AS r JOIN swarms AS s ON s.id = r.swarm_id AND s.state = 'active' "
    "JOIN members AS m ON m.swarm_id = r.swarm_id AND m.name = r.member AND m.run_state != 'killed' "
    "WHERE r.ended_at IS NULL AND "
)


def find_open_run(conn: sqlite3.Connection, swarm_id: str, task: str) -> OpenRun | None:
    """The open Run of this runtime task in an active Swarm, or None."""
    row = conn.execute(
        f"SELECT r.id, r.member {_OPEN_RUN_SQL} r.swarm_id = ? AND r.subagent_id = ? "
        "ORDER BY r.id DESC LIMIT 1",
        (swarm_id, task),
    ).fetchone()
    return None if row is None else OpenRun(id=int(row[0]), swarm_id=swarm_id, member=str(row[1]))


def new_calls(conn: sqlite3.Connection, run: OpenRun, after: int) -> tuple[int, ...] | None:
    """The posts above `after` that call the Member and that it has not read; None when the Run is over.

    What "unread" means is the Board's own rule. New: written since the Run began, because the Cursor of the
    first Wave starts at 0 and every old call to everyone is unread for it. A system post calls nobody but a
    sub-coordinator, who learns from it that the Lead gave a Member of its Lane other work.
    """
    with _read_transaction(conn):
        row = conn.execute(f"SELECT r.started_at {_OPEN_RUN_SQL} r.id = ?", (run.id,)).fetchone()
        if row is None:
            return None
        unread = load_unread(conn, run.swarm_id, run.member).get(run.member, ())
        counts_all = any(post.kind == "system" for post in unread) and leads_a_lane(
            conn, run.swarm_id, run.member
        )
    return tuple(
        post.seq
        for post in unread
        if post.seq > after and (post.kind != "system" or counts_all) and post.created_at >= row["started_at"]
    )


def record_line(conn: sqlite3.Connection, run: OpenRun, task: str, sent: SentLine, at: int) -> None:
    """Keep a line before it goes out: its own text and its place, never a word of a post or of a result."""
    place = sent.line.place
    detail = {
        "task": task,
        "run_id": sent.run_id,
        "up_to": sent.up_to,
        "text": sent.line.text,
        "in_result": sent.line.in_result,
        "call_id": place.call_id,
        "digest": place.digest,
        "index": place.index,
    }
    if sent.hint:
        detail["hint"] = True
    if not _audit_detail_fits(detail):
        raise ValueError("The record of the line is too long")
    _insert_audit(conn, _AuditEntry(run.swarm_id, at, run.member, CALL_NOTICE_ACTION, detail))


def recorded_lines(conn: sqlite3.Connection, swarm_id: str, task: str) -> list[SentLine]:
    """Every line that this subagent ever got, in order: a continued one has its whole history again."""
    rows = conn.execute(
        "SELECT detail_redacted_json FROM audit_events WHERE swarm_id = ? AND action = ? "
        "AND json_extract(detail_redacted_json, '$.task') = ? ORDER BY id",
        (swarm_id, CALL_NOTICE_ACTION, task),
    )
    found = [json.loads(row[0]) for row in rows]
    return [
        SentLine(
            NoticeLine(Place(d["call_id"], d["digest"], d["index"]), d["text"], d["in_result"]),
            run_id=d["run_id"],
            up_to=d["up_to"],
            hint=d.get("hint") is True,
        )
        for d in found
    ]
