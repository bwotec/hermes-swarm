"""Member presets: reusable Member definitions the Lead enlists by name.

The presets file is a mapping of Member name to definition, in JSON or YAML. It is read on each
call that needs it (``start``, ``enlist`` and ``presets``) and is fail-open: a missing file turns
the feature off, and an unreadable or invalid file costs its presets and a warning, never a
refused start. Nothing here runs during ``register(ctx)``.
"""

from __future__ import annotations

import json
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any, cast

from ..core.models import (
    MemberRole,
    ValidationError,
    WorkspacePolicy,
    validate_member_name,
    validate_post_text,
)

PRESETS_FILENAME = "members.yaml"
DESCRIPTION_CHARS = 120
MEMBER_ROLES: tuple[str, ...] = ("worker", "verifier", "scout")
WORKSPACE_POLICIES: tuple[str, ...] = ("inherit", "paths", "worktree")
_PRESET_FIELDS = frozenset({"description", "role", "option", "workspace_policy", "owned_paths", "brief"})


@dataclass(frozen=True, slots=True)
class MemberPreset:
    """One reusable Member definition: the fields a ``members`` item accepts, minus ``name``."""

    name: str
    role: MemberRole = "worker"
    option: str | None = None
    workspace_policy: WorkspacePolicy = "inherit"
    owned_paths: tuple[str, ...] = ()
    brief: str | None = None
    description: str | None = None

    def view(self, *, full: bool) -> dict[str, Any]:
        """The listing form, or the full definition with its brief."""
        summary = self.description or (self.brief or "")[:DESCRIPTION_CHARS].strip()
        item: dict[str, Any] = {
            "name": self.name,
            "role": self.role,
            "option": self.option,
            "workspace_policy": self.workspace_policy,
            "owned_paths": list(self.owned_paths),
            "description": summary or None,
        }
        if full:
            item["brief"] = self.brief
        else:
            item["brief_chars"] = len(self.brief) if self.brief else 0
        return item


@dataclass(frozen=True, slots=True)
class PresetFile:
    """What one read of the presets file found: its presets, and a warning per problem."""

    path: Path
    presets: dict[str, MemberPreset]
    warnings: tuple[str, ...]


def _parse_mapping(text: str) -> Any:
    """JSON first, then YAML: PyYAML when the interpreter has it, else the small subset below."""
    stripped = text.lstrip("\ufeff")
    try:
        return json.loads(stripped)
    except ValueError:
        pass
    try:
        import yaml  # noqa: PLC0415 - optional at runtime, lazy
    except ImportError:
        return _parse_simple_yaml(stripped)
    try:
        return yaml.safe_load(stripped)
    except Exception as exc:  # yaml.YAMLError and whatever a constructor raises
        raise ValueError(str(exc)) from exc


def _strip_comment(line: str) -> str:
    """Drop a ``# comment`` that starts outside quotes; keep ``#`` inside a quoted scalar."""
    quote = ""
    for index, char in enumerate(line):
        if quote:
            if char == quote:
                quote = ""
        elif char in "\"'":
            quote = char
        elif char == "#" and (index == 0 or line[index - 1] in " \t"):
            return line[:index]
    return line


def _scalar(text: str) -> Any:
    """One plain, quoted or flow-sequence scalar; flow mappings need JSON."""
    if text.startswith("["):
        return _flow_list(text)
    if text.startswith("{"):
        raise ValueError("flow mappings are not supported in YAML; write the file as JSON instead")
    if len(text) >= 2 and text[0] == text[-1] and text[0] in "\"'":
        return json.loads(text) if text[0] == '"' else text[1:-1].replace("''", "'")
    lowered = text.lower()
    if lowered in ("null", "~"):
        return None
    if lowered in ("true", "false"):
        return lowered == "true"
    for convert in (int, float):
        try:
            return convert(text)
        except ValueError:
            continue
    return text


def _flow_list(text: str) -> list[Any]:
    """A ``[a, b]`` sequence; commas inside quotes do not split."""
    if not text.endswith("]"):
        raise ValueError(f"unterminated flow sequence: {text!r}")
    inner = text[1:-1].strip()
    if not inner:
        return []
    parts: list[str] = []
    current: list[str] = []
    quote = ""
    for char in inner:
        if quote:
            if char == quote:
                quote = ""
            current.append(char)
        elif char in "\"'":
            quote = char
            current.append(char)
        elif char == ",":
            parts.append("".join(current).strip())
            current = []
        else:
            current.append(char)
    parts.append("".join(current).strip())
    return [_scalar(part) for part in parts]


def _is_item(line: str) -> bool:
    return line == "-" or line.startswith("- ")


def _parse_block(lines: list[tuple[int, str]], index: int, indent: int) -> tuple[Any, int]:
    """A block mapping or block sequence at ``indent``, as ``(value, next index)``."""
    if _is_item(lines[index][1]):
        items: list[Any] = []
        while index < len(lines) and lines[index][0] == indent and _is_item(lines[index][1]):
            rest = lines[index][1][1:].strip()
            index += 1
            if rest:
                items.append(_scalar(rest))
            elif index < len(lines) and lines[index][0] > indent:
                value, index = _parse_block(lines, index, lines[index][0])
                items.append(value)
            else:
                items.append(None)
        return items, index
    mapping: dict[str, Any] = {}
    while index < len(lines) and lines[index][0] == indent:
        line = lines[index][1]
        if _is_item(line):
            raise ValueError(f"unexpected sequence item at the mapping level: {line!r}")
        key, separator, rest = line.partition(":")
        if not separator:
            raise ValueError(f"expected 'name: value', got {line!r}")
        rest = rest.strip()
        index += 1
        if rest:
            mapping[str(_scalar(key.strip()))] = _scalar(rest)
        elif index < len(lines) and lines[index][0] > indent:
            mapping[str(_scalar(key.strip()))], index = _parse_block(lines, index, lines[index][0])
        else:
            mapping[str(_scalar(key.strip()))] = None
    return mapping, index


def _parse_simple_yaml(text: str) -> Any:
    """The YAML subset a presets file needs, with the standard library only: block mappings,
    block and flow sequences, plain and quoted scalars, ``#`` comments. No anchors, tags,
    multi-line scalars or flow mappings (write those files as JSON)."""
    lines: list[tuple[int, str]] = []
    for raw in text.splitlines():
        stripped = _strip_comment(raw.replace("\t", " ")).rstrip()
        if not stripped.strip():
            continue
        lines.append((len(stripped) - len(stripped.lstrip(" ")), stripped.strip()))
    if not lines:
        return {}
    value, index = _parse_block(lines, 0, lines[0][0])
    if index != len(lines):
        raise ValueError(f"unexpected indentation or line: {lines[index][1]!r}")
    return value


def _preset(name: str, raw: Any) -> MemberPreset:
    """Validate one definition; a wrong field refuses the whole preset, never a silent default."""
    validate_member_name(name)
    if not isinstance(raw, Mapping):
        raise ValidationError("the definition must be a mapping")
    unknown = sorted(set(raw) - _PRESET_FIELDS)
    if unknown:
        raise ValidationError(f"unknown field(s): {', '.join(repr(u) for u in unknown)}")
    role = raw.get("role", "worker")
    if role not in MEMBER_ROLES:
        raise ValidationError(f"role must be one of {', '.join(MEMBER_ROLES)}, not {role!r}")
    option = raw.get("option")
    if option is not None and not (isinstance(option, str) and option.strip()):
        raise ValidationError("option must be a non-empty model route name")
    policy = raw.get("workspace_policy", "inherit")
    if policy not in WORKSPACE_POLICIES:
        raise ValidationError(
            f"workspace_policy must be one of {', '.join(WORKSPACE_POLICIES)}, not {policy!r}"
        )
    paths = raw.get("owned_paths", [])
    if not isinstance(paths, list) or not all(isinstance(p, str) for p in paths):
        raise ValidationError("owned_paths must be a list of strings")
    brief = raw.get("brief")
    if brief is not None:
        validate_post_text(brief)
    description = raw.get("description")
    if description is not None and not isinstance(description, str):
        raise ValidationError("description must be a string")
    summary = description.strip()[:DESCRIPTION_CHARS] if isinstance(description, str) else None
    return MemberPreset(
        name=name,
        role=cast(MemberRole, role),
        option=option.strip() if isinstance(option, str) else None,
        workspace_policy=cast(WorkspacePolicy, policy),
        owned_paths=tuple(paths),
        brief=brief,
        description=summary or None,
    )


def load_presets(path: Path) -> PresetFile:
    """Read and validate the presets file; every failure is a warning, never an exception."""
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return PresetFile(path, {}, ())
    except (OSError, UnicodeDecodeError) as exc:
        return PresetFile(path, {}, (f"Member presets file {path} could not be read: {exc}",))
    try:
        data = _parse_mapping(text)
    except ValueError as exc:
        return PresetFile(path, {}, (f"Member presets file {path} could not be read: {exc}",))
    if data is None:
        data = {}
    if not isinstance(data, Mapping):
        return PresetFile(
            path, {}, (f"Member presets file {path} must be a mapping of Member name to definition",)
        )
    presets: dict[str, MemberPreset] = {}
    warnings: list[str] = []
    for raw_name, raw_definition in data.items():
        try:
            preset = _preset(str(raw_name), raw_definition)
        except ValidationError as exc:
            warnings.append(f"Member preset '{raw_name}' in {path} is ignored: {exc}")
            continue
        presets[preset.name] = preset
    return PresetFile(path, presets, tuple(warnings))


def merge_preset(preset: MemberPreset, entry: Mapping[str, Any]) -> dict[str, Any]:
    """The ``members`` item a preset expands to: the preset's fields, then the item's own, which win."""
    merged: dict[str, Any] = {
        "name": preset.name,
        "role": preset.role,
        "workspace_policy": preset.workspace_policy,
        "owned_paths": list(preset.owned_paths),
    }
    if preset.option is not None:
        merged["option"] = preset.option
    if preset.brief is not None:
        merged["brief"] = preset.brief
    merged.update({key: value for key, value in entry.items() if key != "preset"})
    return merged
