"""Plan thread/task ids through the Lead's swarm_admin paths, the skill sentence, and the docs."""

from __future__ import annotations

import copy
import re
import unittest
from pathlib import Path
from typing import Any

from swarm_board.api.handlers import ApiContext, dispatch
from tests.hermes.test_tools import AdminTestCase

REPO_ROOT = Path(__file__).resolve().parents[2]
COORDINATOR_SKILL = REPO_ROOT / "skills" / "coordinator" / "SKILL.md"
PLAN_SHAPE_DOC = REPO_ROOT / "docs" / "plan-shape.md"

REVISION_SENTENCE = (
    "When you revise the Plan, keep each thread's `id` or title so its times continue; "
    "to rename a thread, give it an `id` first."
)

ID_PLAN: dict[str, Any] = {
    "goal": {"title": "Ship ids", "summary": "Keep identities stable."},
    "threads": [
        {
            "id": "build",
            "title": "Build",
            "goal": "Ship code",
            "tasks": [
                {"id": "parser", "title": "Parser", "owner": "impl-1"},
                {"id": "cli", "title": "CLI", "owner": "impl-1"},
            ],
        },
        {
            "id": "docs",
            "title": "Docs",
            "tasks": [{"id": "readme", "title": "README"}],
        },
    ],
}

NO_ID_PLAN: dict[str, Any] = {
    "goal": "Ship it",
    "threads": [
        {"title": "Build", "tasks": [{"title": "Parser", "owner": "impl-1"}]},
        {"title": "Docs", "tasks": [{"title": "README"}]},
    ],
}


class PlanIdsCase(AdminTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.api = ApiContext(db_path=self.ctx.db_path)

    def begin(self, plan: Any) -> str:
        started = self.start([], plan=plan)
        self.assertTrue(started.get("ok"), started)
        return str(started["swarm_id"])

    def plan_of(self, swarm_id: str) -> Any:
        res = dispatch(self.api, "GET", f"/swarms/{swarm_id}", {})
        self.assertEqual(res.status, 200)
        return res.body["plan"]

    def activity(self, swarm_id: str) -> list[dict[str, Any]]:
        res = dispatch(self.api, "GET", "/activity", {"swarm_id": swarm_id})
        self.assertEqual(res.status, 200)
        return list(res.body["events"])

    def roster_names(self) -> set[str]:
        status = self.admin({"action": "status"})
        self.assertTrue(status.get("ok"), status)
        return {m["name"] for m in status["roster"]}

    def rev(self) -> int:
        status = self.admin({"action": "status"})
        self.assertTrue(status.get("ok"), status)
        return int(status["swarm"]["rev"])


class TestAdminAcceptsPlanIds(PlanIdsCase):
    def test_start_accepts_and_stores_ids_on_threads_and_tasks(self) -> None:
        sid = self.begin(ID_PLAN)
        self.assertEqual(self.plan_of(sid), ID_PLAN)

    def test_plan_update_accepts_and_stores_ids_on_threads_and_tasks(self) -> None:
        sid = self.begin(NO_ID_PLAN)
        before_rev = self.rev()
        res = self.admin({"action": "plan", "plan": ID_PLAN})
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(res["plan"], ID_PLAN)
        self.assertEqual(self.plan_of(sid), ID_PLAN)
        self.assertGreater(res["rev"], before_rev)
        revisions = [e for e in self.activity(sid) if e["action"] == "plan_revision"]
        self.assertEqual(len(revisions), 1)

    def test_existing_plans_without_ids_are_accepted_through_start_and_plan(self) -> None:
        sid = self.begin(NO_ID_PLAN)
        self.assertEqual(self.plan_of(sid), NO_ID_PLAN)
        revised = {
            "goal": "Ship it",
            "threads": [{"title": "Build", "tasks": [{"title": "Parser", "owner": "impl-1"}]}],
        }
        res = self.admin({"action": "plan", "plan": revised})
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(self.plan_of(sid), revised)


class TestAdminRefusesDuplicateIdentities(PlanIdsCase):
    def test_start_refuses_duplicate_thread_identities_and_stores_nothing(self) -> None:
        cases: list[tuple[str, dict[str, Any], str]] = []
        by_id = copy.deepcopy(ID_PLAN)
        by_id["threads"][1]["id"] = "build"
        cases.append(("same_id", by_id, "build"))
        by_title = copy.deepcopy(ID_PLAN)
        for thread in by_title["threads"]:
            thread.pop("id", None)
        by_title["threads"][1]["title"] = "Build"
        cases.append(("same_title", by_title, "Build"))
        cross = copy.deepcopy(ID_PLAN)
        cross["threads"][0].pop("id")
        cross["threads"][1]["id"] = "Build"
        cross["threads"][1]["title"] = "Docs"
        cases.append(("id_matches_title", cross, "Build"))

        for label, plan, duplicate in cases:
            with self.subTest(case=label):
                res = self.start([{"name": "impl-1", "brief": "Own parser.py."}], plan=plan)
                self.assertEqual(res.get("error"), "validation_error", res)
                self.assertIn(duplicate, res.get("message", ""))
        self.assertEqual(self.admin({"action": "status"}).get("error"), "not_found")
        listed = dispatch(self.api, "GET", "/swarms", {})
        self.assertEqual(listed.status, 200)
        self.assertEqual(listed.body["swarms"], [])
        self.assertEqual(self.activity_events(), [])

    def activity_events(self) -> list[dict[str, Any]]:
        res = dispatch(self.api, "GET", "/activity", {})
        self.assertEqual(res.status, 200)
        return list(res.body["events"])

    def test_plan_refuses_duplicate_identities_and_keeps_existing_plan(self) -> None:
        sid = self.begin(ID_PLAN)
        before_plan = self.plan_of(sid)
        before_rev = self.rev()
        before_activity = self.activity(sid)

        cases: list[tuple[str, dict[str, Any], str]] = []
        same_task_id = copy.deepcopy(ID_PLAN)
        same_task_id["threads"][0]["tasks"][1]["id"] = "parser"
        cases.append(("task_id", same_task_id, "parser"))
        same_task_title = copy.deepcopy(ID_PLAN)
        for task in same_task_title["threads"][0]["tasks"]:
            task.pop("id")
        same_task_title["threads"][0]["tasks"][1]["title"] = "Parser"
        cases.append(("task_title", same_task_title, "Parser"))
        same_thread_id = copy.deepcopy(ID_PLAN)
        same_thread_id["threads"][1]["id"] = "build"
        cases.append(("thread_id", same_thread_id, "build"))

        for label, plan, duplicate in cases:
            with self.subTest(case=label):
                res = self.admin({"action": "plan", "plan": plan})
                self.assertEqual(res.get("error"), "validation_error", res)
                self.assertIn(duplicate, res.get("message", ""))
                self.assertEqual(self.plan_of(sid), before_plan)
                self.assertEqual(self.rev(), before_rev)
                self.assertEqual(self.activity(sid), before_activity)

    def test_enlist_refuses_a_task_owned_by_a_rostered_member_and_stores_nothing(self) -> None:
        started = self.start(
            [{"name": "impl-1", "brief": "Own parser."}],
            plan={
                "goal": "Ship it",
                "threads": [{"title": "Build", "tasks": [{"title": "Parser", "owner": "impl-1"}]}],
            },
        )
        self.assertTrue(started.get("ok"), started)
        sid = str(started["swarm_id"])
        before_plan = self.plan_of(sid)
        before_rev = self.rev()
        before_activity = self.activity(sid)
        before_messages = dispatch(self.api, "GET", f"/swarms/{sid}", {}).body["messages"]

        res = self.admin(
            {
                "action": "enlist",
                "members": [
                    {"name": "qa-1", "thread": "Build", "task": "Parser", "brief": "Own parser tests."}
                ],
            }
        )
        self.assertEqual(res.get("error"), "validation_error", res)
        self.assertIn("Parser", res.get("message", ""))
        self.assertIn("impl-1", res.get("message", ""))
        self.assertEqual(self.plan_of(sid), before_plan)
        self.assertEqual(self.rev(), before_rev)
        self.assertEqual(self.activity(sid), before_activity)
        self.assertEqual(self.roster_names(), {"coordinator", "impl-1"})
        after_messages = dispatch(self.api, "GET", f"/swarms/{sid}", {}).body["messages"]
        self.assertEqual(after_messages, before_messages)


class TestCoordinatorSkillRevisionSentence(unittest.TestCase):
    def test_plan_revision_rule_carries_the_exact_sentence(self) -> None:
        text = (COORDINATOR_SKILL.parent / "references/later-waves.md").read_text(encoding="utf-8")
        rule = next(line.strip() for line in text.splitlines() if line.strip().startswith("- Revise via "))
        sentences = re.split(r"(?<=\.)\s+(?=[A-Z])", rule)
        self.assertIn(REVISION_SENTENCE, sentences)
        self.assertIn(
            'Revise via `swarm_admin(action="plan", plan=...)` only for goal, stage, roster or '
            "ownership changes; keep acceptance in posts and checks, never the **Plan**. Send the whole "
            "Plan. Set `stage` in the Plan at `start` or `plan` when the team moves together. Keep it "
            "in later revisions to retain the stage; omit it to clear it.",
            rule,
        )


class TestPlanShapeDocIdentity(unittest.TestCase):
    def test_plan_shape_documents_ids_identity_rule_and_refusal(self) -> None:
        text = PLAN_SHAPE_DOC.read_text(encoding="utf-8")
        self.assertIn("A thread's identity is its `id` when it has one, otherwise its `title`.", text)
        self.assertIn(
            "A task's identity is its `id` when it has one, otherwise its `title`, within its thread.",
            text,
        )
        self.assertIn(
            "A Plan in which two threads share an identity, or two tasks in one thread share an identity, "
            "is refused with a message naming the duplicate.",
            text,
        )
        self.assertIn(
            "`id` is an optional non-empty string on a thread or task; Plans without any `id` keep working "
            "as before, with titles as identities.",
            text,
        )


if __name__ == "__main__":
    unittest.main()
