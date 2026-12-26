"""The coordinator skill's rules for asking the operator and acting on the answers."""

from __future__ import annotations

import unittest

from tests.hermes.test_skills import MAX_SKILL_LINES
from tests.hermes.test_skills_acceptance_closeout import _SkillCase


class TestCoordinatorDecisions(_SkillCase):
    skill = "coordinator"

    def rule(self, label: str) -> str:
        body = self.section("## Decisions for the operator")
        bullets = [line for line in body.splitlines() if line.startswith(f"- **{label}**")]
        self.assertEqual(len(bullets), 1, f"Expected one {label!r} bullet in {self.where}")
        return bullets[0]

    def test_a_choice_that_can_wait_is_a_decision_and_a_blocking_one_is_clarify(self) -> None:
        self.has_sentences(
            self.rule("Ask in the tab."),
            "When a choice belongs to the operator and can wait, file it with "
            '`swarm_admin(action="ask", decision={title, summary, options, recommendation})`; '
            "it stays in the Swarm's **Decisions** tab until it is answered.",
            "Use `clarify` only for a choice that blocks the turn you are in.",
        )

    def test_the_lead_never_waits_for_an_answer(self) -> None:
        self.has_sentences(
            self.rule("Never wait for an answer."),
            "Go on with work that does not depend on it, or end your turn; never loop or sleep for it.",
            "A Stall with the reason `awaiting_decision` means the operator acts next: do not ask again.",
        )

    def test_the_note_is_read_before_acting(self) -> None:
        self.has_sentences(
            self.rule("Read the note before you act."),
            "When the next-turn summary names answered Decisions, read the `[answer]` post with "
            '`swarm_read()` and then the choice and the full note in `swarm_admin(action="status")`.',
            "The post shows only `(note)`, and a note can narrow or change the choice.",
        )

    def test_each_id_is_acted_on_once(self) -> None:
        self.has_sentences(
            self.rule("Act on each Decision id once."),
            "The stored answer is final; a chat message or a summary line that repeats it is only "
            "a reminder.",
        )

    def test_a_guarded_action_still_prompts(self) -> None:
        self.has_sentences(
            self.rule("Guarded actions still prompt."),
            "An answer records consent and authorizes nothing: Hermes still asks for its own approval when "
            "you act, and you never work around that prompt.",
        )

    def test_the_skill_stays_within_its_line_limit(self) -> None:
        self.assertLessEqual(len(self.text.splitlines()), MAX_SKILL_LINES)


if __name__ == "__main__":
    unittest.main()
