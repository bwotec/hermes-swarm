"""Contract tests for coordinator verifier-resume reads and final-answer totals."""

from __future__ import annotations

import re
import unittest

from tests.hermes.test_skills_acceptance_closeout import read_skill, section_body


def _unique_bullet(section: str, label: str, needle: str) -> str:
    bullets = [line for line in section.splitlines() if line.startswith("- ") and needle in line]
    if len(bullets) != 1:
        raise AssertionError(f"Expected one bullet matching {label!r}; found {bullets!r}")
    return bullets[0]


class TestCoordinatorVerifierResumeAndTotals(unittest.TestCase):
    """AC 2: coordinator skill requires Board drain + status before verifier resume and table totals."""

    def _verifier_resume_rule(self) -> str:
        keep_waves_apart = section_body(read_skill("coordinator"), "## Keep Waves apart")
        match = re.search(
            r"before\s+`?continue`?\s+on\s+a\s+`?verifier`?[^.\n]*",
            keep_waves_apart,
            re.IGNORECASE,
        )
        self.assertIsNotNone(
            match,
            "Expected a verifier-resume rule ('Before `continue` on a verifier, ...') in ## Keep Waves apart",
        )
        assert match is not None
        return match.group(0)

    def test_verifier_resume_requires_board_drain_status_and_cited_deliveries(self) -> None:
        rule = self._verifier_resume_rule()
        lower = rule.lower()

        self.assertRegex(lower, r"\b(?:drain|read)\s+the\s+board\b")
        self.assertIn("`swarm_read()`", rule)
        self.assertRegex(lower, r"`?swarm_read\(\)`?[^;.\n]*until\s+`?has_more`?\s+is\s+`?false`?")
        self.assertIn('`swarm_admin(action="status")`', rule)
        self.assertRegex(
            lower,
            r"\bcites?\b[^.\n]*`?continue`?\s+message[^.\n]*\bdelivery\s+posts\b[^.\n]*\bread\b",
        )
        self.assertRegex(lower, r"\bevery\s+cited\s+part\b")

        read_pos = lower.index("swarm_read()")
        status_pos = lower.index('swarm_admin(action="status")')
        cite_match = re.search(r"\bcites?\b", lower)
        self.assertIsNotNone(cite_match)
        assert cite_match is not None
        self.assertLess(read_pos, cite_match.start(), "Board drain must precede citing deliveries")
        self.assertLess(status_pos, cite_match.start(), "Status check must precede citing deliveries")

    def test_verifier_resume_reads_cited_post_missing_from_drain_by_number(self) -> None:
        rule = self._verifier_resume_rule()
        lower = rule.lower()

        self.assertRegex(
            lower,
            r"\bif\b[^;.\n]*\bdelivery\s+cites\s+a\s+post\b[^;.\n]*\bdrain\s+did\s+not\s+return\b",
        )
        self.assertRegex(
            lower,
            r"\bdrain\s+did\s+not\s+return\b[^;.\n]*"
            r"\bread\s+it\s+by\s+its\s+number\b[^;.\n]*\bbefore\s+`?\bcontinue\b`?",
        )

    def test_final_answer_totals_come_from_joined_table_once(self) -> None:
        operator_section = section_body(read_skill("coordinator"), "## Talking to the operator")
        bullet = _unique_bullet(operator_section, "Final message", "**Final message.**")
        lower = bullet.lower()

        self.assertRegex(
            lower,
            r"\btotals\s+and\s+counts\b[^.\n]*\bfinal\s+answer\b"
            r"|\bfinal\s+answer\b[^.\n]*\btotals\s+and\s+counts\b",
        )
        self.assertRegex(lower, r"\bcomput(?:e|ed)\b[^.\n]*\bjoined\s+table\b[^.\n]*\bshows\b")
        self.assertRegex(lower, r"\bnever\b[^.;\n]*\brestat(?:e|ed)\b[^.;\n]*\bfrom\s+memory\b")
        self.assertRegex(lower, r"\bwhen\b[^.;\n]*\btotals\b[^.;\n]*\bgiv(?:e|es)\s+them\s+once\b")
        self.assertRegex(lower, r"\bone\s+place\b")


if __name__ == "__main__":
    unittest.main()
