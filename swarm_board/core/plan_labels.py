"""How long the labels of a Plan are, in words (pure functions; a guide, never a rule)."""

from __future__ import annotations

from collections.abc import Iterator, Mapping
from typing import Any, Literal

LabelKind = Literal["goal title", "summary", "thread title", "task"]

MAX_WORDS: dict[LabelKind, int] = {"goal title": 8, "summary": 12, "thread title": 4, "task": 6}


def word_count(text: str) -> int:
    """The pieces between spaces that have a letter or a digit: the same rule for every language."""
    return sum(any(char.isalnum() for char in piece) for piece in text.split())


def _entries(value: Any) -> list[Any]:
    """The tasks or threads of a Plan in any of its forms, a Member name mapped to a label included."""
    if isinstance(value, Mapping):
        return list(value.values())
    return value if isinstance(value, list) else []


def _title(entry: Any) -> Any:
    return entry.get("title") if isinstance(entry, Mapping) else entry


def _labels(plan: Mapping[str, Any]) -> Iterator[tuple[LabelKind, str]]:
    goal = plan.get("goal")
    found: list[tuple[LabelKind, Any]] = [("goal title", _title(goal))]
    if isinstance(goal, Mapping):
        found.append(("summary", goal.get("summary")))
    tasks = list(_entries(plan.get("tasks")))
    for thread in _entries(plan.get("threads")):
        found.append(("thread title", _title(thread)))
        if isinstance(thread, Mapping):
            tasks += _entries(thread.get("tasks"))
    found += [("task", _title(task)) for task in tasks]
    for kind, text in found:
        if isinstance(text, str):
            yield kind, " ".join(text.split())


def long_labels(previous: Mapping[str, Any], plan: Mapping[str, Any]) -> list[tuple[LabelKind, str]]:
    """The labels over the guide length that ``previous`` does not have, each once, on one line each."""
    old = set(_labels(previous))
    return [
        (kind, text)
        for kind, text in dict.fromkeys(_labels(plan))
        if word_count(text) > MAX_WORDS[kind] and (kind, text) not in old
    ]
