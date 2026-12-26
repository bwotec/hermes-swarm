"""How the text of a setting is understood, the same for every reader."""

from __future__ import annotations

_OFF_WORDS = frozenset({"false", "off", "no", "0"})


def on_by_default(value: object) -> bool:
    """Whether a setting that is on by default is on: only a value that says off turns it off.

    YAML gives an ``off`` or ``no`` typed by hand as text, so those words count like ``False``. A missing
    value and one that says neither mean on.
    """
    if isinstance(value, str):
        return value.strip().lower() not in _OFF_WORDS
    return not (isinstance(value, (bool, int, float)) and value == 0)
