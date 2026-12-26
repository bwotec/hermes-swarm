"""The coordinator skill tells the Lead to @mention the producer in every review and QA brief."""

import unittest
from pathlib import Path

COORDINATOR_SKILL = Path(__file__).resolve().parents[2] / "skills" / "coordinator" / "SKILL.md"

PRODUCER_MENTION = (
    "- In dependent review and QA briefs, @mention the producer (`Review @coder-1`). In "
    "`groups`, each `lead` starts its listed checkers."
)


def _brief_rules() -> str:
    text = COORDINATOR_SKILL.read_text(encoding="utf-8")
    return text.split("## Write the contract\n", 1)[1].split("\n## ", 1)[0]


class ProducerMentionRuleTests(unittest.TestCase):
    def test_brief_rules_ask_for_the_producer_mention(self) -> None:
        self.assertIn(PRODUCER_MENTION, _brief_rules().splitlines())


if __name__ == "__main__":
    unittest.main()
