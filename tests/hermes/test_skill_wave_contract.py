"""Contract tests for Coordinator Wave briefs, Plan upkeep, and operator voice."""

from __future__ import annotations

import json
import re
import unittest
from contextlib import suppress
from pathlib import Path

from swarm_board.core.models import FORBIDDEN_PLAN_KEYS, validate_plan

REPO_ROOT = Path(__file__).resolve().parents[2]
COORDINATOR_SKILL = REPO_ROOT / "skills" / "coordinator" / "SKILL.md"
PLAN_SHAPE_DOC = REPO_ROOT / "docs" / "plan-shape.md"

START_SECTION = "Start: one call, then one dispatch"
OWNED_SECTIONS = ("Pick the right tool first", "Size the Waves", START_SECTION, "Talking to the operator")


def _h2_sections(path: Path) -> dict[str, str]:
    sections: dict[str, list[str]] = {}
    in_fence = False
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.strip().startswith("```"):
            in_fence = not in_fence
        elif not in_fence and line.startswith("## "):
            sections[line[3:].strip()] = []
            continue
        if sections:
            sections[next(reversed(sections))].append(line.rstrip())
    return {heading: "\n".join(lines).strip() for heading, lines in sections.items()}


def _numbered_steps(section: str) -> dict[int, str]:
    steps: dict[int, list[str]] = {}
    for line in section.splitlines():
        if match := re.match(r"^(\d+)\.\s+", line):
            steps[int(match.group(1))] = [line]
        elif steps:
            steps[next(reversed(steps))].append(line)
    return {num: "\n".join(lines).strip() for num, lines in steps.items()}


def _bold_bullets(text: str) -> list[str]:
    return [m.group(1).rstrip(".:") for m in re.finditer(r"(?m)^\s*-\s+\*\*([^*]+)\*\*", text)]


def _plain(text: str) -> str:
    return text.replace("**", "").lower()


class TestCoordinatorWaveContract(unittest.TestCase):
    def _has(self, text: str, *phrases: str) -> None:
        plain = _plain(text)
        self.assertEqual([p for p in phrases if p not in plain], [])

    def test_pick_the_right_tool(self) -> None:
        body = _h2_sections(COORDINATOR_SKILL)["Pick the right tool first"]
        self._has(body, "parallel subtasks that never need each other's output", "one writer", "handoff")
        self._has(body, "a cron job is for work that must outlive the session")
        self._has(body, "two or more members must hand work to each other")

    def test_size_orders_wave_and_capacity(self) -> None:
        body = _h2_sections(COORDINATOR_SKILL)["Size the Waves"]
        self._has(body, "count the deliverables that can start independently", "critical path", "first")
        self._has(body, "at most `max_live_members` members per swarm (default 8)")
        self._has(body, "runnable smoke target", "owns")
        self._has(body, "scout", "split", "tell", "change nothing", "concurrency", "nesting depth")
        self._has(body, "direct children")

    def test_size_verification_by_risk_not_headcount(self) -> None:
        body = _h2_sections(COORDINATOR_SKILL)["Size the Waves"]
        self._has(body, "risk", "coupling", "not headcount")
        self.assertNotIn("3 or more", _plain(body))
        self.assertNotIn("while the swarm runs", _plain(body))

    def test_start_step1_plan_upkeep_and_refusal(self) -> None:
        step1 = _numbered_steps(_h2_sections(COORDINATOR_SKILL)[START_SECTION])[1]
        self._has(step1, "`option` is the `delegate_task` route you want for it", "live progress", "refuses")
        self._has(step1, "the plan holds the goal, per-member task labels and work threads")
        self._has(step1, "docs/plan-shape.md")
        doc = _h2_sections(PLAN_SHAPE_DOC)
        heads = list(doc)
        i, j = heads.index("Optional structured shape"), heads.index("Ownership and derived state")
        self.assertEqual(heads[i + 1 : j], ["Plan upkeep"])
        for text in (step1, doc["Plan upkeep"]):
            self._has(text, "meaningful", "start", "by outcome, not by member", "revise", "goal")
            self._has(text, "roster", "ownership", "acceptance", "posts", "checks")
            self.assertIsNotNone(re.search(r"\bchanges?\b", text, re.IGNORECASE))
            self.assertNotIn("unchanged", _plain(text))

    def test_start_step2_and_step5_preserve_base_conditions(self) -> None:
        steps = _numbered_steps(_h2_sections(COORDINATOR_SKILL)[START_SECTION])
        self._has(
            steps[2],
            "put the `directive` line, unchanged and on a line of its own, in exactly two replies: "
            "your first reply after `start`, before dispatching or waiting on members, "
            "and the closing summary after `close`. never put it in progress replies. "
            "with this plugin's desktop pane enabled, hermes desktop shows it as a link, "
            "`open the swarm ui`, that opens the swarm board.",
        )
        self._has(steps[5], "subagents do not inherit your skills")

    def test_start_step4_six_contract_items(self) -> None:
        body = _numbered_steps(_h2_sections(COORDINATOR_SKILL)[START_SECTION])[4]
        labels = ["Outcome", "Scope", "Inputs", "Artifact", "Next owner", "Stop condition"]
        self.assertEqual(_bold_bullets(body), labels)
        self._has(body, "members cannot read the plan with their tools", "owned", "forbidden")
        self._has(body, "earliest safe start", "check")

    def test_start_step4_board_post_before_dispatch(self) -> None:
        body = _numbered_steps(_h2_sections(COORDINATOR_SKILL)[START_SECTION])[4]
        self._has(body, "swarm_post", "board-safe", "secrets", "private instructions", "call `delegate_task`")
        lower = body.lower()
        bullets = [m.end() for m in re.finditer(r"(?m)^\s*-\s+", lower)]
        self.assertTrue(bullets)
        post_pos = lower.index("swarm_post")
        self.assertIn("\n\n", lower[bullets[-1] : post_pos])
        self.assertLess(post_pos, lower.index("call `delegate_task`"))

    def test_start_step4_marker_and_honest_routes(self) -> None:
        body = _numbered_steps(_h2_sections(COORDINATOR_SKILL)[START_SECTION])[4]
        marker = (
            "the `[swarm:<id> member:<name>]` marker must stay in the `goal`: "
            "it binds the subagent to its member slot when it starts."
        )
        self._has(body, marker, "each task's `option` exactly as the member's envelope", "explicit routing")
        self._has(body, "never claim which model ran")
        self.assertNotIn("ignore `option_hint`", _plain(body))

    def test_start_step4_enlist_before_naming(self) -> None:
        body = _numbered_steps(_h2_sections(COORDINATOR_SKILL)[START_SECTION])[4]
        self._has(body, "every member a brief or post names", "on the roster first")
        self._has(body, "same `start` or `enlist` call", "not stored", "does not restore it")

    def test_start_step4_enlisting_is_not_dispatching(self) -> None:
        sections = _h2_sections(COORDINATOR_SKILL)
        body = _numbered_steps(sections[START_SECTION])[4]
        self._has(body, "enlisting is not dispatching", "later wave", "its own later `delegate_task` call")
        self._has(sections["Size the Waves"], "every other member counts until you kill it")
        self._has(sections["Keep Waves apart"], "dispatch verifiers in a new call")

    def test_later_waves_cite_earlier_posts(self) -> None:
        section = _h2_sections(COORDINATOR_SKILL)[START_SECTION]
        later = next(p for p in section.split("\n\n") if p.startswith("Later Waves:"))
        self._has(later, "not known at the start", "earlier posts", "`#seq`", "no earlier post mentions it")

    def test_plan_advice_forbids_status_keys(self) -> None:
        sections, decoder, validated = _h2_sections(COORDINATOR_SKILL), json.JSONDecoder(), 0
        for heading in OWNED_SECTIONS:
            self.assertIn(heading, sections)
            body = sections[heading]
            for key in sorted(FORBIDDEN_PLAN_KEYS):
                self.assertNotIn(f"`{key}`", body.lower(), f"## {heading} names `{key}`")
            objs = [json.loads(m.group(1)) for m in re.finditer(r"```json\s*(.*?)```", body, re.S | re.I)]
            for match in re.finditer(r'\{\s*"', body):
                with suppress(json.JSONDecodeError):
                    objs.append(decoder.raw_decode(body, match.start())[0])
            for obj in [o for o in objs if isinstance(o, dict)]:
                validate_plan(obj)
                validated += 1
        self.assertGreater(validated, 0)

    def test_operator_section(self) -> None:
        sections = _h2_sections(COORDINATOR_SKILL)
        heads = list(sections)
        idx = heads.index(START_SECTION)
        self.assertEqual(heads[idx : idx + 3], [START_SECTION, "Talking to the operator", "Keep Waves apart"])
        body = sections["Talking to the operator"]
        self.assertEqual(_bold_bullets(body), ["Kickoff", "Status on request", "Decisions", "Final message"])
        self._has(body, "directive", "verified", "blocked", "next", "once", "options", "recommendation")
        self._has(body, "independent", "authorized", "continues", "delivered", "checked", "risks", "owed")
        self.assertNotIn("pause", _plain(body))

    def test_directive_line_goes_in_first_reply_after_start_and_closing_summary(self) -> None:
        sections = _h2_sections(COORDINATOR_SKILL)
        step2 = _numbered_steps(sections[START_SECTION])[2]
        self._has(
            step2,
            "first reply after `start`",
            "unchanged and on a line of its own",
            "before dispatching or waiting on members",
            "exactly two replies",
            "closing summary after `close`",
            "never put it in progress replies",
            "`open the swarm ui`",
        )
        operator_lines = sections["Talking to the operator"].splitlines()
        kickoff = next((line for line in operator_lines if "**Kickoff.**" in line), "")
        final_msg = next((line for line in operator_lines if "**Final message.**" in line), "")
        self.assertTrue(kickoff, "Missing Kickoff bullet in Talking to the operator")
        self.assertTrue(final_msg, "Missing Final message bullet in Talking to the operator")
        self._has(
            kickoff,
            "first reply after `start`",
            "before dispatching or waiting on members",
            "`directive`",
            "unchanged",
            "line of its own",
            "never put it in progress replies",
        )
        self._has(final_msg, "`directive`", "again", "line of its own", "closing summary after `close`")


if __name__ == "__main__":
    unittest.main()
