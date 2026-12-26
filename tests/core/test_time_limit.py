"""Which tool results say that the host ended a command at its time limit."""

from __future__ import annotations

import json
import unittest
from typing import Any

from swarm_board.core.time_limit import hit_time_limit

END = "[Command timed out after 180s]"


def ended(tool: str = "terminal", *, error_type: str | None = None, **result: Any) -> bool:
    return hit_time_limit(tool, json.dumps(result), error_type)


class TestTimeLimit(unittest.TestCase):
    def test_the_host_ends_a_command(self) -> None:
        self.assertTrue(ended(output=f"line 1\n{END}", exit_code=124, error=None))
        self.assertTrue(ended(output=END, exit_code=124, error=None))

    def test_the_host_ends_a_script(self) -> None:
        said = "Cell timed out after 300s; the session kernel was killed and its state was lost."
        self.assertTrue(ended("execute_code", status="timeout", output=f"\u23f0 {said}", error=said))

    def test_the_host_gives_up_on_the_call_itself(self) -> None:
        said = "Error executing tool 'terminal': timed out after 605.0s"
        self.assertTrue(hit_time_limit("terminal", said, "tool_timeout"))
        self.assertTrue(hit_time_limit("execute_code", said, "tool_timeout"))
        self.assertFalse(hit_time_limit("terminal", said, "tool_error"))

    def test_a_command_that_speaks_of_a_timeout_does_not_count(self) -> None:
        for output, code in (
            ("FAILED test_slow: TimeoutError: timed out", 1),
            (END, 0),  # it printed an old log
            (END, 1),
            ("", 124),  # its own `timeout 5 make`
            ("make: timed out", 124),
            (f"{END}\nmake: *** Error", 124),
            (f"the log says {END}", 124),
        ):
            with self.subTest(output=output, code=code):
                self.assertFalse(ended(output=output, exit_code=code, error=None))

    def test_a_script_that_speaks_of_a_timeout_does_not_count(self) -> None:
        self.assertFalse(ended("execute_code", status="error", error="TimeoutError: timed out", output=END))
        self.assertFalse(ended("execute_code", status="success", output='{"status": "timeout"}'))

    def test_a_host_that_cannot_be_reached_is_no_time_limit(self) -> None:
        self.assertFalse(ended(output="", exit_code=124, error="Command timed out after 180 seconds"))

    def test_another_tool_does_not_count(self) -> None:
        self.assertFalse(ended("web_extract", status="timeout"))
        self.assertFalse(ended("search_files", output=END, exit_code=124))
        self.assertFalse(hit_time_limit("web_extract", "", "tool_timeout"))

    def test_a_result_of_an_unknown_shape_does_not_count(self) -> None:
        for result in (None, 3, "", "timeout", "[124]", '{"exit_code": 124', {"exit_code": 124}):
            with self.subTest(result=result):
                self.assertFalse(hit_time_limit("terminal", result, None))
                self.assertFalse(hit_time_limit("execute_code", result, None))
        self.assertFalse(ended(output=None, exit_code=124))
        self.assertFalse(hit_time_limit(None, None, None))
