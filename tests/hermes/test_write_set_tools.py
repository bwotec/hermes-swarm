"""Disjoint writers through swarm_admin: refusals, roster warning, notes, status and envelopes."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from typing import Any

from swarm_board import register
from tests.hermes.fake_ctx import FakePluginContext
from tests.hermes.test_skills_worker_handoffs import (
    COORDINATOR_SKILL_PATH,
    WORKER_SKILL_PATH,
    parse_bullets,
    parse_sections,
    parse_steps,
)

LEAD = "lead-409"
CONV = "conv-409"


def _paths(name: str, *entries: str) -> dict[str, Any]:
    return {"name": name, "workspace_policy": "paths", "owned_paths": list(entries), "brief": f"{name} slice"}


def _checkout_warnings(result: dict[str, Any]) -> list[str]:
    return [w for w in result["warnings"] if "same checkout" in w]


def _git_notes(result: dict[str, Any]) -> list[str]:
    return [n for n in result["notes"] if "git owner" in n.lower()]


class WriteSetToolsCase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-409-", dir="/var/tmp")
        self.ctx = FakePluginContext(db_path=Path(self._tmpdir.name) / "swarm.db")
        register(self.ctx)
        self.ctx.set_delegation(independent_completions=True)

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def admin(self, args: dict[str, Any]) -> dict[str, Any]:
        return self.ctx.call_as_lead("swarm_admin", args, session_id=LEAD, conversation_id=CONV)

    def start(self, *members: dict[str, Any]) -> dict[str, Any]:
        return self.admin({"action": "start", "title": "Disjoint writers", "members": list(members)})

    def enlist(self, *members: dict[str, Any]) -> dict[str, Any]:
        return self.admin({"action": "enlist", "members": list(members)})

    def envelope(self, result: dict[str, Any], member: str) -> str:
        headers = {e["member"]: e["header"] for e in result["brief_envelopes"]}
        return str(headers[member])


class TestRefusals(WriteSetToolsCase):
    def test_start_refuses_overlap_naming_members_and_entries_and_creates_nothing(self) -> None:
        result = self.start(_paths("impl-1", "src/"), _paths("impl-2", "src/b.py"))
        self.assertEqual(result["error"], "conflict", result)
        for part in ("@impl-1", "'src/'", "@impl-2", "'src/b.py'"):
            self.assertIn(part, result["message"])
        self.assertEqual(self.admin({"action": "status"})["error"], "not_found")

    def test_start_refuses_an_empty_paths_write_set(self) -> None:
        result = self.start({"name": "impl-1", "workspace_policy": "paths"})
        self.assertEqual(result["error"], "validation_error", result)
        self.assertIn("@impl-1", result["message"])
        self.assertEqual(self.admin({"action": "status"})["error"], "not_found")

    def test_enlist_refuses_overlap_and_leaves_roster_and_board_unchanged(self) -> None:
        self.assertTrue(self.start(_paths("impl-1", "src/a"))["ok"])
        before = self.admin({"action": "status"})
        result = self.enlist(_paths("impl-2", "src/A/b"))
        self.assertEqual(result["error"], "conflict", result)
        self.assertIn("@impl-1", result["message"])
        self.assertIn("@impl-2", result["message"])
        self.assertEqual(self.admin({"action": "status"}), before)

    def test_a_write_set_whose_header_passes_the_post_limit_is_refused(self) -> None:
        entries = [f"src/module_{i:03d}/{'x' * 60}" for i in range(60)]
        result = self.start(_paths("impl-1", *entries))
        self.assertEqual(result["error"], "validation_error", result)
        self.assertIn("@impl-1", result["message"])
        self.assertIn("4096", result["message"])
        self.assertEqual(self.admin({"action": "status"})["error"], "not_found")


class TestRosterWarningAndNotes(WriteSetToolsCase):
    def test_disjoint_paths_writers_get_no_warning_and_notes_name_the_lead_as_git_owner(self) -> None:
        result = self.start(_paths("impl-1", "src/a"), _paths("impl-2", "src/b"))
        self.assertTrue(result["ok"], result)
        self.assertEqual(_checkout_warnings(result), [])
        self.assertEqual(
            _git_notes(result),
            [
                "Git owner: @coordinator (no Member's write set contains .git/). While any `paths` writer's"
                " Run is open, only the git owner runs git in that checkout; the other `paths` writers run"
                " none."
            ],
        )

    def test_notes_name_the_member_that_claims_dot_git(self) -> None:
        result = self.start(_paths("impl-1", "src/a", ".git/"), _paths("impl-2", "src/b"))
        self.assertEqual(_checkout_warnings(result), [])
        note = (
            "Git owner: @impl-1 (its write set has .git/). While any `paths` writer's Run is open, only the"
            " git owner runs git in that checkout; the other `paths` writers run none."
        )
        self.assertEqual(_git_notes(result), [note])
        enlisted = self.enlist(_paths("impl-3", "docs"))
        self.assertEqual(_checkout_warnings(enlisted), [])
        self.assertEqual(_git_notes(enlisted), [note])

    def test_two_claims_on_dot_git_are_refused(self) -> None:
        self.assertTrue(self.start(_paths("impl-1", ".git"))["ok"])
        result = self.enlist(_paths("impl-2", "./.git/"))
        self.assertEqual(result["error"], "conflict", result)

    def test_paths_and_inherit_writers_keep_the_warning_with_the_three_choices(self) -> None:
        result = self.start(_paths("impl-1", "src/a"), {"name": "impl-2", "brief": "inherit"})
        warnings = _checkout_warnings(result)
        self.assertEqual(len(warnings), 1, result["warnings"])
        text = warnings[0]
        self.assertIn("impl-1, impl-2", text)
        self.assertIn("declare disjoint write sets", text)
        self.assertIn("one writer per wave", text)
        self.assertIn("worktree per writer", text)

    def test_a_swarm_without_paths_members_gets_no_git_owner_note(self) -> None:
        result = self.start({"name": "impl-1", "brief": "solo"})
        self.assertEqual(_git_notes(result), [])


class TestStatus(WriteSetToolsCase):
    def test_status_reports_the_git_owner_member(self) -> None:
        self.start(_paths("impl-1", "src/a", ".git/"), _paths("impl-2", "src/b"))
        self.assertEqual(self.admin({"action": "status"})["git_owner"], "impl-1")

    def test_status_reports_coordinator_when_no_member_claims_git(self) -> None:
        self.start(_paths("impl-1", "src/a"))
        self.assertEqual(self.admin({"action": "status"})["git_owner"], "coordinator")

    def test_status_has_no_git_owner_without_paths_members(self) -> None:
        self.start({"name": "impl-1", "brief": "solo"})
        self.assertNotIn("git_owner", self.admin({"action": "status"}))

    def test_a_killed_owner_hands_git_back_to_the_lead(self) -> None:
        self.start(_paths("impl-1", ".git/"), _paths("impl-2", "src/b"))
        self.assertTrue(self.admin({"action": "kill", "member": "impl-1"})["ok"])
        self.assertEqual(self.admin({"action": "status"})["git_owner"], "coordinator")


class TestEnvelopeHeader(WriteSetToolsCase):
    def test_git_owner_header_lists_its_write_set_and_stages_named_paths_only(self) -> None:
        result = self.start(_paths("impl-1", "src/a", ".git/"), _paths("impl-2", "src/b", "build/b"))
        owner = self.envelope(result, "impl-1")
        self.assertIn("Your write set: src/a, .git/.", owner)
        self.assertIn("You are the git owner", owner)
        self.assertIn("stage only the paths you name, never everything", owner)

    def test_non_owner_header_lists_its_write_set_and_runs_no_git(self) -> None:
        result = self.start(_paths("impl-1", "src/a", ".git/"), _paths("impl-2", "src/b", "build/b"))
        other = self.envelope(result, "impl-2")
        self.assertIn("Your write set: src/b, build/b.", other)
        self.assertIn("Run no git command; @impl-1 is the git owner and commits.", other)

    def test_non_owner_header_names_the_lead_when_no_member_claims_git(self) -> None:
        result = self.start(_paths("impl-1", "src/a"))
        header = self.envelope(result, "impl-1")
        self.assertIn("Run no git command; @coordinator is the git owner and commits.", header)

    def test_inherit_header_carries_no_write_set(self) -> None:
        result = self.start({"name": "impl-1", "owned_paths": ["src"], "brief": "solo"})
        header = self.envelope(result, "impl-1")
        self.assertNotIn("write set", header)
        self.assertNotIn("git", header)


class TestSkillSentences(unittest.TestCase):
    """Each sentence #409 added or replaced, verbatim, inside the block that must hold it."""

    def assertSentences(self, block: str, *sentences: str) -> None:
        padded = f" {block} "
        for sentence in sentences:
            with self.subTest(sentence=sentence):
                self.assertIn(f" {sentence} ", padded)

    def test_coordinator_writer_bullet_names_the_three_choices_and_the_same_file_fallback(self) -> None:
        sections = parse_sections(COORDINATOR_SKILL_PATH.read_text(encoding="utf-8"))
        self.assertIn(
            'For disjoint writers use `workspace_policy: "paths"` with literal '
            "checkout-relative `owned_paths`. No globs or absolute paths. The plugin refuses "
            "overlaps. Whoever owns `.git/` owns git; otherwise you do.",
            parse_bullets(sections["Before you start"]),
        )
        self.assertIn(
            "In a shared checkout, use one writer per Wave for shared files. For each extra "
            'writer create a git worktree, declare `workspace_policy: "worktree"` and give its '
            "path and base commit in the task.",
            parse_bullets(sections["Before you start"]),
        )
        self.assertIn(
            "Or ask the operator to enable `delegation.worktree_isolation`. Check each working "
            "directory: only git checkouts on the local terminal backend qualify. Elsewhere or "
            "on creation failure Hermes silently shares the checkout.",
            parse_bullets(sections["Before you start"]),
        )
        self.assertIn(
            "Include allowed fixture changes and generated outputs (builds, caches, lock "
            "files, snapshots). Name a separate scratch directory per Member within permitted "
            "locations. Remove only what you created. Keep deliveries until accepted.",
            parse_bullets(sections["Write the contract"]),
        )

    def test_coordinator_dispatch_bullet_names_the_git_owner_rules(self) -> None:
        sections = parse_sections(COORDINATOR_SKILL_PATH.read_text(encoding="utf-8"))
        self.assertIn(
            "Before dispatch record owned and forbidden paths, verified base SHA, git owner and "
            "real worktree path for each writer in its task and on the Board. Ownership never "
            "sets scope.",
            parse_bullets(sections["Write the contract"]),
        )
        self.assertIn(
            "While any `paths` writer Run is open there, only the git owner runs git. The git "
            "owner stages named paths only. Run tests separately and commit only after they "
            "pass. Serialize competing integration writes.",
            parse_bullets(sections["Before you start"]),
        )
        self.assertIn(
            "Integrate only a stable `[done]` naming the commit or worktree, or the checkout "
            "and changed files for a writer without git ownership. Pin the accepted base and "
            "final revision before review. Recheck affected interfaces and consumers after "
            "rebasing. Launch newly ready work.",
            parse_bullets(sections["Check deliveries"]),
        )

    def test_worker_step_2_keeps_inside_its_write_set_and_runs_no_git_unless_owner(self) -> None:
        sections = parse_sections(WORKER_SKILL_PATH.read_text(encoding="utf-8"))
        steps = parse_steps(sections["Work loop"])
        self.assertSentences(
            steps[2],
            "When your envelope header lists your write set, create, change or delete nothing outside it,"
            " generated outputs included (build output, caches, lock files, snapshots), and run no git"
            " command, not even `git status`, unless the header names you the git owner.",
        )

    def test_worker_step_5_hands_a_non_owner_delivery_to_the_git_owner(self) -> None:
        sections = parse_sections(WORKER_SKILL_PATH.read_text(encoding="utf-8"))
        steps = parse_steps(sections["Work loop"])
        self.assertSentences(
            steps[5],
            "When your envelope header lists your write set and does not name you the git owner, make no"
            " commit: name the checkout and the files you changed, and the git owner commits them.",
        )

    def test_worker_step_5_still_has_a_writer_without_a_write_set_name_its_delivery_commit(self) -> None:
        sections = parse_sections(WORKER_SKILL_PATH.read_text(encoding="utf-8"))
        step = parse_steps(sections["Work loop"])[5]
        self.assertIn("For code, name the delivery commit or worktree.", step)
        self.assertNotIn("A Member that is not the git owner makes no commit", step)


if __name__ == "__main__":
    unittest.main()
