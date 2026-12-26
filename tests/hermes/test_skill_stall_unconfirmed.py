"""Acceptance tests for coordinator skill Stall unconfirmed-Run guidance."""

from __future__ import annotations

import unittest

from tests.hermes.test_skills import MAX_SKILL_LINES
from tests.hermes.test_skills_acceptance_closeout import read_skill, section_body

MAX_STALL_BULLET_WORDS = 91


class TestCoordinatorSkillStallUnconfirmed(unittest.TestCase):
    def setUp(self) -> None:
        self.text = read_skill("coordinator")

    def stall_bullet(self) -> str:
        body = section_body(self.text, "## While the Swarm runs")
        bullets = [line for line in body.splitlines() if line.startswith("- ") and "**Stall**" in line]
        self.assertEqual(len(bullets), 1, f"Expected one Stall bullet; found {bullets!r}")
        return bullets[0]

    def test_stall_bullet_documents_unconfirmed_run_and_stays_concise(self) -> None:
        bullet = self.stall_bullet()
        self.assertIn(
            "- The next-turn summary (`needs you` or `needs attention`) flags Stalls or unread "
            "Mentions for you or stopped Members.",
            bullet,
        )
        for phrase in (
            "run_unconfirmed",
            "unconfirmed",
            "open but silent",
            "does not hold a Stall back",
            "no Member running",
            "stall_minutes",
            "does not mark posts as read",
        ):
            self.assertIn(phrase, bullet)
        self.assertLessEqual(len(bullet.split()), MAX_STALL_BULLET_WORDS)

    def test_coordinator_skill_stays_within_line_limit(self) -> None:
        self.assertLessEqual(len(self.text.splitlines()), MAX_SKILL_LINES)


if __name__ == "__main__":
    unittest.main()
