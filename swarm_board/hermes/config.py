"""Read-only Hermes config diagnostics and plugin settings (fail-open, never writes config.yaml)."""

from __future__ import annotations

import os
import threading
from collections import OrderedDict
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from ..core import DEFAULT_MAX_LIVE_MEMBERS, DEFAULT_RETENTION_DAYS
from ..core.member_models import DEFAULT_MODE, MODES
from .presets import PRESETS_FILENAME

PLUGIN_ID = "swarm-board"
LANGUAGES = ("auto", "en", "pt-BR")
_EXPLICIT_LANGUAGES = ("en", "pt-BR")
_PORTUGUESE_NAMES: frozenset[str] = frozenset(
    {"portuguese", "português", "portugues", "brazilian", "brasileiro"}
)
DEFAULT_STALL_MINUTES = 10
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


def _positive_int(value: Any, default: int) -> int:
    if isinstance(value, int) and not isinstance(value, bool) and value >= 1:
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


def read_settings(ctx: Any) -> SwarmSettings:
    """Resolve settings on each call (profile-scoped); any unreadable value falls back to its default."""
    config = _read_config(ctx)
    delegation = _mapping(config.get("delegation"))
    entry = _mapping(_mapping(_mapping(config.get("plugins")).get("entries")).get(PLUGIN_ID))
    language = _setting(ctx, "language", "auto")
    member_models = _setting(ctx, "member_models", DEFAULT_MODE)
    return SwarmSettings(
        language=language if isinstance(language, str) and language in LANGUAGES else "auto",
        stall_minutes=_positive_int(_setting(ctx, "stall_minutes", None), DEFAULT_STALL_MINUTES),
        retention_days=_positive_int(_setting(ctx, "retention_days", None), DEFAULT_RETENTION_DAYS),
        max_live_members=_positive_int(_setting(ctx, "max_live_members", None), DEFAULT_MAX_LIVE_MEMBERS),
        independent_completions=delegation.get("independent_completions") is True,
        worktree_isolation=delegation.get("worktree_isolation") is True,
        allow_gateway_injection=entry.get("allow_gateway_injection") is True,
        member_models=(
            member_models if isinstance(member_models, str) and member_models in MODES else DEFAULT_MODE
        ),
    )


def read_presets_path(ctx: Any, default_dir: Path) -> Path:
    """Where the Member presets file is looked for: the ``member_presets_file`` setting, else
    ``members.yaml`` beside the Swarm Board database."""
    configured = _non_empty_str(_setting(ctx, "member_presets_file", None))
    if configured is not None:
        return Path(os.path.expanduser(configured))
    return default_dir / PRESETS_FILENAME
