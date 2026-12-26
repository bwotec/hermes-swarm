"""Pure route resolution for Swarm Board Member models."""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit

MODES: tuple[str, ...] = ("auto", "subagents", "main", "routes")
DEFAULT_MODE = "auto"
MAX_ROUTE_NAME_LEN = 64


@dataclass(frozen=True, slots=True)
class MemberRoute:
    """Resolved Member model routing outcome for a mode or individual member."""

    mode: str
    effective_mode: str
    backend: str
    option: str | None
    reason: str
    available: bool
    warning: str | None
    info: str | None
    default_route: str | None
    values: Mapping[str, str | None] | None = None


@dataclass(frozen=True, slots=True)
class AllowedRoute:
    """A route that a Member can get now, with only what may be shown of its configuration."""

    name: str
    description: str
    default: bool
    suggested: bool


@dataclass(frozen=True, slots=True)
class _ConfiguredOption:
    description: str  # as written: only _public_description may be shown
    model: str
    reasoning_effort: str | None


@dataclass(frozen=True, slots=True)
class RouteMap:
    """One `delegation` section, prepared by `route_map`. A function that takes a `Delegation` takes either.

    A call for many Members prepares it once and drops it, so the next call sees a changed configuration.
    """

    delegation: Mapping[str, Any]
    backend: str
    options: Mapping[str, _ConfiguredOption]  # those in use: none with another backend
    default_route: str | None


Delegation = Mapping[str, Any] | RouteMap


def normalize_route_name(value: object) -> str | None:
    """Return a storable route name (1..64 chars, no Unicode control chars), or None."""
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not (1 <= len(text) <= MAX_ROUTE_NAME_LEN):
        return None
    if any(unicodedata.category(ch) == "Cc" for ch in text):
        return None
    return text


def _stripped(value: Any) -> str | None:
    if isinstance(value, str):
        text = value.strip()
        if text:
            return text
    return None


def _text(entry: Mapping[str, Any], key: str) -> str:
    value = entry.get(key)
    return " ".join(value.split()) if isinstance(value, str) else ""


def _display_value(value: str) -> str:
    if "://" not in value:
        return value
    try:
        url = urlsplit(value)
    except ValueError:
        return value
    if not url.scheme or not url.netloc:
        return value
    host = url.hostname or ""
    if ":" in host:
        host = f"[{host}]"
    return f"{url.scheme}://{host}"


def _configured_backend(delegation: Mapping[str, Any]) -> str:
    raw = delegation.get("backend")
    if isinstance(raw, str):
        text = raw.strip().lower()
        if text:
            return text
    return "default"


def _effective_mode(mode: str, backend: str) -> str:
    if mode == "auto":
        return "routes" if backend == "model_map" else "subagents"
    return mode


def _model_map_settings(delegation: Mapping[str, Any]) -> Mapping[str, Any]:
    backends = delegation.get("backends")
    if not isinstance(backends, Mapping):
        return {}
    settings = backends.get("model_map")
    return settings if isinstance(settings, Mapping) else {}


_HIDDEN = "[hidden]"


def _folded(text: str) -> str:
    """The text in lower case with every character at its place, which ``str.lower`` does not promise."""
    return "".join(low if len(low := char.lower()) == 1 else char for char in text)


def _addresses(base_url: str) -> set[str]:
    """The forms in which an operator can repeat this address: whole, without its path, only the host."""
    address = (base_url.partition("://")[2] or base_url).strip("/")
    login_and_host = re.split(r"[/?#]", address, maxsplit=1)[0]
    host_and_port = login_and_host.rpartition("@")[2]
    host = re.sub(r":\d*$", "", host_and_port).rstrip(".")
    return {
        base_url,
        address,
        address[len(login_and_host) - len(host_and_port) :],
        login_and_host,
        host_and_port,
        host,
        host.strip("[]"),
    }


def _private_pattern(value: str) -> re.Pattern[str]:
    """The value beside any character; one or two characters only as a word, or they would hide the prose."""
    literal = re.escape(value)
    return re.compile(literal if len(value) > 2 else rf"(?<!\w){literal}(?!\w)")


def _private_patterns(settings: Mapping[str, Any]) -> tuple[list[re.Pattern[str]], list[re.Pattern[str]]]:
    """The keys and the folded addresses of every configured entry, also of one that the dispatch refuses."""
    keys: set[str] = set()
    addresses: set[str] = set()
    raw = settings.get("options")
    for entry in raw if isinstance(raw, list) else ():
        if isinstance(entry, Mapping):
            key = entry.get("api_key")
            keys.add(str(key) if type(key) is int else _text(entry, "api_key"))
            addresses |= _addresses(_folded(_text(entry, "base_url")))
    return [_private_pattern(v) for v in keys if v], [_private_pattern(v) for v in addresses if v]


def _public_description(
    text: str, keys: Iterable[re.Pattern[str]], addresses: Iterable[re.Pattern[str]]
) -> str:
    """The description that the operator wrote, without a URL and without a private value of any entry."""
    spans = [word.span() for word in re.finditer(r"\S+", text) if "://" in word[0]]
    for view, patterns in ((text, keys), (_folded(text), addresses)):
        spans += [found.span() for pattern in patterns for found in pattern.finditer(view)]
    shown: list[str] = []
    end = 0
    for start, stop in sorted(spans):
        if not shown or start > end:
            shown += [text[end:start], _HIDDEN]
        end = max(end, stop)
    return "".join([*shown, text[end:]])


def _parse_option(entry: Any) -> tuple[str, _ConfiguredOption] | None:
    if not isinstance(entry, Mapping):
        return None
    if normalize_route_name(entry.get("name")) is None:
        return None
    name = normalize_route_name(_text(entry, "name"))
    model = _stripped(entry.get("model"))
    provider = _text(entry, "provider")
    if not (name and _text(entry, "description") and model and (provider or _text(entry, "base_url"))):
        return None
    daybreak = entry.get("daybreak")
    if daybreak is not None and not isinstance(daybreak, bool):
        return None
    if daybreak is True and provider.lower() != "openai-codex":
        return None
    return name, _ConfiguredOption(
        description=_text(entry, "description"),
        model=model,
        reasoning_effort=_stripped(entry.get("reasoning_effort")),
    )


def _configured_options(settings: Mapping[str, Any]) -> dict[str, _ConfiguredOption]:
    raw = settings.get("options")
    if not isinstance(raw, list):
        return {}
    options: dict[str, _ConfiguredOption] = {}
    for entry in raw:
        parsed = _parse_option(entry)
        if parsed is None:
            continue
        name, option = parsed
        if name not in options:
            options[name] = option
    return options


def route_map(delegation: Delegation) -> RouteMap:
    if isinstance(delegation, RouteMap):
        return delegation
    backend = _configured_backend(delegation)
    if backend != "model_map":
        return RouteMap(delegation, backend, {}, None)
    settings = _model_map_settings(delegation)
    options = _configured_options(settings)
    raw_default = settings.get("default")
    candidate = raw_default.strip() if isinstance(raw_default, str) else ""
    default_route = candidate if candidate in options else None
    return RouteMap(delegation, backend, options, default_route)


def route_names(delegation: Delegation) -> frozenset[str]:
    """The names of the routes in use: none with another backend, whatever is still written there."""
    return frozenset(route_map(delegation).options)


def configured_model(delegation: Delegation, option: str | None) -> str | None:
    """The model of this route, or of the default route for a task without an option.

    None when the configuration does not say it for certain: another backend, no default route, or a name
    that stands beside two models.
    """
    routes = route_map(delegation)
    if routes.backend != "model_map":
        return None
    route = option or routes.default_route
    raw = _model_map_settings(routes.delegation).get("options")
    if route is None or not isinstance(raw, list):
        return None
    found = {_stripped(e.get("model")) for e in raw if isinstance(e, Mapping) and _text(e, "name") == route}
    return found.pop() if len(found) == 1 else None


@dataclass(frozen=True, slots=True)
class RouteTarget:
    """Where a named route goes. The address only tells two routes apart; it is never shown or passed on."""

    provider: str
    model: str
    reasoning_effort: str | None
    base_url: str | None


def route_target(delegation: Mapping[str, Any], name: str) -> RouteTarget | None:
    """The route of this name, or None when the configuration does not say it for certain."""
    raw = _model_map_settings(delegation).get("options")
    if _configured_backend(delegation) != "model_map" or not isinstance(raw, list):
        return None
    found = {
        RouteTarget(
            provider=_text(entry, "provider"),
            model=option[1].model,
            reasoning_effort=option[1].reasoning_effort,
            base_url=_stripped(entry.get("base_url")),
        )
        for entry in raw
        if (option := _parse_option(entry)) is not None and option[0] == name
    }
    return found.pop() if len(found) == 1 else None


def _target_label(default_route: str | None) -> str:
    return f"the default route '{default_route}'" if default_route else "the Lead's model"


def _resolve_main_default(delegation: Mapping[str, Any], member: str | None) -> MemberRoute:
    model = _stripped(delegation.get("model"))
    provider = _stripped(delegation.get("provider"))
    base_url = _stripped(delegation.get("base_url"))
    if model is None and provider is None and base_url is None:
        return MemberRoute(
            mode="main",
            effective_mode="main",
            backend="default",
            option=None,
            reason="main_inherit",
            available=True,
            warning=None,
            info=None,
            default_route=None,
        )
    values: Mapping[str, str | None] | None = None
    if member is not None:
        warning: str | None = None
    elif model is not None:
        model = _display_value(model)
        warning = (
            f"Member models is 'main', but delegation.model pins every subagent to {model}. "
            "Members run on the subagent model. Clear delegation.model and delegation.provider "
            "(Settings \u25b8 Model \u25b8 Subagents) to follow the main model."
        )
        values = {"pin": "model", "model": model}
    elif provider is not None:
        provider = _display_value(provider)
        warning = (
            "Member models is 'main', but delegation.provider pins every subagent to provider "
            f"'{provider}'. Members run on the subagent model. Clear delegation.model and "
            "delegation.provider (Settings \u25b8 Model \u25b8 Subagents) to follow the main model."
        )
        values = {"pin": "provider", "provider": provider}
    else:
        warning = (
            "Member models is 'main', but delegation.base_url pins every subagent to a custom endpoint. "
            "Members run on the subagent model. Clear delegation.base_url to follow the main model."
        )
        values = {"pin": "base_url"}
    return MemberRoute(
        mode="main",
        effective_mode="main",
        backend="default",
        option=None,
        reason="main_pinned",
        available=False,
        warning=warning,
        info=None,
        default_route=None,
        values=values,
    )


def _resolve_main_model_map(
    mmap: RouteMap,
    lead_model: str | None,
    member: str | None,
) -> MemberRoute:
    lead = _stripped(lead_model)
    matched: str | None = None
    if lead is not None:
        if mmap.default_route is not None and mmap.options[mmap.default_route].model == lead:
            matched = mmap.default_route
        else:
            for name, opt in mmap.options.items():
                if opt.model == lead:
                    matched = name
                    break
    model_label = _display_value(lead or "unknown")
    if matched is not None:
        raw_effort = mmap.options[matched].reasoning_effort
        effort = _display_value(raw_effort) if raw_effort else None
        return MemberRoute(
            mode="main",
            effective_mode="main",
            backend="model_map",
            option=matched,
            reason="main_route",
            available=True,
            warning=None,
            info=(
                f"Members run on route '{matched}' ({model_label}, effort {effort or 'not set'}); "
                "the effort comes from the route, not the main model."
            ),
            default_route=mmap.default_route,
            values={"route": matched, "model": model_label, "effort": effort},
        )
    target = _target_label(mmap.default_route)
    warning = (
        None
        if member is not None
        else (
            f"Member models is 'main', but no model route runs the main model ({model_label}). "
            f"Members run on {target}. Add a route with the main model or pick another setting."
        )
    )
    return MemberRoute(
        mode="main",
        effective_mode="main",
        backend="model_map",
        option=None,
        reason="main_no_route",
        available=False,
        warning=warning,
        info=None,
        default_route=mmap.default_route,
        values=None if member is not None else {"model": model_label, "default_route": mmap.default_route},
    )


def _resolve_routes_model_map(
    mmap: RouteMap,
    requested: str | None,
    member: str | None,
    *,
    mode: str = "routes",
) -> MemberRoute:
    req = _stripped(requested)
    target = _target_label(mmap.default_route)
    if req is not None:
        valid_req = normalize_route_name(req)
        if valid_req is not None and valid_req in mmap.options:
            return MemberRoute(
                mode=mode,
                effective_mode="routes",
                backend="model_map",
                option=valid_req,
                reason="route",
                available=True,
                warning=None,
                info=None,
                default_route=mmap.default_route,
            )
        warn = f"@{member}: route '{req}' is not configured; it runs on {target}." if member else None
        return MemberRoute(
            mode=mode,
            effective_mode="routes",
            backend="model_map",
            option=None,
            reason="route_unknown",
            available=True,
            warning=warn,
            info=None,
            default_route=mmap.default_route,
        )
    if member is None:
        return MemberRoute(
            mode=mode,
            effective_mode="routes",
            backend="model_map",
            option=None,
            reason="routes",
            available=True,
            warning=None,
            info=None,
            default_route=mmap.default_route,
        )
    return MemberRoute(
        mode=mode,
        effective_mode="routes",
        backend="model_map",
        option=None,
        reason="route_missing",
        available=True,
        warning=f"@{member} has no route; it runs on {target}.",
        info=None,
        default_route=mmap.default_route,
    )


def resolve_member_route(
    mode: str,
    delegation: Delegation | None,
    lead_model: str | None,
    requested: str | None = None,
    *,
    member: str | None = None,
) -> MemberRoute:
    """Resolve the effective Member model route for a Swarm Board mode or member."""
    normalized_mode = mode if isinstance(mode, str) and mode in MODES else DEFAULT_MODE
    mmap = route_map(delegation if isinstance(delegation, (Mapping, RouteMap)) else {})
    backend = mmap.backend
    effective_mode = _effective_mode(normalized_mode, backend)

    if effective_mode == "subagents":
        return MemberRoute(
            mode=normalized_mode,
            effective_mode="subagents",
            backend=backend,
            option=None,
            reason="subagents",
            available=True,
            warning=None,
            info=None,
            default_route=mmap.default_route,
        )
    if effective_mode == "main":
        if backend == "default":
            return _resolve_main_default(mmap.delegation, member)
        if backend == "model_map":
            return _resolve_main_model_map(mmap, lead_model, member)
        return MemberRoute(
            mode="main",
            effective_mode="main",
            backend=backend,
            option=None,
            reason="main_backend_unsupported",
            available=False,
            warning=None,
            info=None,
            default_route=None,
        )
    if backend != "model_map":
        backend_label = _display_value(backend)
        warning = (
            None
            if member is not None
            else (
                f"Member models is 'routes', but delegation.backend is '{backend_label}'. "
                "Members run on the subagent model. Turn on model routes "
                "(hermes delegation config) and start a new session."
            )
        )
        return MemberRoute(
            mode="routes",
            effective_mode="routes",
            backend=backend,
            option=None,
            reason="routes_backend",
            available=False,
            warning=warning,
            info=None,
            default_route=None,
            values=None if member is not None else {"backend": backend_label},
        )
    return _resolve_routes_model_map(mmap, requested, member, mode=normalized_mode)


def runs_on(route: MemberRoute) -> str:
    """What a Member runs on in this mode when its job has no route of its own."""
    if route.effective_mode == "main" and route.option is not None:
        return f"the route '{route.option}'"
    if route.backend == "model_map" or route.reason == "main_inherit":
        return _target_label(route.default_route)
    return "the subagent model"


def allowed_routes(
    mode: str,
    delegation: Mapping[str, Any],
    lead_model: str | None,
    requested: str | None = None,
    *,
    member: str | None = None,
) -> tuple[MemberRoute, tuple[AllowedRoute, ...]]:
    """What the dispatch would do now, and the routes that it lets a Member have, in configured order.

    The suggested route is the one that this Member gets, or that a Member without an option gets.
    """
    mmap = route_map(delegation)
    route = resolve_member_route(mode, mmap, lead_model, requested, member=member)
    if route.backend != "model_map":
        return route, ()
    suggested = route.option or mmap.default_route
    keys, addresses = _private_patterns(_model_map_settings(delegation))
    return route, tuple(
        AllowedRoute(
            name,
            _public_description(option.description, keys, addresses),
            name == mmap.default_route,
            name == suggested,
        )
        for name, option in mmap.options.items()
        if route.effective_mode == "routes" or name == suggested
    )
