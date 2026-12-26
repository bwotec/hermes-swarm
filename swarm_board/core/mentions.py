"""Pure parsing for @mentions and #seq references in board posts."""

from __future__ import annotations

import re
from bisect import bisect_right
from collections.abc import Collection, Iterable, Iterator
from dataclasses import dataclass, replace

MAX_HANDLE_CHARS = 24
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
# desktop/plugin.js has the same rules; tests/fixtures/post-references.json holds both to one table.
_LINE_MARK = r"(?:[ \t]*(?:[-*+]|[0-9]{1,9}[.)])| {0,3}#{1,6})[ \t]+"
_FENCE_RE = re.compile(rf"[{_JS_WHITESPACE}]*(`{{3,}}|~{{3,}})")
_OPENING_FENCE_RE = re.compile(rf"(?:{_LINE_MARK}|[{_JS_WHITESPACE}]*)(`{{3,}}|~{{3,}})")
_CODE = "\0"  # stands for a code span: no name, number or URL goes across it
_BLANKS = f"[{_JS_WHITESPACE}]*"
_TRAILING_FENCE_RE = re.compile(rf"(?<![`])(`{{3,}}){_BLANKS}(?:[A-Za-z0-9_+#.-]+{_BLANKS})?\Z")
_OWN_LINE_RE = re.compile(r"\n[ \t]*\Z")
_URL_STEP_RE = re.compile(rf"://|[{_JS_WHITESPACE}{_CODE}]|\*+")
# Bold text as desktop/plugin.js draws it, but it may close after a slash too: a URL may end in one.
_BOLD_OPENS_RE = re.compile(rf"(?<![\w/\\*])\*\*(?=[^{_JS_WHITESPACE}/*])")
_BOLD_CLOSES_RE = re.compile(rf"(?<=[^{_JS_WHITESPACE}*])\*\*(?![\w/\\*])")
_EXTERNAL = r"[Ii]ssues?|ISSUES?|[Tt]ickets?|TICKETS?|[Pp][Rr][Ss]?|[Pp]ulls?(?:[ -][Rr]equests?)?"
_LIST_JOINT = r"(?:[ \t]*[,&+/](?:[ \t]*(?:and|or|e|ou))?|[ \t]+(?:and|or|e|ou))"
# In this order: the numbers of issues and pull requests, a handle, a citation.
_TOKEN_RE = re.compile(
    rf"(?<!\w)(?:{_EXTERNAL})(?:[ \t]*:)?[ \t]*#[0-9]+(?:{_LIST_JOINT}[ \t]*#[0-9]+)*"
    r"|(?<![A-Za-z0-9._%+-])@(?P<handle>[A-Za-z0-9][A-Za-z0-9_-]*)(?![A-Za-z0-9_-]|\.[A-Za-z0-9]|/)"
    r"|(?<![\w&#/-])#(?P<seq>[1-9][0-9]{0,8})(?![\w-])"
)
_WRITTEN_HANDLE_RE = re.compile(r"@([A-Za-z0-9][A-Za-z0-9_-]*)")
# What stands right after a handle and would become a call or a citation after a code span.
_GLUED_RE = re.compile(r"(?:[@#][A-Za-z0-9_-]+)*")


@dataclass(frozen=True, slots=True)
class ParsedReferences:
    """Resolved @mentions and #seq references extracted from one post."""

    members: tuple[str, ...]
    mention_all: bool
    unknown_mentions: tuple[str, ...]
    seq_refs: tuple[int, ...]
    overlong_mentions: tuple[str, ...] = ()
    # Each prefix that called a group, with the names it stands for.
    groups: tuple[tuple[str, tuple[str, ...]], ...] = ()


def prose_lines(text: str) -> Iterator[str]:
    """The lines of `text` outside fenced blocks, as they are written.

    A run of three or more backticks or tildes at the start of a line opens a block, also after the
    leading handles of the post or the mark of a list item or heading; the same run later in that line
    keeps it text. An unclosed run of backticks at the end of a line, alone or with a language after it,
    opens one too. A line that starts with a run at least as long closes the block, unless the same run
    comes later in that line too; without such a line the block goes to the end. The text begins after the
    leading handles, but at the start of its line when they stand on lines of their own.
    """
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    body = 0
    while (leading := _LEADING_MENTION_RE.match(text, body)) is not None:
        body = leading.end()
    if (own_line := _OWN_LINE_RE.search(text, 0, body)) is not None:
        body = own_line.start() + 1
    fence = ""
    offset = 0
    for line in text.split("\n"):
        if fence:
            if _fence_run(_FENCE_RE.match(line)).startswith(fence):
                fence = ""
        elif (opening := _opening_fence(line, max(body - offset, 0))) is not None:
            start, fence = opening
            yield line[:start]
        else:
            yield line
        offset += len(line) + 1


def _fence_run(mark: re.Match[str] | None) -> str:
    """The run at the start of a line; empty when the same run comes again there, as around inline code."""
    if mark is None:
        return ""
    run = mark[1]
    return "" if run in re.split(f"[^{run[0]}]+", mark.string[mark.end() :]) else run


def _opening_fence(line: str, start: int) -> tuple[int, str] | None:
    """Where `line`, whose text begins at `start`, opens a fenced block, and the run that opens it."""
    opening = _OPENING_FENCE_RE.match(line, start)
    if opening is not None and (run := _fence_run(opening)):
        return opening.start(1), run
    prose = _strip_inline_code(line)
    trailing = _TRAILING_FENCE_RE.search(prose)
    return None if trailing is None else (len(line) - len(prose) + trailing.start(), trailing[1])


def _strip_inline_code(line: str) -> str:
    """`line` with each code span, between two equal runs of backticks, as one `_CODE`."""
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
            parts.append(_CODE)
            cursor = runs[close_idx][1]
            i = close_idx + 1
        else:
            i += 1

    if not parts:
        return line
    parts.append(line[cursor:])
    return "".join(parts)


def _strip_urls(line: str) -> str:
    """`line`, whose code spans are gone, without what follows `://` in its URLs.

    A URL ends at white space, at a code span and at the asterisks that close the bold text around it, when
    that text began on this line. Every other asterisk belongs to the URL.
    """
    if "://" not in line:
        return line
    parts: list[str] = []
    cursor = 0
    in_url = in_bold = False
    for step in _URL_STEP_RE.finditer(line):
        start = step.start()
        if step[0] == "://":
            if not in_url:
                parts.append(line[cursor : step.end()])
                in_url = True
            continue
        if step[0][0] == "*":
            if not (in_bold and _BOLD_CLOSES_RE.match(line, start)):
                in_bold = in_bold or (not in_url and _BOLD_OPENS_RE.match(line, start) is not None)
                continue
            in_bold = False
        if in_url:
            cursor = start
            in_url = False
    if not in_url:
        parts.append(line[cursor:])
    return "".join(parts)


def parse_references(text: str, *, roster: Iterable[str]) -> ParsedReferences:
    """Extract @mentions (exact, prefix, @all) and #seq references from post text.

    Code, URLs, email addresses, package scopes and the numbers of issues and pull requests are
    ignored. Prefix matches follow ``<prefix>-`` boundaries (for example ``@impl`` matches
    ``impl-1`` and ``impl-2``) when no exact member name matches. ``seq_refs`` holds every number
    written as a citation; whether that post exists is for the caller to check.
    """
    prose = "\n".join(_strip_urls(_strip_inline_code(line)) for line in prose_lines(text))
    normalized_roster = tuple(dict.fromkeys(name.strip().lower() for name in roster if name.strip()))
    roster_set = set(normalized_roster)

    members: dict[str, None] = {}
    unknown: dict[str, None] = {}
    overlong: dict[str, None] = {}
    groups: dict[str, tuple[str, ...]] = {}
    seq_refs: dict[int, None] = {}
    mention_all = False

    for match in _TOKEN_RE.finditer(prose):
        if match["seq"] is not None:
            seq_refs[int(match["seq"])] = None
        if match["handle"] is None:
            continue
        token = match["handle"].lower()
        if len(token) > MAX_HANDLE_CHARS:
            overlong[token] = None
        elif token == "all":
            mention_all = True
        elif token in roster_set:
            members[token] = None
        elif prefix_hits := [name for name in normalized_roster if name.startswith(f"{token}-")]:
            members.update(dict.fromkeys(prefix_hits))
            groups[token] = tuple(prefix_hits)
        else:
            unknown[token] = None

    return ParsedReferences(
        members=tuple(members),
        mention_all=mention_all,
        unknown_mentions=tuple(unknown),
        seq_refs=tuple(seq_refs),
        overlong_mentions=tuple(overlong),
        groups=tuple(groups.items()),
    )


def quote_names(
    text: str, names: Collection[str], *, roster: Iterable[str]
) -> tuple[str, tuple[tuple[int, int], ...]] | None:
    """`text` with each call of the unknown `names` in backticks, and where the quoted names stand in it.

    A handle or number that is glued to the name (`@name#12`) goes into the backticks with it.
    None when no quoting leaves the other calls and citations of the text as they were.
    """
    roster = tuple(roster)
    # A name can also stand in code or in an address. With a handle of its own at each place, the parser
    # says which of them are calls.
    written = (match for match in _WRITTEN_HANDLE_RE.finditer(text) if match[1].lower() in names)
    marks = {f"{place:0{MAX_HANDLE_CHARS}d}": match for place, match in enumerate(written)}
    marked, _ = _replace_spans(text, [(m.start(), m.end(), f"@{mark}") for mark, m in marks.items()])
    found = set(parse_references(marked, roster=roster).unknown_mentions)
    calls = [
        (match.start(), glued.end())
        for mark, match in marks.items()
        if mark in found and (glued := _GLUED_RE.match(text, match.end())) is not None
    ]

    wanted = replace(parse_references(text, roster=roster), unknown_mentions=())
    longest = max((len(run) for run in _BACKTICK_RUN_RE.findall(text)), default=0)
    for ticks in ("`", "`" * (longest + 1)):
        spans = []
        for start, end in calls:
            before = " " if text[:start].endswith("`") else ""
            after = " " if text[end:].startswith("`") else ""
            spans.append((start, end, f"{before}{ticks}{text[start:end]}{ticks}{after}"))
        quoted, places = _replace_spans(text, spans)
        if parse_references(quoted, roster=roster) == wanted:
            return quoted, places
    return None


def _replace_spans(
    text: str, spans: Iterable[tuple[int, int, str]]
) -> tuple[str, tuple[tuple[int, int], ...]]:
    """`text` with new words in the place of each span, and where the new words stand."""
    parts: list[str] = []
    places: list[tuple[int, int]] = []
    cursor = size = 0
    for start, end, words in spans:
        size += start - cursor
        places.append((size, size + len(words)))
        size += len(words)
        parts += (text[cursor:start], words)
        cursor = end
    return "".join([*parts, text[cursor:]]), tuple(places)
