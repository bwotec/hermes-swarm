"""The coordinator skill's rule for attaching pictures to a Decision."""

from __future__ import annotations

import unittest

from tests.hermes.test_skills import MAX_SKILL_LINES
from tests.hermes.test_skills_acceptance_closeout import _SkillCase


class TestCoordinatorImages(_SkillCase):
    skill = "coordinator"

    def test_a_choice_about_a_look_comes_with_captioned_pictures(self) -> None:
        body = self.section("## Decisions for the operator")
        bullets = [
            line for line in body.splitlines() if line.startswith("- **Show what the choice looks like.**")
        ]
        self.assertEqual(len(bullets), 1, f"Expected one bullet in {self.where}")
        self.has_sentences(
            bullets[0],
            "When a choice is about a screen, attach `images: [{path, caption}]`, such as a before "
            "and an after: up to 4 PNG, JPEG or WebP files of at most 1 MiB each, by absolute path.",
            "Write in each caption what that image shows, because it is also the text "
            "for a reader who cannot see it.",
            "The files are copied when you ask, so never attach one that shows a secret or private data.",
            "A revision keeps the images unless you give new ones, which replace them all.",
        )

    def test_the_skill_stays_within_its_line_limit(self) -> None:
        self.assertLessEqual(len(self.text.splitlines()), MAX_SKILL_LINES)


if __name__ == "__main__":
    unittest.main()
