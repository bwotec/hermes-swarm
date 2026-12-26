"""Contract tests for coordinator skill guidance on ``auto`` Member models."""

from __future__ import annotations

import re
import unittest
from pathlib import Path

from tests.hermes.test_skills import MAX_SKILL_LINES

REPO_ROOT = Path(__file__).resolve().parents[2]
COORDINATOR_SKILL = REPO_ROOT / "skills" / "coordinator" / "SKILL.md"
START_HEADING = "## Start: one call, then one dispatch"


def _start_section() -> str:
    text = COORDINATOR_SKILL.read_text(encoding="utf-8")
    _, sep, after = text.partition(f"{START_HEADING}\n")
    if not sep:
        raise AssertionError(f"Missing {START_HEADING!r} in {COORDINATOR_SKILL}")
    return after.split("\n## ", 1)[0].strip()


def _numbered_steps(section: str) -> dict[int, str]:
    steps: dict[int, list[str]] = {}
    for line in section.splitlines():
        if match := re.match(r"^(\d+)\.\s+", line):
            steps[int(match.group(1))] = [line]
        elif steps:
            steps[next(reversed(steps))].append(line)
    return {num: "\n".join(lines).strip() for num, lines in steps.items()}


def _plain(text: str) -> str:
    return text.replace("**", "").lower()


class TestCoordinatorAutoMemberModelsSkill(unittest.TestCase):
    def setUp(self) -> None:
        self.text = COORDINATOR_SKILL.read_text(encoding="utf-8")
        self.section = _start_section()
        self.steps = _numbered_steps(self.section)

    def test_step1_fits_candidate_options_up_front_when_model_map_routes_are_offered(self) -> None:
        self.assertIn(
            "- In `swarm_admin` (`start`, `enlist`), `option` sets the job. Honor explicit operator "
            'routing. Fit `option` up front by name and description in `swarm_admin(action="routes")`: '
            "prefer a matching route (`model_map`: `routes` or `auto`), else a job from `jobs` (no "
            "route needed). Never give a Member a route meant for coordinating its own subagents.",
            self.steps[1],
        )
        step1 = _plain(self.steps[1])
        for phrase in (
            "`model_map`",
            "`routes`",
            "`auto`",
            "up front",
            "name and description",
            "explicit",
            "operator",
            "never give a member a route meant for coordinating its own subagents",
        ):
            self.assertIn(phrase, step1, f"Missing {phrase!r} in step 1")
        self.assertRegex(step1, r"fit[^.\n]*`option`")

    def test_step2_and_step3_cover_notes_warnings_and_first_wave_auto_routes_contract(self) -> None:
        step2 = _plain(self.steps[2])
        for field in ("`swarm_id`", "`directive`", "`brief_envelopes`", "`warnings`", "`notes`"):
            self.assertIn(field, step2, f"Missing {field!r} in step 2")

        step3 = _plain(self.steps[3])
        self.assertIn("resolve every warning and read every note before dispatch", step3)
        self.assertIn("in `routes`, or `auto` when `notes` says members are fitted to routes", step3)
        self.assertIn("use the fit from step 1. do not call `start` again.", step3)
        dispatch = self.text.split("## Keep Waves apart\n")[1].split("\n## ")[0]
        self.assertIn(
            "- In `delegate_task`, copy the envelope's `option`. If `null`, omit it; with "
            "`member_models: routes` you may instead use a configured route that fits the job. Never "
            "claim which model ran.",
            dispatch.splitlines(),
        )

    def test_later_waves_enlist_covers_notes_and_auto_route_fitting(self) -> None:
        waves = (COORDINATOR_SKILL.parent / "references/later-waves.md").read_text(encoding="utf-8")
        later = next(
            (para for para in waves.splitlines() if para.startswith("Later Waves:")),
            "",
        )
        self.assertTrue(later, "Missing 'Later Waves:' paragraph in later-waves.md")
        plain = _plain(later)
        for phrase in (
            'action="enlist"',
            "`option`",
            "`routes`",
            "`notes`",
            "members are fitted to",
            "`warnings`",
            "read every warning and note",
        ):
            self.assertIn(phrase, plain, f"Missing {phrase!r} in Later Waves paragraph")
        self.assertIn(
            'Later Waves: before `swarm_admin(action="enlist", members=[...])`, follow the checklist '
            "below. Give each Member a `brief` and fit its `option` as at `start`. In `routes` or when "
            "`notes` says Members are fitted to routes, prefer a matching route over a job without one. "
            "After `enlist`, read every warning and note in `warnings` and `notes`, resolve warnings, "
            "then dispatch from the new envelopes as in the first Wave.",
            later,
        )
        self.assertIn(
            'Use `swarm_admin(action="routes")` to compare `routes` with `jobs` that need no route. '
            "With `member`, look for a suggested route. Free quota is unknown. After `start` or "
            "`enlist`, `notes` lists the jobs without a route of their own and says what they run on. "
            "The job stays the same.",
            waves,
        )

    def test_preserves_line_budget_naming_split_post_verifier_and_4096_guidance(self) -> None:
        lines = self.text.splitlines()
        self.assertLessEqual(len(lines), MAX_SKILL_LINES)
        lower = self.text.lower()
        for banned in ("antigravity", "sidecar", "google"):
            self.assertNotIn(banned, lower)
        self.assertIn("Swarm Board:", self.text)
        self.assertIn("4096 bytes", self.text)
        self.assertIn("[checkpoint]", self.text)
        self.assertIn("swarm-board:verifier", self.text)


if __name__ == "__main__":
    unittest.main()
