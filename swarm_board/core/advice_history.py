"""Advice for a worker: what of its history may go out, to whom, and how often (ADR 0015).

Only what is named here goes out. A part of a request that this module does not know is left out, and a
format that it does not know has no history.
"""

from __future__ import annotations

import json
import re
from collections.abc import Iterator, Mapping, Sequence
from typing import Any

Row = tuple[str, str]  # who speaks (user, assistant or result) and the text

TOTAL_CHARS = 240_000
_HEAD_ROWS, _HEAD_CHARS = 2, 30_000  # the brief
_NEWEST_ROWS, _NEWEST_CHARS = 20, 8_000
_OLDER_CHARS = 600
_IMAGE = "[image]"
_NOTE_ROOM = 60  # for the line about the steps that are left out

_THINKING = re.compile(
    r"<(think|thinking|thought|reasoning|reasoning_scratchpad)>.*?(?:</\1>|\Z)", re.IGNORECASE | re.DOTALL
)
_THINKING_END = re.compile(
    r"\A.*</(?:think|thinking|thought|reasoning|reasoning_scratchpad)>", re.IGNORECASE | re.DOTALL
)
_DATA_URL = re.compile(r"data:[\w./+-]+;base64,[A-Za-z0-9+/=_-]+")
_TEXT_TYPES = frozenset({"text", "input_text", "output_text"})
_IMAGE_TYPES = frozenset({"image", "image_url", "input_image"})


def _list(value: Any) -> list[Any]:
    return value if isinstance(value, list) else []


def _mappings(value: Any) -> list[Mapping[str, Any]]:
    return [one for one in _list(value) if isinstance(one, Mapping)]


def _part(block: Mapping[str, Any]) -> str:
    """The text of one block, with or without a `type` (Bedrock has none); empty for any other."""
    kind = block.get("type")
    if kind in _IMAGE_TYPES or (kind is None and "image" in block):
        return _IMAGE
    if kind is None and "json" in block:
        return _json(block["json"])
    text = block.get("text")
    return text if (kind is None or kind in _TEXT_TYPES) and isinstance(text, str) else ""


def _content(value: Any) -> str:
    if isinstance(value, str):
        return value
    return "\n".join(text for block in _mappings(value) if (text := _part(block)))


def _json(value: Any) -> str:
    if isinstance(value, str):
        return value
    try:
        return json.dumps(value, ensure_ascii=False)
    except (TypeError, ValueError):
        return ""


def _call(name: Any, arguments: Any) -> str:
    return f"-> {name} {_json(arguments)}" if isinstance(name, str) else ""


def _chat(item: Mapping[str, Any]) -> Iterator[Row]:
    role = item.get("role")
    if role == "tool":
        yield "result", _content(item.get("content"))
    elif role in ("user", "assistant"):
        yield role, _content(item.get("content"))
        for call in _mappings(item.get("tool_calls")) if role == "assistant" else ():
            function = call.get("function")
            if isinstance(function, Mapping):
                yield role, _call(function.get("name"), function.get("arguments"))


def _responses(item: Mapping[str, Any]) -> Iterator[Row]:
    kind = item.get("type")
    if kind in ("function_call_output", "custom_tool_call_output"):
        yield "result", _content(item.get("output"))
    elif kind == "function_call":
        yield "assistant", _call(item.get("name"), item.get("arguments"))
    elif kind == "custom_tool_call":
        yield "assistant", _call(item.get("name"), item.get("input"))
    elif kind in (None, "message") and item.get("role") in ("user", "assistant"):
        yield item["role"], _content(item.get("content"))


def _blocks(item: Mapping[str, Any]) -> Iterator[Row]:
    """Anthropic and Bedrock: calls and results are blocks of a message."""
    role, content = item.get("role"), item.get("content")
    if role not in ("user", "assistant"):
        return
    if isinstance(content, str):
        yield role, content
    for block in _mappings(content):
        used = block if block.get("type") == "tool_use" else block.get("toolUse")
        result = block if block.get("type") == "tool_result" else block.get("toolResult")
        if isinstance(used, Mapping):
            yield "assistant", _call(used.get("name"), used.get("input"))
        elif isinstance(result, Mapping):
            yield "result", _content(result.get("content"))
        else:
            yield role, _part(block)


_READERS = {
    "chat_completions": _chat,
    "codex_responses": _responses,
    "anthropic_messages": _blocks,
    "bedrock_converse": _blocks,
}


def without_thinking(text: str) -> str:
    return _THINKING_END.sub("", _THINKING.sub("", text))


def history_rows(messages: Any, api_mode: Any) -> list[Row] | None:
    """The texts, tool calls and tool results of a request, in order; None for an unknown format."""
    reader = _READERS.get(api_mode) if isinstance(api_mode, str) else None
    if reader is None or not isinstance(messages, list):
        return None
    rows: list[Row] = []
    for item in _mappings(messages):
        for who, raw in reader(item):
            text = _DATA_URL.sub(_IMAGE, without_thinking(raw) if who == "assistant" else raw).strip()
            if not text:
                continue
            if who == "assistant" and rows and rows[-1][0] == who:  # one step, whatever the format
                rows[-1] = (who, f"{rows[-1][1]}\n{text}")
            else:
                rows.append((who, text))
    return rows


def _cut(text: str, room: int) -> str:
    if len(text) <= room:
        return text
    note = f" [... {len(text) - room} characters left out ...] "
    half = (room - len(note)) // 2
    return f"{text[: room - len(note) - half]}{note}{text[-half:]}"


def shorten(rows: Sequence[Row]) -> str:
    """At most TOTAL_CHARS: the brief, the newest steps, and of the older ones the newest that fit."""
    newest = max(_HEAD_ROWS, len(rows) - _NEWEST_ROWS)
    head = [f"[{who}] {_cut(text, _HEAD_CHARS)}" for who, text in rows[:_HEAD_ROWS]]
    tail = [f"[{who}] {_cut(text, _NEWEST_CHARS)}" for who, text in rows[newest:]]
    room = TOTAL_CHARS - _NOTE_ROOM - sum(len(line) + 2 for line in (*head, *tail))
    older: list[str] = []
    for who, text in reversed(rows[_HEAD_ROWS:newest]):
        line = f"[{who}] {_cut(text, _OLDER_CHARS)}"
        if len(line) + 2 > room:
            break
        older.append(line)
        room -= len(line) + 2
    hidden = max(0, newest - _HEAD_ROWS) - len(older)
    note = [f"[{hidden} older steps left out]"] if hidden else []
    return "\n\n".join([*head, *note, *reversed(older), *tail])
