"""What turns off a setting that is on by default."""

from __future__ import annotations

import unittest
from typing import Any

from swarm_board.core.settings import on_by_default

OFF: tuple[Any, ...] = (
    *(False, 0, 0.0),
    *("false", "off", "no", "0"),
    *("False", "FALSE", "Off", "OFF", "No", "NO"),
    *(" off ", "\tno\n", " 0 ", "  False"),
)
ON: tuple[Any, ...] = (
    *(None, True, 1, -1, 0.5),
    *("true", "on", "yes", "1", "", "  ", "offline", "none", "null", "n", "o ff", "00"),
    *([], {}, ["off"], {"off": False}, b"off"),
)


class TestOnByDefault(unittest.TestCase):
    def test_a_value_that_says_off_turns_it_off(self) -> None:
        for value in OFF:
            with self.subTest(value=value):
                self.assertIs(on_by_default(value), False)

    def test_every_other_value_leaves_it_on(self) -> None:
        for value in ON:
            with self.subTest(value=value):
                self.assertIs(on_by_default(value), True)


if __name__ == "__main__":
    unittest.main()
