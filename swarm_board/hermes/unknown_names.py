"""The tool answer to texts that call names outside the roster: what to write instead."""

from __future__ import annotations

import json
import re
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from difflib import get_close_matches
from typing import Any

from ..core.mentions import parse_references, quote_names
from ..core.models import COORDINATOR_NAME, MAX_POST_BYTES, UnknownNames, UnknownNamesError

_POST = (
    "Nothing was posted. If a name is only text, put it in backticks{shown}. "
    "To call somebody, write a live name of the roster; swarm_read(status=true) lists them."
)
_WAVE = (
    "Nothing was stored and no Member was added. If a name is only text, put it in backticks{shown}. "
    "To call somebody, write a live name of the roster or of this call; "
    "a new Member goes into members of this call."
)
_SHOWN = ", as shown here"
_UNSAFE = (
    "No quoted text is safe here: backticks around these names would change what the rest of the text calls, "
    "cites or shows as code. Write it without these names, and start each code block on a line of its own."
)
_TOO_LONG = "With the backticks this text has {size} bytes. Make it at least {over} bytes shorter."
_LEAST_ROOM = 400  # characters that a brief keeps for its names when the names of all briefs do not fit
_CLOSEST_FOR = 20  # names that get suggestions; the search reads the whole roster for each
_AROUND = 40  # characters of the text on each side of a name in `quoted_parts`
_FIRST_WORD_RE = re.compile(r"\A\S*\s?")
_LAST_WORD_RE = re.compile(r"(?:\A|\s)\S*\Z")
_ORDER = ("brief", "member", "quoted_text", "quoted_parts", "rewrite", "unknown", "closest")


def unknown_names_answer(error: UnknownNamesError, budget: int) -> dict[str, Any]:
    """The refusal of a post, or of the wrong briefs of one start or enlist, within `budget` characters.

    The wrong names of every text come first, then what to change in a text that has no safe quoted form.
    Only the rest of the room goes to quoted texts and closest names.
    """
    texts = error.texts
    of_post = texts[0].brief is None
    message = _POST if of_post else _WAVE
    answer: dict[str, Any] = {"ok": False, "error": "unknown_name", "message": message.format(shown=_SHOWN)}
    left = budget - _size({**answer, "briefs": []}) + 2
    entries = _names_first(texts, left)
    if len(entries) < len(texts):
        left -= _size({"more_briefs": len(texts)})
        entries = _names_first(texts, left)
    left -= sum(_size(entry) + 2 for entry in entries)

    quoted: list[_Quoted] = []
    for wrong, entry in zip(texts, entries, strict=False):
        quoted.append(_quoted(wrong, error.roster))
        if (rewrite := quoted[-1].rewrite) and (size := _size({"rewrite": rewrite})) <= left:
            entry["rewrite"] = rewrite
            left -= size
    # The shortest texts first: what they do not use goes to the longer ones.
    order = sorted(range(len(entries)), key=lambda at: len(texts[at].text))
    for place, at in enumerate(order):
        examples = _examples(texts[at], quoted[at], error, left // (len(order) - place))
        entries[at] |= examples
        left -= _size(examples)

    entries = [{key: entry[key] for key in _ORDER if key in entry} for entry in entries]
    if not any("quoted_text" in entry or "quoted_parts" in entry for entry in entries):
        answer["message"] = message.format(shown="")
    if of_post:
        return answer | entries[0]
    answer["briefs"] = entries
    if len(entries) < len(texts):
        answer["more_briefs"] = len(texts) - len(entries)
    return answer


def _size(value: object) -> int:
    return len(json.dumps(value, ensure_ascii=False))


def _names_first(texts: Sequence[UnknownNames], left: int) -> list[dict[str, Any]]:
    """Each text with all its wrong names; only over `left` are long lists and late briefs cut."""
    entries: list[dict[str, Any]] = []
    for wrong in texts:
        entry: dict[str, Any] = (
            {} if wrong.brief is None else {"brief": wrong.brief, "member": f"@{wrong.member}"}
        )
        entries.append({**entry, "unknown": ", ".join(f"@{name}" for name in wrong.names)})
    sizes = [_size(entry) + 2 for entry in entries]
    shown = 0
    while shown < len(sizes) and min(sizes[shown], _LEAST_ROOM) <= left:
        left -= min(sizes[shown], _LEAST_ROOM)
        shown += 1
    # The shortest lists first: what they do not use goes to the longer ones.
    long = sorted((at for at in range(shown) if sizes[at] > _LEAST_ROOM), key=lambda at: sizes[at])
    for place, at in enumerate(long):
        more = left // (len(long) - place)
        if (over := sizes[at] - _LEAST_ROOM - more) > 0:
            unknown = entries[at]["unknown"]
            entries[at]["unknown"] = _cut(unknown, len(unknown) - over)
        left -= _size(entries[at]) + 2 - _LEAST_ROOM
    return entries[:shown]


def _cut(listed: str, room: int) -> str:
    kept = listed[: room - 16].rpartition(", ")[0]
    return f"{kept} and {listed.count('@') - kept.count('@')} more"


@dataclass(frozen=True, slots=True)
class _Quoted:
    """The quoted form of one text, with the places of its quoted names, or what to change instead."""

    text: str | None = None
    places: tuple[tuple[int, int], ...] = ()
    rewrite: str = ""


def _quoted(wrong: UnknownNames, roster: Sequence[str]) -> _Quoted:
    quoted = quote_names(wrong.text, wrong.names, roster=roster)
    if quoted is None:
        return _Quoted(rewrite=_UNSAFE)
    size = len(quoted[0].encode())
    over = size - MAX_POST_BYTES
    return _Quoted(*quoted, rewrite=_TOO_LONG.format(size=size, over=over) if over > 0 else "")


def _examples(wrong: UnknownNames, quoted: _Quoted, error: UnknownNamesError, room: int) -> dict[str, Any]:
    """The closest live names and the quoted text, or parts of a text that is too long, within `room`."""
    examples: dict[str, Any] = {}
    closest: dict[str, str] = {}
    for name in wrong.names[:_CLOSEST_FOR]:
        if room // 2 < _size({"closest": {**closest, f"@{name}": ""}}):
            break
        if near := _closest(name, error.live):
            closest[f"@{name}"] = ", ".join(f"@{n}" for n in near)
            if _size({"closest": closest}) > room // 2:
                del closest[f"@{name}"]
                break
    if closest:
        examples["closest"] = closest
        room -= _size(examples)
    if quoted.text is None:
        return examples
    if not quoted.rewrite and _size({"quoted_text": quoted.text}) <= room:
        return {**examples, "quoted_text": quoted.text}
    parts: list[str] = []
    for part in _parts(quoted.text, quoted.places, wrong.text, error.roster):
        if _size({"quoted_parts": [*parts, part]}) > room:
            break
        parts.append(part)
    return {**examples, "quoted_parts": parts} if parts else examples


def _parts(
    text: str, places: Sequence[tuple[int, int]], written: str, roster: Sequence[str]
) -> Iterator[str]:
    """Each quoted name of `text` with the words around it, cut at white space.

    A part can show the half of a code span or block, so on its own it could call or cite something that the
    `written` text does not. Then the part is the quoted name alone.
    """
    whole = parse_references(written, roster=roster)
    end = 0
    for start, stop in places:
        if start < end:
            continue
        head, tail = text[end:start], text[stop:]
        if len(head) > _AROUND:
            head = _FIRST_WORD_RE.sub("", head[-_AROUND:])
        if len(tail) > _AROUND:
            tail = _LAST_WORD_RE.sub("", tail[:_AROUND])
        part = head + text[start:stop] + tail
        alone = parse_references(part, roster=roster)
        if (
            alone.unknown_mentions
            or alone.mention_all > whole.mention_all
            or not {*alone.members} <= {*whole.members}
            or not {*alone.seq_refs} <= {*whole.seq_refs}
        ):
            part, tail = text[start:stop], ""
        end = stop + len(tail)
        yield part


def _closest(name: str, live: Sequence[str]) -> list[str]:
    if name == "lead":
        return [COORDINATOR_NAME]
    starts = [other for other in live if other.startswith(name)] if len(name) > 1 else []
    return list(dict.fromkeys([*starts, *get_close_matches(name, live)]))[:3]
