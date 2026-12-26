"""Pure parsing of verifier verdicts and the per-producer, per-criterion Reject cap count."""

from __future__ import annotations

import re
from collections.abc import Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass
from typing import Literal

from .mentions import _JS_WHITESPACE, _LEADING_MENTION_RE, prose_lines
from .models import MemberRole, MessageRecord

VerdictKind = Literal["accepted", "rejected"]
# The start and the end of each Run, by Member.
RunTimes = Mapping[str, Sequence[tuple[int, int | None]]]
REJECT_CAP = 3
UNKEYED = "unkeyed"

_KEYS = r"[a-z0-9][a-z0-9._-]{0,31}(?:,[a-z0-9][a-z0-9._-]{0,31})*"
# A whole line: handle, keys, ` (...)`; other text after the handle is unkeyed if it has no backtick.
_ACCEPT_RE = re.compile(r"ACCEPT @(?P<producer>\S+)(?: \(.*\))?")
_REJECT_RE = re.compile(
    rf"REJECT @(?P<producer>\S+)(?: (?P<keys>{_KEYS}))?(?: \(.*\))?|REJECT @(?P<unkeyed>\S+) [^`]*"
)
# projection.opening_marker's `[done]` rule; importing it would cycle (projection imports board).
_OPENING_DONE_RE = re.compile(
    rf"[{_JS_WHITESPACE}]*(?P<wrap>\*\*|[*_`]|)\[done\](?P=wrap)(?![A-Za-z0-9*_`(\[])",
    re.IGNORECASE | re.ASCII,
)


@dataclass(frozen=True, slots=True)
class RejectRound:
    """Every verdict post that rejected one producer on one criterion key, oldest first, and beside each
    the delivery that it judged."""

    producer: str
    key: str
    seqs: tuple[int, ...]
    deliveries: tuple[int, ...]

    @property
    def count(self) -> int:
        """How many deliveries were rejected: two reviewers of one delivery count once."""
        return len(set(self.deliveries))

    @property
    def capped(self) -> bool:
        return self.count >= REJECT_CAP

    @property
    def cap_reached_now(self) -> bool:
        """Whether the newest verdict is the one that brought the count to the Reject cap."""
        return self.count == REJECT_CAP and self.deliveries[-1] not in self.deliveries[:-1]


@dataclass(frozen=True, slots=True)
class Delivery:
    """A `[done]` of a producer, with its number and time. A continued Run that completed without a post
    renews it: `renewed` is the newest post of the Board at the end of that Run, and the time of the end."""

    producer: str
    done_seq: int
    done_at: int
    renewed: tuple[int, int] | None = None

    @property
    def seq(self) -> int:
        """What is above it on the Board is about it."""
        return self.renewed[0] if self.renewed else self.done_seq

    @property
    def at(self) -> int:
        return self.renewed[1] if self.renewed else self.done_at


@dataclass(frozen=True, slots=True)
class DeliveryFacts:
    """What tells which delivery a verdict judged: the `[done]` posts of each author as `(seq, time)`, oldest
    first, and the start and the end of each Run of each verifier."""

    dones: Mapping[str, Sequence[tuple[int, int]]]
    runs: RunTimes

    def judged(self, producer: str, verdict: MessageRecord) -> int:
        """The newest `[done]` of the producer when the verifier's Run started. The time of the verdict says
        nothing: a repair can be under way before the second reviewer posts.

        0 is the work before a first `[done]`, one delivery for everybody who judged it. Without a Run start
        nothing says what was judged, so the verdict stands for a delivery of its own.
        """
        starts = [at for at, _ in self.runs.get(verdict.author, ()) if at <= verdict.created_at]
        if not starts:
            return -verdict.seq
        return max((seq for seq, at in self.dones.get(producer, ()) if at <= max(starts)), default=0)

    def counts(self, kind: VerdictKind, verdict: MessageRecord, delivery: Delivery) -> bool:
        """Whether a verdict of the Lead or of a verifier decides about this delivery.

        A verifier judges what was there when its Run started. The Lead has no Run and judges what is there
        when he posts, and so does a verifier without a Run on record. The store keeps whole seconds. So where
        the order is not known a REJECT counts and an ACCEPT does not, and an ACCEPT never covers what a
        continued Run did while the verifier was already at work.
        """
        if verdict.seq <= delivery.seq:
            return False
        if kind == "rejected":
            judged = self.judged(delivery.producer, verdict)
            return judged < 0 or judged >= delivery.done_seq
        began = self._check_began(verdict)
        return began is None or began > delivery.at

    def _check_began(self, verdict: MessageRecord) -> int | None:
        """When the Run that posted the verdict started, the oldest one that fits; None without a Run."""
        runs = [run for run in self.runs.get(verdict.author, ()) if run[0] <= verdict.created_at]
        fits = [start for start, end in runs if end is None or end >= verdict.created_at]
        return min(fits) if fits else max((start for start, _ in runs), default=None)

    def counted_for(self, kind: VerdictKind, producer: str, verdict: MessageRecord) -> int:
        """The newest `[done]` that a verdict decides about, or 0."""
        newest_first = reversed(self.dones.get(producer, ()))
        return next(
            (seq for seq, at in newest_first if self.counts(kind, verdict, Delivery(producer, seq, at))), 0
        )


NO_FACTS = DeliveryFacts({}, {})


def standing_rejects(rejects: Iterable[int], accepts_of_lead: Iterable[int]) -> list[int]:
    """The REJECTs of one delivery that no later ACCEPT of the Lead settled. In one post the REJECT stands."""
    settled = max(accepts_of_lead, default=0)
    return [seq for seq in rejects if seq >= settled]


def _lines(text: str) -> Iterable[str]:
    return (line.strip().removesuffix(".") for line in prose_lines(text))


def parse_accepts(text: str, *, roster: Iterable[str]) -> tuple[str, ...]:
    """Unique roster handles accepted on whole lines outside fenced blocks."""
    names = set(roster)
    return tuple(
        dict.fromkeys(
            match[1] for line in _lines(text) if (match := _ACCEPT_RE.fullmatch(line)) and match[1] in names
        )
    )


def parse_rejects(text: str, *, roster: Iterable[str]) -> tuple[tuple[str, str], ...]:
    """Unique `(producer, key)` pairs of the whole `REJECT @<member> <key>[,<key>]` lines outside
    fenced blocks, trimmed of spaces and one closing full stop; the producer is a roster handle."""
    names = set(roster)
    pairs: dict[tuple[str, str], None] = {}
    for line in _lines(text):
        verdict = _REJECT_RE.fullmatch(line)
        if verdict and (producer := verdict["producer"] or verdict["unkeyed"]) in names:
            for key in (verdict["keys"] or UNKEYED).split(","):
                pairs[(producer, key)] = None
    return tuple(pairs)


def without_verdict_lines(text: str) -> str | None:
    """`text` without its whole `ACCEPT @` and `REJECT @` lines, or None when it has none."""
    lines = list(prose_lines(text))
    kept = [line for line in lines if not _is_verdict_line(line.strip().removesuffix("."))]
    return "\n".join(kept) if len(kept) < len(lines) else None


def _is_verdict_line(line: str) -> bool:
    return _ACCEPT_RE.fullmatch(line) is not None or _REJECT_RE.fullmatch(line) is not None


def has_verdict_line(text: str, *, roster: Collection[str]) -> bool:
    """Whether `parse_accepts` or `parse_rejects` finds anything in `text`, which is read at most once, and
    not at all without the words that open such a line."""
    if "ACCEPT @" not in text and "REJECT @" not in text:
        return False
    for line in _lines(text):
        if (accept := _ACCEPT_RE.fullmatch(line)) and accept["producer"] in roster:
            return True
        if (reject := _REJECT_RE.fullmatch(line)) and (reject["producer"] or reject["unkeyed"]) in roster:
            return True
    return False


def is_verdict(message: MessageRecord, roles: Mapping[str, MemberRole]) -> bool:
    """A post counts as a verdict only when a `verifier` Member wrote it and it opens with `[done]`."""
    return roles.get(message.author) == "verifier" and opens_with_done(message.text)


def opens_with_done(text: str) -> bool:
    """Whether `text` opens with `[done]`, after the names that it calls first."""
    pos = 0
    while (mention := _LEADING_MENTION_RE.match(text, pos)) is not None:
        pos = mention.end()
    return _OPENING_DONE_RE.match(text, pos) is not None


def tally_rejects(
    messages: Iterable[MessageRecord], roles: Mapping[str, MemberRole], facts: DeliveryFacts = NO_FACTS
) -> tuple[RejectRound, ...]:
    """Collect the REJECT verdicts per producer and key across `messages`, in order of first REJECT. A
    producer counts from the first post that resolved it as a recipient (it was a Member by then)."""
    verdicts: dict[tuple[str, str], list[tuple[int, int]]] = {}
    resolved: set[str] = set()
    for message in sorted(messages, key=lambda m: m.seq):
        resolved.update(message.mentions)
        if is_verdict(message, roles):
            for pair in parse_rejects(message.text, roster=resolved):
                verdicts.setdefault(pair, []).append((message.seq, facts.judged(pair[0], message)))
    return tuple(
        RejectRound(producer, key, tuple(seq for seq, _ in found), tuple(judged for _, judged in found))
        for (producer, key), found in verdicts.items()
    )


def cap_notice(reached: RejectRound, manager: str | None = None) -> str:
    """The system post written when a producer and key reach the Reject cap. It also calls `manager`, who
    leads the producer and would start the next fix round."""
    cited = ", ".join(f"#{seq}" for seq in reached.seqs)
    called = f"@coordinator @{manager}" if manager else "@coordinator"
    lane = " Only the Lead can accept, so a manager asks it." if manager else ""
    return (
        f"{called} Reject cap: {reached.producer} has {reached.count} rejected deliveries on "
        f"`{reached.key}` ({cited}). No further fix round on this approach: accept with a recorded "
        "caveat (report it as failed, never as verified), or change strategy (another design, "
        f"another Member, a narrower scope).{lane}"
    )
