"""The hint for a Member whose commands hit the time limit of the host twice in one Run.

Only what the host itself reports counts, by its own fields and its own last line, never a word that a
command printed. Nothing of the result is kept.
"""

from __future__ import annotations

import json
import re
from collections.abc import Mapping
from typing import Any

from .call_notice import automatic_line

HINT_AT = 2  # time limits in one Run
_HINT = (
    "[swarm-board] A second command of this Run hit the time limit of the host. Run quick checks apart from "
    "the long work, save the output of the long work to a file, and look whether the earlier command still "
    "runs before you start it again."
)

_COMMAND_TOOLS = frozenset({"terminal", "execute_code"})
_TIMED_OUT = 124
_LAST_LINE = re.compile(r"(?:^|\n)\[Command timed out after \d+s\]\Z")


def hint_text(*, in_result: bool = False) -> str:
    return f"{_HINT} {automatic_line(in_result=in_result)}"


def hit_time_limit(tool: Any, result: Any, error_type: Any) -> bool:
    """Whether the host ended this command at its time limit.

    A command can end with 124 by itself, and it can print the line of the host. It counts only with both.
    """
    if tool not in _COMMAND_TOOLS:
        return False
    if error_type == "tool_timeout":  # the host gave up on the call; the text is no JSON then
        return True
    found = _fields(result)
    if tool == "execute_code":
        return found.get("status") == "timeout"
    output = found.get("output")
    if found.get("exit_code") != _TIMED_OUT or not isinstance(output, str):
        return False
    return _LAST_LINE.search(output) is not None


def _fields(result: Any) -> Mapping[str, Any]:
    """The fields of a result that can be one of a time limit. Any other is not parsed."""
    if not isinstance(result, str) or ("124" not in result and '"timeout"' not in result):
        return {}
    try:
        found = json.loads(result)
    except ValueError:
        return {}
    return found if isinstance(found, Mapping) else {}
