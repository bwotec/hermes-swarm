"""Pure parsing for @mentions and #seq references in board posts."""

from __future__ import annotations

import re
from bisect import bisect_right
from collections.abc import Iterable
from dataclasses import dataclass

_FENCED_CODE_RE = re.compile(r"```.*?```", re.DOTALL)
_INLINE_CODE_RE = re.compile(r"`[^`\n]+`")
_BACKTICK_RUN_RE = re.compile(r"`+")
_JS_WHITESPACE = (
    "\t\n\v\f\r "
    "\u00a0\u1680"
    "\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
    "\u2028\u2029\u202f\u205f\u3000\ufeff"
)
_LEADING_MENTION_RE = re.compile(
    rf"[{_JS_WHITESPACE}]*@([A-Za-z0-9][A-Za-z0-9_-]{{0,23}})"
    rf"(?![A-Za-z0-9_-]|\.[A-Za-z0-9])[,:;]*(?:[{_JS_WHITESPACE}]+|\Z)"
)
_MENTION_RE = re.compile(r"(?<![A-Za-z0-9._%+-])@([a-z0-9][a-z0-9_-]{0,23})(?![A-Za-z0-9_-]|\.[A-Za-z0-9])")
_SEQ_REF_RE = re.compile(r"(?<![\w&#/-])#([1-9][0-9]{0,8})(?![\w-])")


@dataclass(frozen=True, slots=True)
class ParsedReferences:
    """Resolved @mentions and #seq references extracted from one post."""

    members: tuple[str, ...]
    mention_all: bool
    unknown_mentions: tuple[str, ...]
    seq_refs: tuple[int, ...]


def _strip_code(text: str) -> str:
    without_fences = _FENCED_CODE_RE.sub(" ", text)
    return _INLINE_CODE_RE.sub(" ", without_fences)


def _strip_leading_mentions(text: str, recipients: tuple[str, ...]) -> str:
    if not recipients:
        return text
    routed = set(recipients)
    pos = 0
    while (match := _LEADING_MENTION_RE.match(text, pos)) is not None:
        handle = match.group(1).lower()
        if handle not in routed and not any(name.startswith(f"{handle}-") for name in recipients):
            break
        pos = match.end()
    return text[pos:]


def _strip_inline_code(line: str) -> str:
    if "`" not in line:
        return line
    runs: list[tuple[int, int]] = []
    by_length: dict[int, list[int]] = {}
    for match in _BACKTICK_RUN_RE.finditer(line):
        start, end = match.span()
        by_length.setdefault(end - start, []).append(len(runs))
        runs.append((start, end))

    parts: list[str] = []
    cursor = 0
    i = 0
    while i < len(runs):
        start, end = runs[i]
        same_length = by_length[end - start]
        next_pos = bisect_right(same_length, i)
        if next_pos < len(same_length):
            close_idx = same_length[next_pos]
            parts.append(line[cursor:start])
            parts.append(" ")
            cursor = runs[close_idx][1]
            i = close_idx + 1
        else:
            i += 1

    if not parts:
        return line
    parts.append(line[cursor:])
    return "".join(parts)


def parse_seq_references(text: str, *, recipients: Iterable[str] = ()) -> tuple[int, ...]:
    """Extract `#seq` references from post text after stripping leading routed mentions."""
    normalized_recipients = tuple(dict.fromkeys(name.strip().lower() for name in recipients if name.strip()))
    body = _strip_leading_mentions(text, normalized_recipients)
    seq_refs: list[int] = []
    seen_seqs: set[int] = set()
    in_fence = False
    for line in body.split("\n"):
        if line.lstrip(_JS_WHITESPACE).startswith("```"):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        for match in _SEQ_REF_RE.finditer(_strip_inline_code(line)):
            seq = int(match.group(1))
            if seq not in seen_seqs:
                seen_seqs.add(seq)
                seq_refs.append(seq)
    return tuple(seq_refs)


def parse_references(text: str, *, roster: Iterable[str]) -> ParsedReferences:
    """Extract @mentions (exact, prefix, @all) and #seq references from post text.

    Code fences, inline code spans, and email addresses are ignored. Prefix
    matches follow ``<prefix>-`` boundaries (for example ``@impl`` matches
    ``impl-1`` and ``impl-2``) when no exact member name matches.
    """
    cleaned = _strip_code(text)
    normalized_roster = tuple(dict.fromkeys(name.strip().lower() for name in roster if name.strip()))
    roster_set = set(normalized_roster)

    members: list[str] = []
    seen_members: set[str] = set()
    unknown: list[str] = []
    seen_unknown: set[str] = set()
    mention_all = False

    for match in _MENTION_RE.finditer(cleaned.lower()):
        token = match.group(1)
        if token == "all":
            mention_all = True
            continue
        if token in roster_set:
            if token not in seen_members:
                seen_members.add(token)
                members.append(token)
            continue
        prefix_hits = [name for name in normalized_roster if name.startswith(f"{token}-")]
        if prefix_hits:
            for hit in prefix_hits:
                if hit not in seen_members:
                    seen_members.add(hit)
                    members.append(hit)
            continue
        if token not in seen_unknown:
            seen_unknown.add(token)
            unknown.append(token)

    recipients = ("all", *members) if mention_all else tuple(members)
    seq_refs = parse_seq_references(text, recipients=recipients)

    return ParsedReferences(
        members=tuple(members),
        mention_all=mention_all,
        unknown_mentions=tuple(unknown),
        seq_refs=seq_refs,
    )
