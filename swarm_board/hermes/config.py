"""Read-only Hermes config diagnostics and plugin settings (fail-open, never writes config.yaml)."""

from __future__ import annotations

import threading
from collections import OrderedDict
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any

from ..core import DEFAULT_MAX_LIVE_MEMBERS, DEFAULT_RETENTION_DAYS
from ..core.division import DEFAULT_LANE_SIZE, MIN_LANE_SIZE
from ..core.member_models import DEFAULT_MODE, MODES
from ..core.settings import on_by_default

PLUGIN_ID = "swarm-board"
LANGUAGES = ("auto", "en", "pt-BR")
_EXPLICIT_LANGUAGES = ("en", "pt-BR")
_PORTUGUESE_NAMES: frozenset[str] = frozenset(
    {"portuguese", "português", "portugues", "brazilian", "brasileiro"}
)
DEFAULT_STALL_MINUTES = 10
OFF, CHECKERS, LANES = "off", "checkers", "lanes"  # values of `division`
_MAX_LEAD_MODELS = 256

ConfigReader = Callable[[], Mapping[str, Any]]

_LEAD_MODELS_LOCK = threading.Lock()
_LEAD_MODELS: OrderedDict[tuple[str, str], str] = OrderedDict()


@dataclass(frozen=True, slots=True)
class SwarmSettings:
    """Plugin settings plus the Hermes flags the Swarm Board reasons about."""

    language: str = "auto"
    stall_minutes: int = DEFAULT_STALL_MINUTES
    retention_days: int = DEFAULT_RETENTION_DAYS
    max_live_members: int = DEFAULT_MAX_LIVE_MEMBERS
    independent_completions: bool = False
    worktree_isolation: bool = False
    allow_gateway_injection: bool = False
    member_models: str = DEFAULT_MODE


@dataclass(frozen=True, slots=True)
class DivisionSettings:
    """Who starts whom, from one reading, so that all of a call sees the same."""

    form: str  # CHECKERS: a producer starts those that name it. LANES: it can get a sub-coordinator too. OFF
    is_set: bool  # by the operator, who then reads why Hermes allows less
    lane_size: int


def _hermes_config() -> Mapping[str, Any]:
    from hermes_cli.config import load_config_readonly  # noqa: PLC0415 - Hermes runtime only, lazy

    config = load_config_readonly()
    return config if isinstance(config, Mapping) else {}


def _mapping(value: Any) -> Mapping[str, Any]:
    return value if isinstance(value, Mapping) else {}


def _read_config(ctx: Any) -> Mapping[str, Any]:
    reader: ConfigReader = getattr(ctx, "swarm_board_config_reader", None) or _hermes_config
    try:
        return _mapping(reader())
    except Exception:
        return {}


def _setting(ctx: Any, key: str, default: Any) -> Any:
    try:
        return ctx.get_config(key, default)
    except Exception:
        return default


def _positive_int(value: Any, default: int, least: int = 1) -> int:
    if isinstance(value, int) and not isinstance(value, bool) and value >= least:
        return value
    return default


def _non_empty_str(value: Any) -> str | None:
    if isinstance(value, str):
        text = value.strip()
        if text:
            return text
    return None


def _scope_key(value: Any) -> str:
    """Return a string storage scope verbatim (preserving whitespace), else ``""``."""
    return value if isinstance(value, str) else ""


def remember_lead_model(scope: str | None, session_id: str | None, model: str | None) -> None:
    """Remember the latest Lead model seen for ``(scope, session_id)`` (memory-only, bounded)."""
    sc = _scope_key(scope)
    sid = _non_empty_str(session_id)
    mod = _non_empty_str(model)
    if not sc or sid is None or mod is None:
        return
    key = (sc, sid)
    with _LEAD_MODELS_LOCK:
        _LEAD_MODELS[key] = mod
        _LEAD_MODELS.move_to_end(key)
        while len(_LEAD_MODELS) > _MAX_LEAD_MODELS:
            _LEAD_MODELS.popitem(last=False)


def remembered_lead_model(scope: str | None, session_id: str | None) -> str | None:
    """Return the remembered Lead model for ``(scope, session_id)``, or ``None``."""
    sc = _scope_key(scope)
    sid = _non_empty_str(session_id)
    if not sc or sid is None:
        return None
    with _LEAD_MODELS_LOCK:
        return _LEAD_MODELS.get((sc, sid))


def configured_lead_model(model_section: Any) -> str | None:
    """Extract the configured Lead model from Hermes' ``model`` config section."""
    if isinstance(model_section, Mapping):
        return _non_empty_str(model_section.get("default")) or _non_empty_str(model_section.get("model"))
    return _non_empty_str(model_section)


def resolve_lead_model(scope: str | None, session_id: str | None, model_section: Any) -> str | None:
    """Resolve the Lead model: remembered runtime model first, then configured model."""
    return remembered_lead_model(scope, session_id) or configured_lead_model(model_section)


def read_routing_config(ctx: Any) -> tuple[Mapping[str, Any], Any]:
    """Read ``delegation`` and ``model`` sections from Hermes config (fail-open)."""
    config = _read_config(ctx)
    return _mapping(config.get("delegation")), config.get("model")


def resolve_language(setting: Any, display_language: Any = None) -> str:
    """Resolve the effective Swarm Board language (``"en"`` or ``"pt-BR"``)."""
    if isinstance(setting, str) and setting in _EXPLICIT_LANGUAGES:
        return setting
    if isinstance(display_language, str):
        tag = display_language.strip().lower()
        if tag == "pt" or tag.startswith(("pt-", "pt_")) or tag in _PORTUGUESE_NAMES:
            return "pt-BR"
    return "en"


def read_resolved_language(ctx: Any) -> str:
    """Resolve the active profile's language (``"en"`` or ``"pt-BR"``), failing open to ``"en"``."""
    try:
        setting = _setting(ctx, "language", "auto")
        if isinstance(setting, str) and setting in _EXPLICIT_LANGUAGES:
            return setting
        display = _mapping(_read_config(ctx).get("display"))
        return resolve_language(setting, display.get("language"))
    except Exception:
        return "en"


def read_show_last_action(ctx: Any) -> bool:
    """Whether the kind of a Member's last action is stored, by the rule that the API uses too."""
    return on_by_default(_setting(ctx, "show_last_action", None))


def read_attachment_folders(ctx: Any) -> list[str]:
    values = _setting(ctx, "attachment_folders", [])
    return [value for value in values if isinstance(value, str)] if isinstance(values, list) else []


def read_work_pictures(ctx: Any) -> bool:
    """Whether a post may carry a picture, by the rule that the API uses too."""
    return on_by_default(_setting(ctx, "work_pictures", None))


def read_call_notice(ctx: Any) -> bool:
    """Whether a working Member is told that a post calls it: on by default, off when it cannot be read."""
    try:
        return ctx.get_config("call_notice", True) is True
    except Exception:
        return False


def read_division_settings(ctx: Any) -> DivisionSettings:
    """`lanes` by default, and for a value that says none of the three."""
    value = _setting(ctx, "division", None)
    named = value if isinstance(value, str) and value in (CHECKERS, LANES) else None
    if not on_by_default(value):  # an unquoted `off` in YAML can come as False
        named = OFF
    lane_size = _positive_int(_setting(ctx, "lane_size", None), DEFAULT_LANE_SIZE, MIN_LANE_SIZE)
    return DivisionSettings(named or LANES, named is not None, lane_size)


def read_division(ctx: Any) -> str:
    """The form for a guard: a default only as far as the depth of Hermes goes, so that a call of a subagent
    costs nothing where none can lead."""
    division = read_division_settings(ctx)
    if division.is_set:
        return division.form
    delegation, _ = read_routing_config(ctx)
    if can_lead(delegation, None, levels=2):
        return LANES
    return CHECKERS if can_lead(delegation, None) else OFF


def read_divides(ctx: Any) -> bool:
    return read_division(ctx) != OFF


def read_call_size(ctx: Any) -> int:
    """How many tasks Hermes takes in one `delegate_task` call (`delegation.max_concurrent_children`)."""
    try:
        return max(1, int(_mapping(_read_config(ctx).get("delegation")).get("max_concurrent_children", 10)))
    except (TypeError, ValueError):
        return 10


def spawn_depth(delegation: Mapping[str, Any]) -> int:
    """How many levels of subagents Hermes allows below the Lead: 1 unless it is set."""
    try:
        return int(delegation.get("max_spawn_depth") or 1)
    except (TypeError, ValueError):
        return 1


def may_nest(delegation: Mapping[str, Any]) -> bool:
    """The switch of Hermes that lets subagents start others, on by default."""
    switch = delegation.get("orchestrator_enabled", True)
    if isinstance(switch, str):
        switch = switch.strip().lower() in ("true", "1", "yes", "on")
    return switch is not False


def can_lead(delegation: Mapping[str, Any], route: str | None, levels: int = 1) -> bool:
    """Whether Hermes gives a Member of the Lead on `route` the tool to start others, `levels` deep.

    The rule of Hermes itself (`child_role`): the depth, the switch, and the toolsets of the route, when it
    has a list and that leaves the tool out.
    """
    return spawn_depth(delegation) > levels and may_nest(delegation) and route_may_start(delegation, route)


def route_may_start(delegation: Mapping[str, Any], route: str | None) -> bool:
    """Whether the toolsets of the route have the tool to start others, as they do without a list."""
    options = _mapping(_mapping(delegation.get("backends")).get("model_map")).get("options")
    capped = {
        entry.get("name")
        for entry in (options if isinstance(options, list) else ())
        if isinstance(entry, Mapping) and entry.get("toolsets") and "delegation" not in entry["toolsets"]
    }
    return route not in capped


def read_auto_resume(ctx: Any) -> bool:
    """Whether Hermes may continue a failed subagent by itself (`delegation.auto_resume`, off by default)."""
    return auto_resume_on(_read_config(ctx))


def auto_resume_on(config: Mapping[str, Any]) -> bool:
    """The same from a Hermes config that was already read."""
    value = _mapping(config.get("delegation")).get("auto_resume")
    return str(value).strip().lower() in ("1", "true", "yes", "on")


def read_lead_wake(ctx: Any) -> bool:
    """Whether the operator lets the plugin put a message in a chat: off by default. Hermes checks it too."""
    return lead_wake_on(_read_config(ctx))


def lead_wake_on(config: Mapping[str, Any]) -> bool:
    """The same from a Hermes config that was already read. Like Hermes, only a real `true` counts."""
    entry = _mapping(_mapping(_mapping(config.get("plugins")).get("entries")).get(PLUGIN_ID))
    return entry.get("allow_gateway_injection") is True


def read_settings(ctx: Any) -> SwarmSettings:
    """Resolve settings on each call (profile-scoped); any unreadable value falls back to its default."""
    config = _read_config(ctx)
    delegation = _mapping(config.get("delegation"))
    language = _setting(ctx, "language", "auto")
    member_models = _setting(ctx, "member_models", DEFAULT_MODE)
    return SwarmSettings(
        language=language if isinstance(language, str) and language in LANGUAGES else "auto",
        stall_minutes=_positive_int(_setting(ctx, "stall_minutes", None), DEFAULT_STALL_MINUTES),
        retention_days=_positive_int(_setting(ctx, "retention_days", None), DEFAULT_RETENTION_DAYS),
        max_live_members=_positive_int(_setting(ctx, "max_live_members", None), DEFAULT_MAX_LIVE_MEMBERS),
        independent_completions=delegation.get("independent_completions") is True,
        worktree_isolation=delegation.get("worktree_isolation") is True,
        allow_gateway_injection=lead_wake_on(config),
        member_models=(
            member_models if isinstance(member_models, str) and member_models in MODES else DEFAULT_MODE
        ),
    )
