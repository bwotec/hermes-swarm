"""A route configuration that counts how often it is read, whichever function reads it."""

from __future__ import annotations

from collections.abc import Iterator
from typing import Any


def option(name: Any, model: str = "m", **fields: Any) -> dict[str, Any]:
    return {"name": name, "model": model, "description": "d", "provider": "p", **fields}


class _Options(list[Any]):
    passes = 0

    def __iter__(self) -> Iterator[Any]:
        self.passes += 1
        return super().__iter__()


class _Option(dict[str, Any]):
    checks = 0

    def get(self, key: str, default: Any = None) -> Any:
        self.checks += key == "provider"  # a check of an option reads it once, and no other pass does
        return super().get(key, default)


class RouteWork:
    def __init__(self, *options: dict[str, Any], default: str = "general") -> None:
        self._options = _Options(_Option(entry) for entry in options)
        settings = {"default": default, "options": self._options}
        self.delegation = {"backend": "model_map", "backends": {"model_map": settings}}

    def taken(self) -> tuple[int, list[int]]:
        """The passes over the options and the checks of each one, since the last call."""
        entries = list(list.__iter__(self._options))
        work = self._options.passes, [entry.checks for entry in entries]
        self._options.passes = 0
        for entry in entries:
            entry.checks = 0
        return work
