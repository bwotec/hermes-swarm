"""When a worker may ask the operator's advisor model, how often, and what is recorded of it (ADR 0015).

The history of a Member may go only where it goes already. The configuration says where the advisor should
be; where Hermes really goes is a `Place`, and `hermes/advice.py` compares it before each request.
"""

from __future__ import annotations

import re
import sqlite3
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any
from urllib.parse import urlsplit

from .board import (
    RUN_REQUEST_MODEL_ACTION,
    _audit_detail_fits,
    _AuditEntry,
    _insert_audit,
    _normalize_model_id,
)
from .member_models import RouteTarget, route_target
from .models import AuditEventRecord
from .redact import serialize_audit_detail

if TYPE_CHECKING:
    from .call_notice import OpenRun  # it imports the projection, which imports this module

ADVISOR_ROUTE = "advisor"
ADVICE_ACTION = "advice"
RUN_LIMIT = 3
SWARM_LIMIT = 50
_DAY = 86_400
# The result of a row until its call has ended. After a restart it stays, so it does not say "running".
END_UNKNOWN = "end_unknown"
RESULTS = ("answered", "empty", "slow", "failed", "not_sent", "other_model")
_NO_PROVIDER = frozenset({"", "auto", "moa"})  # not one provider, or not known which
# Without a login for one of these, Hermes goes down the general list of other providers.
_FOLLOWS_THE_GENERAL_LIST = frozenset({"openrouter", "custom"})


@dataclass(frozen=True, slots=True)
class RunProvider:
    """Where the requests of a Run went."""

    provider: str
    base_url: str | None = None  # None: not known yet
    changed: bool = False  # not every request of the Run went to the same place

    def then(self, provider: str, base_url: str) -> RunProvider:
        """The same Run after one more request. A change stays, also when the Run comes back."""
        same = _name(self.provider) == _name(provider) and _address(self.base_url) == _address(base_url)
        return RunProvider(provider, base_url, changed=self.changed or not same)


@dataclass(frozen=True, slots=True)
class Place:
    """Where one request of Hermes goes, as it says right before it sends."""

    provider: str
    address: str
    model: str

    @classmethod
    def of(cls, provider: Any, base_url: Any, model: Any) -> Place:
        return cls(_name(provider), _address(base_url), model if isinstance(model, str) else "")

    def is_of(self, run: RunProvider, route: RouteTarget) -> bool:
        """Whether this is where the requests of the Run went, with the model of the route."""
        there = (_name(run.provider), _address(run.base_url))
        return (
            all(there) and (self.provider, self.address) == there and is_same_model(route.model, self.model)
        )


def _name(value: Any) -> str:
    return value.strip().lower() if isinstance(value, str) else ""


def _address(value: Any) -> str:
    """Two addresses are the same only letter by letter. The name of a host has no case, its path has one."""
    text = value.strip().rstrip("/") if isinstance(value, str) else ""
    try:
        parts = urlsplit(text)
    except ValueError:
        return text
    host = parts.netloc if "@" in parts.netloc else parts.netloc.lower()
    return parts._replace(netloc=host).geturl()


# What a provider may add to the name of a model: its own name before it, a size of the context, a date.
_VENDOR = re.compile(r"\A.*/")
_CONTEXT = re.compile(r"\[\w+\]\Z")
_DATE = re.compile(r"[-@](?:latest|0|\d{4}|\d{8}|\d{4}-\d\d-\d\d)\Z")


def is_same_model(asked: Any, answered: Any) -> bool:
    """Whether both names can mean one model. When in doubt they do not."""

    def stem(name: Any) -> str:
        return _DATE.sub("", _CONTEXT.sub("", _VENDOR.sub("", _name(name)))).replace(".", "-")

    return bool(stem(asked)) and stem(asked) == stem(answered)


def _general_list(config: Mapping[str, Any]) -> set[str] | None:
    """The providers that Hermes may go to on its own; None when the list cannot be read."""
    names: set[str] = set()
    for key in ("fallback_providers", "fallback_model"):
        value = config.get(key) or []
        for entry in value if isinstance(value, list) else [value]:
            if not isinstance(entry, Mapping) or not (name := _name(entry.get("provider"))):
                return None
            names.add(name)
    return names


def advisor_route(config: Mapping[str, Any]) -> RouteTarget | None:
    """The operator's route named `advisor`. Without it there is no advice, and nothing mentions it."""
    delegation = config.get("delegation")
    return route_target(delegation, ADVISOR_ROUTE) if isinstance(delegation, Mapping) else None


def advisor_for(config: Mapping[str, Any], run: RunProvider) -> RouteTarget | None:
    """The advisor's route when a history of this Run may go there, else None. Unknown counts as different."""
    route, main = advisor_route(config), config.get("model")
    if route is None or not isinstance(main, Mapping) or run.changed:
        return None
    provider = _name(run.provider)
    if provider in _NO_PROVIDER or {_name(route.provider), _name(main.get("provider"))} != {provider}:
        return None
    if run.base_url is not None and not _address(run.base_url):
        return None
    given = {address for one in (route.base_url, main.get("base_url")) if (address := _address(one))}
    if len(given) > 1 or (given and run.base_url is not None and given != {_address(run.base_url)}):
        return None
    if provider in _FOLLOWS_THE_GENERAL_LIST:
        others = _general_list(config)
        if others is None or others - {provider}:
            return None
    return route


def is_offered(config: Mapping[str, Any], route_name: str | None) -> bool:
    """Whether the brief of a worker on this route can offer advice. The call itself looks again."""
    delegation = config.get("delegation")
    mine = route_target(delegation, route_name) if isinstance(delegation, Mapping) and route_name else None
    return mine is not None and advisor_for(config, RunProvider(mine.provider, mine.base_url)) is not None


def stored_provider(conn: sqlite3.Connection, run: OpenRun) -> str | None:
    """The provider that is recorded for the first request of this Run."""
    row = conn.execute(
        "SELECT json_extract(detail_redacted_json, '$.provider') FROM audit_events WHERE swarm_id = ? "
        "AND action = ? AND json_extract(detail_redacted_json, '$.run_id') = ? ORDER BY id DESC LIMIT 1",
        (run.swarm_id, RUN_REQUEST_MODEL_ACTION, run.id),
    ).fetchone()
    return row[0] if row is not None and isinstance(row[0], str) else None


@dataclass(frozen=True, slots=True)
class Claim:
    """One counted call. `row` is None when a limit is reached, and `asked` is then that limit's count."""

    row: int | None
    asked: int
    of_swarm: bool = False


def claim(conn: sqlite3.Connection, run: OpenRun, at: int) -> Claim:
    """Count this call before it goes out, in one write transaction: two at once cannot both be the last."""
    (in_swarm,) = conn.execute(
        "SELECT COUNT(*) FROM audit_events WHERE swarm_id = ? AND action = ? AND at > ?",
        (run.swarm_id, ADVICE_ACTION, at - _DAY),
    ).fetchone()
    (in_run,) = conn.execute(
        "SELECT COUNT(*) FROM audit_events WHERE swarm_id = ? AND action = ? "
        "AND json_extract(detail_redacted_json, '$.run_id') = ?",
        (run.swarm_id, ADVICE_ACTION, run.id),
    ).fetchone()
    if in_run >= RUN_LIMIT or in_swarm >= SWARM_LIMIT:
        of_swarm = in_run < RUN_LIMIT
        return Claim(None, in_swarm if of_swarm else in_run, of_swarm)
    detail = {"run_id": run.id, "result": END_UNKNOWN}
    _insert_audit(conn, _AuditEntry(run.swarm_id, at, run.member, ADVICE_ACTION, detail))
    (row,) = conn.execute("SELECT last_insert_rowid()").fetchone()
    return Claim(int(row), in_run + 1)


@dataclass(frozen=True, slots=True)
class Ended:
    result: str  # one of RESULTS
    seconds: int
    model: Any = None
    input_tokens: Any = None
    output_tokens: Any = None


def finish(conn: sqlite3.Connection, run: OpenRun, row: int, ended: Ended) -> None:
    """Say how a counted call ended: numbers, a name of a model and one of our own words, never a text."""
    detail: dict[str, Any] = {"run_id": run.id, "result": ended.result, "seconds": ended.seconds}
    for key, value in (("input_tokens", ended.input_tokens), ("output_tokens", ended.output_tokens)):
        if type(value) is int and value >= 0:
            detail[key] = value
    model = _normalize_model_id(ended.model)
    if model is not None and _audit_detail_fits({**detail, "model": model}):
        detail["model"] = model
    conn.execute(
        "UPDATE audit_events SET detail_redacted_json = ? WHERE id = ? AND action = ?",
        (serialize_audit_detail(detail), row, ADVICE_ACTION),
    )


@dataclass(frozen=True, slots=True)
class AskedAdvice:
    """The calls of one Member over all its Runs in a Swarm: numbers and names of models, never a text."""

    calls: int
    failed: int
    unfinished: int  # not ended yet, or cut by a restart: the store cannot tell which
    last_at: int
    models: tuple[str, ...]  # whose answer was given out, the newest first


def asked_advice(events: Iterable[AuditEventRecord]) -> dict[str, AskedAdvice]:
    """What each Member that asked has in this History, oldest entry first. Who never asked is missing."""
    calls: dict[str, list[AuditEventRecord]] = {}
    for event in events:
        if event.action == ADVICE_ACTION:
            calls.setdefault(event.actor, []).append(event)
    found: dict[str, AskedAdvice] = {}
    for member, own in calls.items():
        results = [event.detail.get("result") for event in own]
        answered = [event for event in reversed(own) if event.detail.get("result") == "answered"]
        models = (_normalize_model_id(event.detail.get("model")) for event in answered)
        found[member] = AskedAdvice(
            calls=len(own),
            failed=sum(result in RESULTS and result != "answered" for result in results),
            unfinished=sum(result not in RESULTS for result in results),
            last_at=own[-1].at,
            models=tuple(dict.fromkeys(model for model in models if model is not None)),
        )
    return found
