"""Embedded skills seam: ``swarm-board:coordinator``, ``:worker`` and ``:verifier`` registered
through ``register(FakePluginContext)`` and loadable from the repository's ``skills/`` folder."""

from __future__ import annotations

import re
import tempfile
import unittest
from pathlib import Path

from swarm_board import register
from swarm_board.hermes.skills import skill_specs
from tests.hermes.fake_ctx import FakePluginContext

REPO_ROOT = Path(__file__).resolve().parents[2]
SKILLS = ("coordinator", "worker", "verifier")
SWARM_SKILL_PATH = REPO_ROOT / "skills" / "swarm" / "SKILL.md"
MAX_SKILL_LINES = 120  # concise: an agent reads the whole file before acting


def frontmatter(text: str) -> dict[str, str]:
    match = re.match(r"---\n(.*?)\n---\n", text, re.DOTALL)
    if match is None:
        raise AssertionError("SKILL.md has no YAML frontmatter")
    pairs = (line.partition(":") for line in match.group(1).splitlines())
    return {key.strip(): value.strip().strip('"') for key, _, value in pairs}


class TestSkills(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-skills-", dir="/var/tmp")
        self.root = Path(self._tmpdir.name)
        self.ctx = FakePluginContext(db_path=self.root / "swarm.db")
        register(self.ctx)

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def test_registers_the_three_skills_from_the_repository(self) -> None:
        self.assertEqual(set(self.ctx.skills), set(SKILLS))
        for name in SKILLS:
            skill = self.ctx.skills[name]
            self.assertEqual(skill.path.resolve(), REPO_ROOT / "skills" / name / "SKILL.md")
        self.assertEqual(list(self.root.iterdir()), [])

    def test_each_skill_loads_with_matching_frontmatter_and_stays_concise(self) -> None:
        for name in SKILLS:
            skill = self.ctx.skills[name]
            text = skill.path.read_text(encoding="utf-8")
            meta = frontmatter(text)
            self.assertEqual(meta["name"], name)
            self.assertTrue(skill.description)
            self.assertEqual(meta["description"], skill.description, name)
            self.assertLessEqual(len(text.splitlines()), MAX_SKILL_LINES, name)

    def test_skills_carry_no_third_party_identifiers(self) -> None:
        paths = [(name, self.ctx.skills[name].path) for name in SKILLS]
        if SWARM_SKILL_PATH.is_file():
            paths.append(("swarm", SWARM_SKILL_PATH))
        for name, path in paths:
            text = path.read_text(encoding="utf-8").lower()
            for banned in ("antigravity", "sidecar", "google"):
                self.assertNotIn(banned, text, name)

    def test_swarm_router_skill_is_unregistered_and_routes_to_coordinator(self) -> None:
        self.assertNotIn("swarm", self.ctx.skills)
        self.assertNotIn("swarm", {name for name, _, _ in skill_specs()})
        self.assertTrue(SWARM_SKILL_PATH.is_file(), f"Missing {SWARM_SKILL_PATH}")
        text = SWARM_SKILL_PATH.read_text(encoding="utf-8")
        meta = frontmatter(text)
        self.assertEqual(meta["name"], "swarm")
        self.assertTrue(meta.get("description"))
        self.assertLessEqual(len(text.splitlines()), MAX_SKILL_LINES, "swarm")
        lower = text.lower()
        for banned in ("antigravity", "sidecar", "google"):
            self.assertNotIn(banned, lower, "swarm")
        self.assertIn("skill_view", lower)
        self.assertIn("swarm-board:coordinator", lower)
        self.assertIn("goal as typed", lower)
        self.assertIn("when no text arrives", lower)
        self.assertIn("`/swarm <goal>`", lower)
        self.assertIn("start nothing", lower)
        self.assertIn("swarm_admin", lower)
        self.assertIn(
            'hermes -p <profile> plugins install bwotec/hermes-swarm --ref "${sha:?}" --enable', lower
        )
        self.assertIn("release tag lookup", lower)
        self.assertNotIn("<source>", lower)
        self.assertNotIn("<sha>", lower)
        self.assertIn("hermes -p <profile> plugins enable swarm-board", lower)
        self.assertNotIn("hermes plugins install", lower)
        self.assertNotIn("hermes plugins enable", lower)
        self.assertIn("stop and tell", lower)
        self.assertIn("do not run these commands", lower)
        self.assertIn("active hermes profile", lower)
        self.assertIn("-p default", lower)
        self.assertIn("hermes_home", lower)
        self.assertIn("together with `-p <profile>`", lower)
        self.assertNotIn("or use the chat's exported `hermes_home`", lower)
        self.assertIn("and enable the package in hermes desktop when using desktop", lower)
        self.assertIn("explicit request to start a swarm", lower)
        self.assertIn("pick the right tool first", lower)
        self.assertIn("single task solo", lower)

    def test_swarm_router_skill_places_directive_line_in_first_reply_after_start(self) -> None:
        text = SWARM_SKILL_PATH.read_text(encoding="utf-8")
        _, sep, after = text.partition("## Rules\n")
        self.assertTrue(sep, "Missing '## Rules' section in skills/swarm/SKILL.md")
        rules_section = after.split("\n## ", 1)[0]
        numbered_rules = re.findall(r"(?m)^\d+\.\s+.*", rules_section)
        self.assertEqual(len(numbered_rules), 5, numbered_rules)
        directive_rule = numbered_rules[3].replace("**", "").lower()
        for phrase in (
            "`directive`",
            "first reply after `start`",
            "unchanged",
            "line of its own",
            "before dispatching or waiting on members",
            "exactly two replies",
            "closing summary after `close`",
            "never put it in progress replies",
        ):
            self.assertIn(phrase, directive_rule, f"Missing {phrase!r} in rule 4: {numbered_rules[3]!r}")

    def test_coordinator_skill_accepts_bare_goal_and_handles_empty_invocation(self) -> None:
        text = self.ctx.skills["coordinator"].path.read_text(encoding="utf-8")
        lower = text.lower()
        self.assertIn("## when invoked", lower)
        section = lower.split("## when invoked\n", 1)[1].split("\n## ", 1)[0]
        self.assertIn("goal as typed", section)
        self.assertIn("start the swarm from it", section)
        self.assertIn("when no text arrives", section)
        self.assertIn("`/swarm <goal>`", section)
        self.assertIn("start nothing", section)
        self.assertNotIn("/swarm close", lower)

    def test_enlistment_preserves_wave_order_and_dispatch_ownership(self) -> None:
        text = (REPO_ROOT / "skills/coordinator/SKILL.md").read_text(encoding="utf-8")
        enlist = text.index(
            "Enlist a producer and its checkers in one call. Enlisting is not dispatching: send "
            "each later Wave in its own `delegate_task` call even if `next_step` says to send "
            "all."
        )
        review = text.index(
            "For dependent review, dispatch verifiers you lead in a new call after delivery. An "
            "independent first pass alongside producers needs `continue` and a brief that "
            "mentions no producer."
        )
        dispatch = text.index(
            "Call `delegate_task` once per Wave, one task per Member except those `next_step` "
            "assigns to others."
        )
        self.assertLess(enlist, review)
        self.assertLess(review, dispatch)

    def test_managed_member_instructions(self) -> None:
        text = (REPO_ROOT / "skills/coordinator/SKILL.md").read_text(encoding="utf-8")
        self.assertIn(
            "Before `continue` on a verifier you lead, drain the Board (`swarm_read()`, then each"
            ' `next` given) and call `swarm_admin(action="status")`.',
            text,
        )
        self.assertIn(
            "After a restart, resume interrupted Members only if no manager above them was "
            "interrupted. **Resume a stopped Member** via "
            '`delegate_task(action="continue", subagent_id=..., message=...)`. Get the id from '
            "the `stopped` roster row or resume hint. For unconfirmed Runs follow the check "
            "above.",
            text,
        )
        self.assertIn(
            "`continue` keeps the slot, conversation and manager. A new dispatch by you makes you"
            " its manager.",
            text,
        )
        self.assertIn(
            "Make each `stop_call` under `still_running` in the `close` reply.",
            text,
        )
        self.assertIn(
            "Begin each `goal` with that Member's unchanged `header`, then its task.",
            text,
        )
        self.assertIn(
            "Act on inline results now. After a background dispatch end your turn: results arrive"
            " in a new message.",
            text,
        )
        text = (REPO_ROOT / "skills/worker/SKILL.md").read_text(encoding="utf-8")
        self.assertIn(
            "You are a **Member** of a **Swarm**, dispatched by the **Lead** or another Member "
            "assigned to lead you.",
            text,
        )
        self.assertIn(
            "**Finish:** read the Board until an answer has neither `next` nor `calls_you`, "
            "answer what is addressed to you, then post `[done]` as your last post unless "
            "`lane.next_step` requires more work. Say what changed and where. For code, name the "
            "delivery commit or worktree. For research, give exact rows and source URLs in a "
            "compact post, cited posts or an approved artifact. Cite the posts you settled: "
            '`swarm_post(text="[done] parser in src/parse.rs (commit a1b2c3d), 14 tests pass. '
            'Answers #12, #15. @coordinator ready for review")`.',
            text,
        )
        self.assertIn(
            "If the reply to `[done]` has no `lane`, end your turn. Otherwise follow "
            "`lane.next_step`. Send all required `lane.next_calls` before repairing anything. "
            "When asked to repair, fix the defects in this Run and repeat step 5 with the new "
            "revision. End your turn when instructed.",
            text,
        )
        self.assertIn(
            'The Lead or your manager may resume you with `delegate_task(action="continue")` in '
            "the same slot. Read the Board first. If you only run checks on your earlier `[done]`"
            " through `lane.next_calls`, do not repost it. After fixes, repeat step 5 with the "
            "new revision and the defect posts you resolved, then follow step 6.",
            text,
        )
        self.assertLess(text.index("Send all required"), text.index("When asked to repair"))
        text = (REPO_ROOT / "skills/verifier/SKILL.md").read_text(encoding="utf-8")
        self.assertIn(
            "Judge against your brief even if the producer started you. Tell `@coordinator` if "
            "anyone asks for a particular verdict. Only after comparison: post `[done]` with your"
            " verdict, mentioning `@coordinator` (the Lead): one verdict per producer.",
            text,
        )
        self.assertIn(
            "Do not wait for fixes: a producer that started you can repair in the same Run. If "
            "resumed to recheck after real fixes, read the new `[done]` posts, confirm the "
            "updated location, recheck the fix and its dependents, then run the whole agreed "
            "suite once after the batch of fixes.",
            text,
        )


if __name__ == "__main__":
    unittest.main()
