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
OWNED_SECTIONS = ("Pick the right tool first", "Size the Waves", "Write the contract", START_SECTION)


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
        self._has(body, "at most `max_live_members` members per swarm (default 20)")
        self._has(body, "runnable smoke target", "owns")
        self._has(body, "scout", "split", "tell", "change nothing", "concurrency", "nesting depth")
        self._has(body, "unless `next_step` names another member to do it")

    def test_size_verification_by_risk_not_headcount(self) -> None:
        body = _h2_sections(COORDINATOR_SKILL)["Size the Waves"]
        self._has(body, "risk", "coupling", "not headcount")
        self.assertNotIn("3 or more", _plain(body))
        self.assertNotIn("while the swarm runs", _plain(body))

    def test_start_step1_plan_upkeep_and_refusal(self) -> None:
        step1 = _numbered_steps(_h2_sections(COORDINATOR_SKILL)[START_SECTION])[1]
        self._has(step1, "`option` sets the job", "live progress", "refuses")
        self._has(step1, "`goal`", '"threads"', '"tasks"', '"title"', '"owner"')
        self._has(step1, "docs/plan-shape.md")
        self.assertIn(
            "   - Start with a meaningful **Plan**, threads by outcome, not by Member or stage. Keep "
            "one verified list in one thread, one task per slice. Keep job or window labels short: "
            "`plan` gives the word counts.",
            step1.splitlines(),
        )
        self.assertIn(
            "   - Set each task's `owner` to one exact Member name (no `@`) or a list if all must "
            "deliver. The plugin derives states and refuses live progress fields in the **Plan** "
            "(`docs/plan-shape.md`).",
            step1.splitlines(),
        )
        self.assertIn(
            "   - In a threaded Plan each worker must own a task or `start` refuses the Wave. Verifiers "
            "and scouts need no thread. Revise only for goal, stage, roster or ownership changes. Keep "
            "acceptance in posts and checks.",
            step1.splitlines(),
        )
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
        self.assertIn(
            "   - **Kickoff.** State the goal. Put the `directive` line unchanged on its own "
            "line in exactly two replies: your first reply after `start`, before dispatching "
            "or waiting on Members, and the closing summary after `close`.\n"
            "   - Never put it in progress replies, even in the same turn\u2019s status line after "
            "dispatch. With the pane enabled, Hermes Desktop shows the link `Open the Swarm "
            "UI`.",
            steps[2],
        )
        self.assertIn(
            "5. Ask each Member to load `swarm-board:worker` first via `skill_view`, or "
            "`swarm-board:verifier` for verifiers. For a sub-coordinator, add only “Follow your "
            "Board brief.” Subagents do not inherit your skills. The header covers the essentials "
            "if loading fails.",
            steps[5].splitlines(),
        )
        self._has(steps[5], "subagents do not inherit your skills")

    def test_start_step4_six_contract_items(self) -> None:
        body = _h2_sections(COORDINATOR_SKILL)["Write the contract"]
        labels = ["Outcome", "Scope", "Inputs", "Artifact", "Next owner", "Stop condition"]
        self.assertEqual(_bold_bullets(body), labels)
        self._has(body, "members cannot read the plan with their tools", "owned", "forbidden")
        self._has(body, "earliest safe start", "check")

    def test_start_step4_board_post_before_dispatch(self) -> None:
        sections = _h2_sections(COORDINATOR_SKILL)
        self._has(sections["Write the contract"], "board-safe", "secrets", "private instructions")
        self._has(
            _numbered_steps(sections[START_SECTION])[4], "every member needs a `brief`", "before dispatch"
        )
        self._has(sections["Keep Waves apart"], "call `delegate_task`")
        self.assertLess(list(sections).index(START_SECTION), list(sections).index("Keep Waves apart"))

    def test_start_step4_marker_and_honest_routes(self) -> None:
        sections = _h2_sections(COORDINATOR_SKILL)
        body = sections["Keep Waves apart"]
        self.assertIn(
            "- Call `delegate_task` once per Wave, one task per Member except those `next_step` "
            "assigns to others. Begin each `goal` with that Member's unchanged `header`, then its"
            " task.",
            body.splitlines(),
        )
        self._has(sections[START_SECTION], "explicit operator routing")
        self._has(
            body,
            "in `delegate_task`, copy the envelope's `option`",
            "if `null`, omit it; with `member_models: routes` you may instead use a configured route "
            "that fits the job. never claim which model ran",
        )
        self.assertNotIn("ignore `option_hint`", _plain(body))

    def test_start_step4_enlist_before_naming(self) -> None:
        body = _h2_sections(COORDINATOR_SKILL)["Write the contract"]
        self.assertRegex(
            _plain(body),
            r"\n- put every member a brief or post names on the roster first",
            "Put every named Member on the roster before naming it in a brief or post",
        )
        self._has(body, "same `start` or `enlist` call")
        self.assertIn("An unknown name refuses the whole call; put text like `@x` in backticks.", body)

    def test_start_step4_enlisting_is_not_dispatching(self) -> None:
        sections = _h2_sections(COORDINATOR_SKILL)
        body = sections["Write the contract"]
        self.assertIn(
            "enlist a producer and its checkers in one call. enlisting is not dispatching: send "
            "each later wave in its own `delegate_task` call even if `next_step` says to send "
            "all.",
            _plain(body),
            "Enlist a later Wave's Member early but dispatch it in its own later call",
        )
        self._has(sections["Size the Waves"], "count stopped members until killed")
        self._has(sections["Keep Waves apart"], "dispatch verifiers you lead in a new call")

    def test_later_waves_cite_earlier_posts(self) -> None:
        later = _h2_sections(COORDINATOR_SKILL.parent / "references/later-waves.md")["Enlist"]
        self.assertIn(
            "for a member not known at the start, cite in its brief the earlier posts it needs as `#seq`: "
            "no earlier post mentions it.",
            _plain(later),
            "Cite earlier posts by `#seq` in the brief of a Member not known at the start",
        )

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
        self.assertEqual(
            list(sections),
            [
                "When invoked",
                "Pick the right tool first",
                "Rules",
                "Size the Waves",
                "Before you start",
                "Write the contract",
                START_SECTION,
                "Keep Waves apart",
                "While the Swarm runs",
                "Check deliveries",
                "Resume, retire, close",
            ],
        )
        body = sections["While the Swarm runs"]
        self.assertIn("- **Status on request.** Verified, blocked, next.", body.splitlines())
        self.assertIn(
            "- Answer checkpoint ambiguities now. Ask once for real scope, permission or "
            "correctness blockers. Show proof, impact on existing work, options and a "
            "recommendation. Report verified parts and gaps separately. Leave unresolved "
            "choices open unless the operator stops.",
            body.splitlines(),
        )
        self._has(body, "once", "options", "recommendation", "independent authorized work")
        self._has(sections["Resume, retire, close"], "final message", "delivered", "checks", "risks", "owed")
        self.assertNotIn("pause", _plain(body))

    def test_directive_line_goes_in_first_reply_after_start_and_closing_summary(self) -> None:
        sections = _h2_sections(COORDINATOR_SKILL)
        step2 = _numbered_steps(sections[START_SECTION])[2]
        self._has(
            step2,
            "first reply after `start`",
            "unchanged on its own line",
            "before dispatching or waiting on members",
            "exactly two replies",
            "closing summary after `close`",
            "never put it in progress replies",
            "`open the swarm ui`",
        )
        self._has(step2, "kickoff", "state the goal", "even in the same turn")
        self._has(sections["Resume, retire, close"], "final message. repeat the `directive` as at kickoff")


if __name__ == "__main__":
    unittest.main()
