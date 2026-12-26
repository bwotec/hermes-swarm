"""The coordinator skill names the two forms of the status."""

from __future__ import annotations

import unittest
from pathlib import Path

SKILL = Path(__file__).resolve().parents[2] / "skills" / "coordinator" / "SKILL.md"
SENTENCE = (
    '`swarm_admin(action="status")` shows who is live or unresolved, `detail="full"` every row and setting.'
)


class TestTheTwoForms(unittest.TestCase):
    def test_the_section_of_the_run_names_both(self) -> None:
        body = SKILL.read_text(encoding="utf-8")
        section = body.split("## While the Swarm runs\n", 1)[1].split("\n## ", 1)[0]
        self.assertEqual(section.count(SENTENCE), 1)
        self.assertLessEqual(len(body.encode()), 21_000)


if __name__ == "__main__":
    unittest.main()
