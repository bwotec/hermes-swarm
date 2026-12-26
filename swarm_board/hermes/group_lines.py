"""What the Lead's summary says of Groups. It asks nothing, so it goes first when there is no room."""

from __future__ import annotations

from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass

from ..core.member_groups import MemberGroup, lane_leads
from ..core.models import COORDINATOR_NAME
from ..core.projection import MemberOverview, SwarmSnapshot

_MAX_LINES = 6  # more never fit
_MAX_TITLE_CHARS = 60
# What a Member with each state counts as, in the words of Members in the pane; any other state waits.
_COUNTS = ("blocked", "running", "waiting", "done", "retired")
_COUNT_OF = {
    "must_act": "blocked",
    "working": "running",
    "accepted": "done",
    "done": "done",
    "retired": "retired",
}


@dataclass(frozen=True, slots=True)
class _News:
    blocked: bool
    seq: int
    line: str


def _short(title: str) -> str:
    return title if len(title) <= _MAX_TITLE_CHARS else f"{title[: _MAX_TITLE_CHARS - 1].rstrip()}\u2026"


def _news(group: MemberGroup, states: Mapping[str, str], seq: int, leader: str | None) -> _News:
    counted = [_COUNT_OF.get(states[name], "waiting") for name in group.members]
    counts = ", ".join(f"{n} {word}" for word in _COUNTS if (n := counted.count(word)))
    name = f"@{group.members[0]}"
    if leader is not None:
        name += f", led by @{leader}"
    called = name if group.title is None else f'"{_short(group.title)}" ({name})'
    return _News("blocked" in counted, seq, f"- Group {called}: {counts}; newest post #{seq}.")


def _leaders(snapshot: SwarmSnapshot) -> dict[str, str]:
    """The sub-coordinator of each producer in a Lane."""
    leads = lane_leads(snapshot.members)
    return {m.name: m.manager for m in snapshot.members if m.manager is not None and m.manager in leads}


def progress_text(
    snapshot: SwarmSnapshot, overview: Sequence[MemberOverview], told: int, room: int
) -> tuple[str, int]:
    """For a turn in which nothing else needs the Lead: the Groups of the working Lanes with a post above
    `told`, in at most `room` characters, and the number of the newest post that it shows.

    The oldest news come first, so a Group that is only counted has a newer post, and the next turn has its
    line. Without news the text is empty.
    """
    working = {m.name for m in snapshot.members if m.run_state == "running"}
    producers = {name for name, leader in _leaders(snapshot).items() if leader in working}
    if not producers or snapshot.swarm.head_seq <= told:
        return "", told
    news = sorted(_all_news(snapshot, overview, above=told, only=producers), key=lambda item: item.seq)
    head = f"[swarm-board] Swarm {snapshot.swarm.id}, work in progress:"
    for count in range(min(len(news), _MAX_LINES), 0, -1):
        if len(text := f"{head}\n{_text(news, count)}") <= room:
            return text, news[count - 1].seq
    return "", told


def group_texts(snapshot: SwarmSnapshot, overview: Sequence[MemberOverview]) -> list[str]:
    """What the summary can say of the Groups with a post above the Lead's Cursor, longest first. The last is
    empty. A Swarm whose Groups all have one Member gets no line: its Members are its work."""
    if all(len(group.members) == 1 for group in snapshot.groups):
        return [""]
    return [*_texts(_all_news(snapshot, overview)), ""]


def _all_news(
    snapshot: SwarmSnapshot, overview: Sequence[MemberOverview], *, above: int = 0, only: Collection[str] = ()
) -> list[_News]:
    """The Groups with a post above the Lead's Cursor and `above`; with `only`, those of these producers."""
    read = next((c.last_read_seq for c in snapshot.cursors if c.member == COORDINATOR_NAME), 0)
    states = {row.name: row.state for row in overview}
    leaders = _leaders(snapshot)
    news: list[_News] = []
    for group in snapshot.groups:
        if only and group.members[0] not in only:
            continue
        posts = [post for name in group.members if (post := snapshot.facts[name].latest_post) is not None]
        newest = max((post.seq for post in posts if post.kind == "post"), default=0)
        if newest > max(read, above):
            news.append(_news(group, states, newest, leaders.get(group.members[0])))
    return sorted(news, key=lambda item: (not item.blocked, -item.seq))


def _texts(news: Sequence[_News]) -> list[str]:
    return [_text(news, count) for count in range(min(len(news), _MAX_LINES), 0, -1)]


def _text(news: Sequence[_News], count: int) -> str:
    """The lines of the first `count`, and how many more there are."""
    hidden = len(news) - count
    more = [f"- {hidden} more Group{'s' if hidden > 1 else ''} with a new post."] if hidden else []
    return "\n".join([*(item.line for item in news[:count]), *more])


__all__ = ["group_texts", "progress_text"]
