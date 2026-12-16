"""Pure parsing of verifier verdicts and the per-producer, per-criterion Reject cap count."""

from __future__ import annotations

import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass

from .mentions import _JS_WHITESPACE, _LEADING_MENTION_RE
from .models import MemberRole, MessageRecord

REJECT_CAP = 3
UNKEYED = "unkeyed"

_KEYS = r"[a-z0-9][a-z0-9._-]{0,31}(?:,[a-z0-9][a-z0-9._-]{0,31})*"
# A whole line: handle, keys, ` (...)`; other text after the handle is unkeyed if it has no backtick.
_REJECT_RE = re.compile(
    rf"REJECT @(?P<producer>\S+)(?: (?P<keys>{_KEYS}))?(?: \(.*\))?|REJECT @(?P<unkeyed>\S+) [^`]*"
)
# A backtick fence's info string holds no backtick (CommonMark), so ```x``` opens nothing.
_FENCE_OPEN_RE = re.compile(r" {0,3}(?P<fence>`{3,}(?!.*`)|~{3,})")
# projection.opening_marker's `[done]` rule; importing it would cycle (projection imports board).
_OPENING_DONE_RE = re.compile(
    rf"[{_JS_WHITESPACE}]*(?P<wrap>\*\*|[*_`]|)\[done\](?P=wrap)(?![A-Za-z0-9*_`(\[])",
    re.IGNORECASE | re.ASCII,
)


@dataclass(frozen=True, slots=True)
class RejectRound:
    """Every verdict post that rejected one producer on one criterion key, oldest first."""

    producer: str
    key: str
    seqs: tuple[int, ...]

    @property
    def count(self) -> int:
        return len(self.seqs)

    @property
    def capped(self) -> bool:
        return self.count >= REJECT_CAP


def parse_rejects(text: str, *, roster: Iterable[str]) -> tuple[tuple[str, str], ...]:
    """Unique `(producer, key)` pairs of the whole `REJECT @<member> <key>[,<key>]` lines outside
    fenced blocks, trimmed of spaces and one closing full stop; the producer is a roster handle."""
    names = set(roster)
    pairs: dict[tuple[str, str], None] = {}
    fence = ""
    for line in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        verdict = _REJECT_RE.fullmatch(line.strip().removesuffix("."))
        if fence:
            fence = "" if line.strip().startswith(fence) and not line.strip().strip(fence[0]) else fence
        elif opened := _FENCE_OPEN_RE.match(line):
            fence = opened["fence"]
        elif verdict and (producer := verdict["producer"] or verdict["unkeyed"]) in names:
            for key in (verdict["keys"] or UNKEYED).split(","):
                pairs[(producer, key)] = None
    return tuple(pairs)


def is_verdict(message: MessageRecord, roles: Mapping[str, MemberRole]) -> bool:
    """A post counts as a verdict only when a `verifier` Member wrote it and it opens with `[done]`."""
    if roles.get(message.author) != "verifier":
        return False
    pos = 0
    while (mention := _LEADING_MENTION_RE.match(message.text, pos)) is not None:
        pos = mention.end()
    return _OPENING_DONE_RE.match(message.text, pos) is not None


def tally_rejects(
    messages: Iterable[MessageRecord], roles: Mapping[str, MemberRole]
) -> tuple[RejectRound, ...]:
    """Count REJECT verdicts per producer and key across `messages`, in order of first REJECT. A
    producer counts from the first post that resolved it as a recipient (it was a Member by then)."""
    seqs: dict[tuple[str, str], list[int]] = {}
    resolved: set[str] = set()
    for message in sorted(messages, key=lambda m: m.seq):
        resolved.update(message.mentions)
        if is_verdict(message, roles):
            for pair in parse_rejects(message.text, roster=resolved):
                seqs.setdefault(pair, []).append(message.seq)
    return tuple(RejectRound(producer, key, tuple(s)) for (producer, key), s in seqs.items())


def cap_notice(reached: RejectRound) -> str:
    """The system post written when a producer and key reach the Reject cap."""
    cited = ", ".join(f"#{seq}" for seq in reached.seqs)
    return (
        f"@coordinator Reject cap: {reached.producer} has {reached.count} REJECT verdicts on "
        f"`{reached.key}` ({cited}). No further fix round on this approach: accept with a recorded "
        "caveat (report it as failed, never as verified), or change strategy (another design, "
        "another Member, a narrower scope)."
    )
