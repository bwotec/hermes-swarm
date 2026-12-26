"""Which issues, pull requests and commits each Member worked on, from its brief and its own posts.

Only stored text is read, and nothing of it is run. A wrong link is worse than no link, so a text that
can be read in two ways gives nothing. Every pattern is bounded or starts at the edge of a word, which
keeps a post of any shape at linear time.
"""

from __future__ import annotations

import re
import sqlite3
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import dataclass, replace
from typing import Literal

from .models import COORDINATOR_NAME, MemberRole
from .projection import DONE_MARKER, match_opening_marker
from .verdicts import has_verdict_line

WorkKind = Literal["issue", "pull_request", "commit"]

BRIEF_CHARS = 200
POST_CHARS = 80
COMMIT_CHARS = 600
_LONGEST_START = 220  # characters: no word, address or sha that starts a reference is longer
_LONGEST_WORD = 16  # characters: "pull requests" and the spaces after it
_SAME_COMMIT = 7  # characters: the shortest name of a commit that is read

_GAP = r"[ \t\u00a0]{0,3}"
_REPO = r"[a-z0-9][a-z0-9-]{0,38}/[\w.-]{1,100}"
_NUMBER = r"[1-9][0-9]{0,5}"  # seven digits can be the short name of a commit
_SITE = r"https?://(?:www\.)?github\.com/"
_ADDRESS = rf"{_SITE}(?P<at>{_REPO})/(?P<path>issues|pull)/(?P<at_number>{_NUMBER})(?![\w-])"
_NAMED = rf"(?P<name>{_REPO})#(?P<name_number>{_NUMBER})(?![\w-])"
_FLAGS = re.IGNORECASE | re.ASCII

_WORD = r"(?P<word>issue|pr|pull request)(?P<plural>s?)[ \t\u00a0]{1,3}"
_START_RE = re.compile(rf"(?<![\w/.@-])(?:{_WORD}|{_ADDRESS}|{_NAMED})", _FLAGS)
# Most texts hold no address and no `owner/name#12`. Looking only for the words is four times as fast.
_WORD_START_RE = re.compile(rf"(?<![\w/.@-]){_WORD}", _FLAGS)
_FULL_NAME_RE = re.compile(r"/[\w.-]{1,100}[#/]", re.ASCII)
_ITEM_RE = re.compile(
    rf"(?:{_ADDRESS}|{_NAMED}|(?P<hash>#?)(?P<number>{_NUMBER})(?!\w|\.\d))(?:{_GAP}\([^()\n]*\))?", _FLAGS
)
_TIGHT_RANGE_RE = re.compile(r"(?:[-\u2013\u2026]|\.{2,3})#?[0-9]")
_LOOSE_RANGE_RE = re.compile(
    rf"{_GAP}(?:(?P<dash>[-\u2013\u2014\u2026]){_GAP}|(?:to|through|thru|until|till|at\u00e9|ao?){_GAP}(?:{_WORD})?)"
    rf"#?(?P<to>{_NUMBER})(?!\w|[./][0-9]|{_GAP}%)",
    _FLAGS,
)
_AND = rf"(?:and|e)[ \t\u00a0]{{1,3}}|&{_GAP}"
_NEXT_RE = re.compile(rf"{_GAP}(?:,{_GAP}(?P<last>{_AND})?|(?P<and>{_AND}))(?:{_WORD})?", _FLAGS)
# After a comma, a number that goes on into a word is a count: "issues 12, 13, 40 tests pass".
_LISTED_RE = re.compile(rf"{_GAP}(?:\Z|[\n,;:.!?()\[\]\"'*`&\u2014]|(?:and|e)\b)", _FLAGS)
# After "and", "issues 12 and 13 are ready" goes on into a word too, so there only these make it a count.
_COUNT_RE = re.compile(
    rf"{_GAP}(?:%|/[0-9]|(?:out )?of [0-9]|(?:new |more )?"
    r"(?:tests|checks|cases|assertions|mutants|files|lines|commits|posts|members|findings)\b)",
    _FLAGS,
)

# What may stand between the mark of a post and its first words.
_PUNCTUATION = r"[\s(),.;:&\u2013\u2014-]*"
_PUNCTUATION_RE = re.compile(_PUNCTUATION)
_PREAMBLE_RE = re.compile(
    rf"{_PUNCTUATION}(?:(?:and|e)\s+)?"
    r"(?:@[A-Za-z0-9][A-Za-z0-9_-]{0,23}(?![\w/-])|#[1-9][0-9]{0,8}(?![\w-])|(?:ACCEPT|REJECT)(?= @))",
    re.ASCII,
)

_COMMIT_RE = re.compile(
    rf"(?<![\w/.@#-])(?:{_SITE}(?P<at>{_REPO})/commit/(?P<at_sha>[0-9a-f]{{7,40}})(?![\w-])"
    r"|(?P<sha>[0-9a-f]{7,40})(?![\w-]|\.\.|[./]\w))",
    re.ASCII,
)
_CLAUSE_END_RE = re.compile(r"[,;\n]|\.\s")
_WORD_RE = re.compile(r"[\w/-]+")
_WORDS_BEFORE = 3
_OWN_COMMIT = frozenset({"commit", "commits", "head"})
_OTHER_COMMIT = frozenset(
    {"base", "based", "baseline", "merge-base", "parent", "tree", "trees", "build", "installed"}
    | {"from", "partir", "onto", "over", "against"}
    | {"main", "master", "origin/main", "origin/master", "upstream/main", "upstream/master"}
    | {"before", "after", "since", "old", "previous", "earlier"}
    | {"sha256", "sha-256", "md5", "hash", "digest", "checksum"}
)

_REMOTE_RE = re.compile(
    r"(?:(?:https?|git)://(?:[^/\s@]*@)?(?:www\.)?github\.com(?::[0-9]+)?/"
    r"|ssh://(?:[^/\s@]*@)?(?:ssh\.)?github\.com(?::[0-9]+)?/"
    rf"|(?:[^/\s@:]*@)?github\.com:/?)(?P<repo>{_REPO})/?",
    _FLAGS,
)
_KINDS: dict[str, WorkKind] = {
    "issue": "issue",
    "issues": "issue",
    "pr": "pull_request",
    "pull request": "pull_request",
    "pull": "pull_request",
}
_PATHS = {"issue": "issues", "pull_request": "pull", "commit": "commit"}


@dataclass(frozen=True, slots=True)
class WorkRef:
    """One issue, pull request or commit. `repo` is None for a bare number or sha."""

    kind: WorkKind
    value: int | str
    repo: str | None = None


@dataclass(frozen=True, slots=True)
class MemberTexts:
    """What one Member was asked and what it posted, oldest first."""

    name: str
    role: MemberRole
    brief: str | None
    posts: tuple[str, ...]
    joined_at: int = 0


@dataclass(frozen=True, slots=True)
class SwarmTexts:
    """The texts of every Member but the Lead, and the Hermes sessions that say where a bare number is."""

    members: tuple[MemberTexts, ...]
    # Of the first and of the newest Run outside the Lead; None for a Run without a recorded session.
    sessions: tuple[str | None, ...]


def _repository(name: str) -> str | None:
    """`owner/name` without the `.git` of a clone address; None when it names no repository."""
    repo = name.removesuffix(".git")
    return None if repo.rpartition("/")[2] in ("", ".", "..") else repo


def repository_of(address: str) -> str | None:
    """The GitHub repository of a remote address, without the user or token it may hold."""
    match = _REMOTE_RE.fullmatch(address)
    return _repository(match["repo"]) if match is not None else None


def web_address(kind: WorkKind, value: int | str, repo: str) -> str:
    return f"https://github.com/{repo}/{_PATHS[kind]}/{value}"


# -- issues and pull requests -----------------------------------------------------------------


def _item_ref(match: re.Match[str], kind: WorkKind) -> WorkRef | None:
    if match["at"] is not None:
        repo = _repository(match["at"])
        return (
            WorkRef(_KINDS[match["path"].lower()], int(match["at_number"]), repo)
            if repo is not None
            else None
        )
    if match["name"] is not None:
        repo = _repository(match["name"])
        return WorkRef(kind, int(match["name_number"]), repo) if repo is not None else None
    return WorkRef(kind, int(match["number"]))


def _is_range(text: str, pos: int, ref: WorkRef, *, plural: bool) -> bool:
    if _TIGHT_RANGE_RE.match(text, pos):
        return True
    loose = _LOOSE_RANGE_RE.match(text, pos)
    if loose is None or int(loose["to"]) <= int(ref.value):
        return False
    if (again := loose["word"]) and _KINDS[again.lower()] != ref.kind:
        return False  # an issue linked "to" a pull request
    # After one issue, a dash can also open a remark: "issue 12 - 40 tests pass".
    return plural or loose["dash"] is None or _LISTED_RE.match(text, loose.end()) is not None


def _style(match: re.Match[str]) -> str:
    """How an item is written. A list keeps one style: in "issues 12, 13, #904" the last one cites a post."""
    return "named" if match["number"] is None else match["hash"]


def _group(text: str, pos: int, kind: WorkKind, *, plural: bool) -> tuple[list[WorkRef], list[int]] | None:
    """The references of the group whose first item starts at `pos`, and where its items and repeated words
    start. None when no item is there; no references for a range, which surveys and is not work."""
    refs: list[WorkRef] = []
    starts: list[int] = []
    style: str | None = None  # of the items so far; any after a new word
    closed = False  # an "and" came before this item, so the list ends with it
    while (item := _ITEM_RE.match(text, pos)) is not None:
        ref = _item_ref(item, kind)
        if ref is None or style not in (None, _style(item)):
            break
        if _is_range(text, item.end(), ref, plural=plural):
            return [], [*starts, item.start()]
        bare = item["number"] is not None  # `owner/name#12` is never a count
        if refs and bare and not closed and _LISTED_RE.match(text, item.end()) is None:
            break
        if style == "" and _COUNT_RE.match(text, item.end()) is not None:
            break
        refs.append(ref)
        starts.append(item.start())
        step = _NEXT_RE.match(text, item.end())
        if step is None:
            break
        after_and = (step["last"] or step["and"]) is not None
        if again := step["word"]:  # "issue 12 and issue 13"
            goes_on = after_and and _KINDS[again.lower()] == kind
        else:
            goes_on = plural and (not closed or (after_and and not bare))
        if not goes_on:
            break
        if again:
            starts.append(step.start("word"))
        style = None if again else _style(item)
        closed = after_and
        pos = step.end()
    return (refs, starts) if starts else None


def _first_groups(text: str, start: int, limit: int, *, pulls: bool) -> dict[WorkKind, list[WorkRef]]:
    """The first issue group and, with `pulls`, the first pull request group that start in
    `text[start:start + limit]`. A start is looked for only there, but its group is read on the full text,
    so no number is cut."""
    groups: dict[WorkKind, list[WorkRef]] = {}
    taken: set[int] = set()
    end = start + limit + _LONGEST_START
    pattern = _START_RE
    if _FULL_NAME_RE.search(text, start, end) is None:
        pattern, end = _WORD_START_RE, start + limit + _LONGEST_WORD
    for match in pattern.finditer(text, start, end):
        if match.start() >= start + limit:
            break
        word = match["word"]
        kind = _KINDS[(word or match["path"] or "issue").lower()]
        # A pull request that does not count is passed over together with its item: `owner/name#12` by itself
        # would be an issue.
        pull_word = word is not None and kind == "pull_request"
        passed_over = kind in groups or (pull_word and not pulls)
        if match.start() in taken or (passed_over and not pull_word):
            continue
        found = _group(text, match.end() if word else match.start(), kind, plural=bool(match["plural"]))
        if found is None:
            continue
        refs, starts = found
        taken.update(starts)
        if not passed_over:
            groups.setdefault(refs[0].kind if refs else kind, refs)
    return groups


# -- commits ----------------------------------------------------------------------------------


def _commit(text: str, *, named_only: bool) -> WorkRef | None:
    """The first commit of a post that its words do not call a base. With `named_only`, the word before it
    must be `commit` or `head`."""
    seen = 0
    for match in _COMMIT_RE.finditer(text, 0, COMMIT_CHARS + _LONGEST_START):
        start = match.start()
        if start >= COMMIT_CHARS:
            break
        clause = _CLAUSE_END_RE.split(text[max(seen, start - 80) : start])[-1]
        seen = match.end()
        words = [word.lower() for word in _WORD_RE.findall(clause)[-_WORDS_BEFORE:]]
        last = words[-1] if words else ""
        if last == "on" or not _OTHER_COMMIT.isdisjoint(words):
            continue
        named = last in _OWN_COMMIT
        if named_only and not named:
            continue
        if match["at"] is not None:
            if (repo := _repository(match["at"])) is not None:
                return WorkRef("commit", match["at_sha"], repo)
            continue
        sha = match["sha"]
        if not sha.isalpha() and (named or not sha.isdigit()):
            return WorkRef("commit", sha)
    return None


# -- a Member ---------------------------------------------------------------------------------


def _distinct(refs: Iterable[WorkRef]) -> tuple[WorkRef, ...]:
    """Each reference once, where it was first named. A commit keeps the longest of its names."""
    found: dict[tuple[str, str | None, int | str], WorkRef] = {}
    for ref in refs:
        value = ref.value[:_SAME_COMMIT] if isinstance(ref.value, str) else ref.value
        key = (ref.kind, ref.repo.lower() if ref.repo is not None else None, value)
        kept = found.setdefault(key, ref)
        if isinstance(ref.value, str) and len(ref.value) > len(str(kept.value)):
            found[key] = replace(kept, value=ref.value)
    return tuple(found.values())


def _work_posts(posts: Iterable[str], roster: Sequence[str]) -> Iterator[tuple[str, int, bool]]:
    """The posts that report work: the text, where its own words start, and whether it is a `[done]`."""
    for text in posts:
        marker = match_opening_marker(text)
        if marker is None and not has_verdict_line(text, roster=roster):
            continue
        start = marker.end() if marker is not None else 0
        while (skipped := _PREAMBLE_RE.match(text, start)) is not None:
            start = skipped.end()
        if (skipped := _PUNCTUATION_RE.match(text, start)) is not None:
            start = skipped.end()
        yield text, start, marker is not None and marker["marker"].lower() == DONE_MARKER


def brief_refs(member: MemberTexts) -> tuple[WorkRef, ...]:
    """The issues and pull requests that the brief of a Member gives it."""
    groups = _first_groups(member.brief or "", 0, BRIEF_CHARS, pulls=True)
    return tuple(ref for refs in groups.values() for ref in refs)


def member_refs(member: MemberTexts, *, roster: Sequence[str]) -> tuple[WorkRef, ...]:
    """What one Member worked on: issues and pull requests in the order they were named, then commits.
    The Lead touches every issue of a Swarm, so it has none."""
    if member.role == "coordinator":
        return ()
    numbers = [*brief_refs(member)]
    reports = list(_work_posts(member.posts, roster))
    for text, start, done in reports:
        for refs in _first_groups(text, start, POST_CHARS, pulls=done).values():
            numbers += [ref for ref in refs if ref.kind == "issue" or done]
    commits: list[WorkRef] = []
    if member.role != "scout":
        found = (_commit(text, named_only=not numbers) for text, _, _ in reports)
        commits = [ref for ref in found if ref is not None]
    return _distinct([*numbers, *commits])


def located(refs: Iterable[WorkRef], repository: str | None) -> tuple[WorkRef, ...]:
    """The references with their repository: a bare one is in `repository`, and is left out without one."""
    placed = (ref if ref.repo is not None else WorkRef(ref.kind, ref.value, repository) for ref in refs)
    return _distinct(ref for ref in placed if ref.repo is not None)


def load_texts(conn: sqlite3.Connection, swarm_id: str) -> SwarmTexts:
    """Read what `member_refs` needs of one Swarm, in the caller's read transaction."""
    members = conn.execute(
        "SELECT m.name, m.role, m.created_at, b.text AS brief FROM members m "
        "LEFT JOIN messages b ON b.swarm_id = m.swarm_id AND b.seq = m.brief_seq "
        "WHERE m.swarm_id = ? AND m.name != ? ORDER BY m.name",
        (swarm_id, COORDINATOR_NAME),
    ).fetchall()
    posts: dict[str, list[str]] = {member["name"]: [] for member in members}
    for row in conn.execute(
        "SELECT author, text FROM messages WHERE swarm_id = ? AND kind = 'post' ORDER BY seq", (swarm_id,)
    ):
        if (own := posts.get(row["author"])) is not None:
            own.append(row["text"])
    runs = "SELECT child_session_id FROM member_runs WHERE swarm_id = ? AND member != ? ORDER BY id"
    sessions = dict.fromkeys(
        row["child_session_id"]
        for order in ("ASC", "DESC")
        for row in conn.execute(f"{runs} {order} LIMIT 1", (swarm_id, COORDINATOR_NAME))
    )
    return SwarmTexts(
        tuple(
            MemberTexts(m["name"], m["role"], m["brief"], tuple(posts[m["name"]]), m["created_at"])
            for m in members
        ),
        tuple(sessions),
    )
