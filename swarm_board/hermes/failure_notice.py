"""What the Lead reads about failed Members: the cause, the repair and the exact call to continue."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Literal

from ..core.failures import FailureKind, RunFailure
from ..core.models import EndStatus
from ..core.projection import FailedMember

_MAX_SHOWN = 5  # names in one line, and calls in one summary
_STATUS_CALL = 'swarm_admin(action="status")'
_HOST_CONTINUES = "Hermes continues it by itself"
_ASK = 'call delegate_task(action="list"): if it shows the Member as waiting_to_resume, wait and send nothing'
_CHECK_ALL = (
    f"- Before any continue, first {_ASK}; "
    f"otherwise check the partial work and use the call in {_STATUS_CALL}."
)
_THEN = ", then check the partial work and continue the same Member"
_THEN_CONTINUE = f"- Then check the partial work and continue with the call in {_STATUS_CALL}."
_OTHER_ROUTE_LINE = (
    "- Only if one must use another route: secure its work, retire it, enlist a new name and cite the same "
    "posts in its brief; the conversation is not copied."
)
_OTHER_ROUTE_STEPS = (
    "Only if it must use another route: secure its work, stop a pending retry, retire it with "
    'swarm_admin(action="kill"), then enlist a new name and cite these posts in its brief. '
    "The conversation is not copied."
)


@dataclass(frozen=True, slots=True)
class _Advice:
    cause: str
    repair: str
    message: str = ""  # one more sentence for the Member
    # Its name in the line that asks first, when the host may resume this kind without an event that says so.
    unsure: str = ""


_ADVICE: dict[FailureKind, _Advice] = {
    "auth": _Advice("the login was refused", "Repair the login first"),
    "billing": _Advice(
        "the provider asks for payment or credit", "Settle the account first", unsure="a payment problem"
    ),
    "limit": _Advice("a usage limit was reached", "Wait until the limit ends"),
    "overload": _Advice("the provider was overloaded", "Wait a few minutes"),
    "timeout": _Advice("a time limit was reached", "Plan smaller steps", " Work in smaller steps."),
    "provider": _Advice(
        "the provider could not serve the request",
        "Read the error in its delegate_task result and repair the cause",
    ),
    "refusal": _Advice(
        "the request was refused",
        "Never send it by another route, model or Member; tell the operator",
        " Leave out the refused request.",
    ),
    "unknown": _Advice("no known cause", "Read its delegate_task result", unsure="no known cause"),
}


def host_may_resume(end_status: EndStatus, failure: RunFailure) -> Literal["owed", "ask", "no"]:
    """Whether Hermes may continue this ended Run by itself; `ask` when no event said so.

    A stop by a person and a stop by the shutdown of the gateway both end as `interrupted`.
    """
    if end_status in ("interrupted", "unknown"):
        return "ask"
    if end_status not in ("failed", "stale"):
        return "no"
    if failure.host_retry:
        return "owed"
    return "ask" if _ADVICE[failure.kind].unsure else "no"


@dataclass(frozen=True, slots=True)
class _Group:
    """The Members that failed for one cause."""

    kind: FailureKind
    host_retry: bool
    items: tuple[FailedMember, ...]

    @property
    def unsure(self) -> str:
        return "" if self.host_retry else _ADVICE[self.kind].unsure

    def head(self, names: int) -> str:
        return f"- {_who([_name(item) for item in self.items], names)} failed: "

    def text(self) -> str:
        advice = _ADVICE[self.kind]
        if self.host_retry:
            return (
                f"{advice.cause}. {_HOST_CONTINUES}: wait, and do not send a second one. "
                'Only if delegate_task(action="list") does not show it as waiting_to_resume, '
                f"use the call in {_STATUS_CALL}"
            )
        return f"{advice.cause}. {advice.repair}{_THEN}"

    def status_text(self) -> str:
        text = self.text()
        if self.unsure:
            cause, repair = _ADVICE[self.kind].cause, _ADVICE[self.kind].repair
            text = f"{cause}. First {_ASK}. Otherwise {repair[0].lower()}{repair[1:]}{_THEN}"
        return f"{text[0].upper()}{text[1:]}."

    def line(self, names: int, calls: int) -> str:
        """The whole advice with the first `calls` continue calls."""
        head = f"{self.head(names)}{self.text()}"
        if self.host_retry:
            return f"{head}."
        if not calls:
            return f"{head} with the call in {_STATUS_CALL}."
        shown = "; ".join(_continue_call(item) for item in self.items[:calls])
        rest = f"; the other calls are in {_STATUS_CALL}" if calls < len(self.items) else ""
        return f"{head}: {shown}{rest}."

    def short_line(self) -> str:
        advice = _ADVICE[self.kind]
        return f"{self.head(1)}{advice.cause}. {_HOST_CONTINUES if self.host_retry else advice.repair}."


def _who(names: Sequence[str], limit: int) -> str:
    hidden = len(names) - limit
    return f"{', '.join(names[:limit])}{f' (+{hidden} more)' if hidden > 0 else ''}"


def _groups(failed: Sequence[FailedMember]) -> list[_Group]:
    found: dict[tuple[FailureKind, bool], list[FailedMember]] = {}
    for item in failed:
        found.setdefault((item.failure.kind, item.failure.host_retry), []).append(item)
    return [_Group(kind, host_retry, tuple(items)) for (kind, host_retry), items in found.items()]


def _name(item: FailedMember) -> str:
    """The Member, with the end of its own limit when the host gave one."""
    if item.failure.resets_at is None:
        return f"@{item.name}"
    moment = datetime.fromtimestamp(item.failure.resets_at).astimezone()
    return f"@{item.name} (until {moment.isoformat(sep=' ', timespec='minutes')})"


def _continue_call(item: FailedMember) -> str:
    read = f"swarm_read(seqs={list(item.assignment_seqs)})" if item.assignment_seqs else "swarm_read()"
    message = f"{read}; check your partial work, then finish.{_ADVICE[item.failure.kind].message}"
    return f'delegate_task(action="continue", subagent_id="{item.subagent_id}", message="{message}")'


def _long_text(groups: Sequence[_Group], ask: Sequence[str], *, names: int, calls: int, route: bool) -> str:
    lines = [*ask]
    for group in groups:
        shown = 0 if group.host_retry else min(calls, len(group.items))
        calls -= shown
        lines.append(group.line(names, shown))
    return "\n".join([*lines, _OTHER_ROUTE_LINE] if route else lines)


def _word_texts(failed: Sequence[FailedMember]) -> list[str]:
    """One line with the word of each cause, with and without a name for each."""
    names: dict[FailureKind, list[str]] = {}
    for item in failed:
        names.setdefault(item.failure.kind, []).append(f"@{item.name}")
    named = "; ".join(f"{_who(found, 1)} {kind}" for kind, found in names.items())
    rule = " Never send a refused request by another route." if "refusal" in names else ""
    return [
        f"- Failed: {named}. First read failed_members in {_STATUS_CALL}.{rule}",
        f"- {len(failed)} failed: {', '.join(names)}. First read failed_members in status.{rule}",
    ]


def failure_texts(failed: Sequence[FailedMember]) -> tuple[list[str], list[str]]:
    """What the summary can say, longest first: with exact calls or the other route, and without them.

    When room is short, the calls go first, then the other route, the names after the first, the long advice.
    Every wording has every cause, and the rule about a refusal when there is one.
    """
    if not failed:
        return [], [""]
    groups = _groups(failed)
    unsure = [group.unsure for group in groups if group.unsure]
    ask = [f"- With {' or '.join(unsure)}, first {_ASK}; otherwise continue with the call."] if unsure else []
    route = any(group.kind != "refusal" for group in groups)
    rich = [
        _long_text(groups, ask, names=_MAX_SHOWN, calls=calls, route=route)
        for calls in range(_MAX_SHOWN, -1, -1)
    ]
    # The short forms write the check once for every Member that Hermes continues or may continue.
    check = [_CHECK_ALL] if unsure or any(group.host_retry for group in groups) else []
    short = [group.short_line() for group in groups]
    in_words, count_only = _word_texts(failed)
    plain = [
        _long_text(groups, ask, names=_MAX_SHOWN, calls=0, route=False),
        _long_text(groups, ask, names=1, calls=0, route=False),
        "\n".join([*check, *short] if check else [*short, _THEN_CONTINUE]),
        "\n".join([*check, in_words]),
        in_words,
        count_only,
    ]
    return rich, plain


def failure_views(failed: Sequence[FailedMember]) -> list[dict[str, Any]]:
    """The same for `swarm_admin(action="status")`, where every call fits."""
    views: list[dict[str, Any]] = []
    for group in _groups(failed):
        view: dict[str, Any] = {
            "members": [item.name for item in group.items],
            "kind": group.kind,
            "host_retries": None if group.unsure else group.host_retry,
            "next": group.status_text(),
            "continue": {item.name: _continue_call(item) for item in group.items},
        }
        ends = {i.name: i.failure.resets_at for i in group.items if i.failure.resets_at is not None}
        if ends:
            view["resets_at"] = ends
        if group.kind != "refusal":
            view["another_route"] = {
                "steps": _OTHER_ROUTE_STEPS,
                "posts": {item.name: list(item.handover_seqs) for item in group.items},
            }
        views.append(view)
    return views
