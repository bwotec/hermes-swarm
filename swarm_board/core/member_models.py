"""Pure route resolution for Swarm Board Member models."""

from __future__ import annotations

import unicodedata
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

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
class _ConfiguredOption:
    model: str
    reasoning_effort: str | None


@dataclass(frozen=True, slots=True)
class _ModelMapConfig:
    options: Mapping[str, _ConfiguredOption]
    default_route: str | None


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
    return name, _ConfiguredOption(model=model, reasoning_effort=_stripped(entry.get("reasoning_effort")))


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


def _load_model_map(delegation: Mapping[str, Any]) -> _ModelMapConfig:
    settings = _model_map_settings(delegation)
    options = _configured_options(settings)
    raw_default = settings.get("default")
    candidate = raw_default.strip() if isinstance(raw_default, str) else ""
    default_route = candidate if candidate in options else None
    return _ModelMapConfig(options=options, default_route=default_route)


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
        warning = (
            f"Member models is 'main', but delegation.model pins every subagent to {model}. "
            "Members run on the subagent model. Clear delegation.model and delegation.provider "
            "(Settings \u25b8 Model \u25b8 Subagents) to follow the main model."
        )
        values = {"pin": "model", "model": model}
    elif provider is not None:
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
    mmap: _ModelMapConfig,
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
    if matched is not None:
        effort = mmap.options[matched].reasoning_effort or "not set"
        return MemberRoute(
            mode="main",
            effective_mode="main",
            backend="model_map",
            option=matched,
            reason="main_route",
            available=True,
            warning=None,
            info=(
                f"Members run on route '{matched}' ({lead}, effort {effort}); "
                "the effort comes from the route, not the main model."
            ),
            default_route=mmap.default_route,
            values={"route": matched, "model": lead, "effort": mmap.options[matched].reasoning_effort},
        )
    model_label = lead or "unknown"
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
    mmap: _ModelMapConfig,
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
    delegation: Mapping[str, Any] | None,
    lead_model: str | None,
    requested: str | None = None,
    *,
    member: str | None = None,
) -> MemberRoute:
    """Resolve the effective Member model route for a Swarm Board mode or member."""
    normalized_mode = mode if isinstance(mode, str) and mode in MODES else DEFAULT_MODE
    cfg: Mapping[str, Any] = delegation if isinstance(delegation, Mapping) else {}
    backend = _configured_backend(cfg)
    effective_mode = _effective_mode(normalized_mode, backend)
    mmap = _load_model_map(cfg) if backend == "model_map" else _ModelMapConfig({}, None)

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
            return _resolve_main_default(cfg, member)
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
        warning = (
            None
            if member is not None
            else (
                f"Member models is 'routes', but delegation.backend is '{backend}'. "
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
            values=None if member is not None else {"backend": backend},
        )
    return _resolve_routes_model_map(mmap, requested, member, mode=normalized_mode)
