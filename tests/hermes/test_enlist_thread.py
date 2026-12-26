"""Enlisted Members join a Plan thread: tests through the Lead's public swarm_admin path."""

from __future__ import annotations

import unittest
from pathlib import Path
from typing import Any

from swarm_board.api.handlers import ApiContext, dispatch
from tests.hermes.test_tools import AdminTestCase

COORDINATOR_SKILL = Path(__file__).resolve().parents[2] / "skills" / "coordinator" / "SKILL.md"

THREADED_PLAN: dict[str, Any] = {
    "goal": "Ship it",
    "threads": [
        {"title": "Build", "tasks": [{"title": "Parser", "owner": "impl-1"}]},
        {"title": "Docs", "goal": "Keep README true"},
    ],
}

ENLIST_SENTENCE = (
    "Give each Member its Plan `thread` (existing `id` or title, or a new title) and optionally its "
    "`task` (existing `id` or title in that thread, or a new title; default: the Member's name). In a "
    "threaded Plan, `enlist` adds new threads and tasks. If a matched task lists this Member, "
    "`enlist` keeps all owners. Otherwise it refuses the match if another Member on the roster owns "
    "the task, or assigns it to this Member if none does."
)


def _legacy_warning(names: str) -> str:
    return (
        f"In no Plan thread: {names}. This Swarm's Plan has no threads, so enlist adds no task; "
        'the Colony shows these Members in Other until you revise the Plan with swarm_admin(action="plan").'
    )


class EnlistThreadCase(AdminTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.api = ApiContext(db_path=self.ctx.db_path)

    def begin(self, plan: Any) -> str:
        started = self.start([{"name": "impl-1", "brief": "Own parser.py."}], plan=plan)
        self.assertTrue(started.get("ok"), started)
        return str(started["swarm_id"])

    def plan_of(self, swarm_id: str) -> Any:
        res = dispatch(self.api, "GET", f"/swarms/{swarm_id}", {})
        self.assertEqual(res.status, 200)
        return res.body["plan"]

    def plan_revisions(self, swarm_id: str) -> list[dict[str, Any]]:
        res = dispatch(self.api, "GET", "/activity", {"swarm_id": swarm_id})
        self.assertEqual(res.status, 200)
        return [e for e in res.body["events"] if e["action"] == "plan_revision"]

    def enlist(self, members: list[dict[str, Any]]) -> dict[str, Any]:
        return self.admin({"action": "enlist", "members": members})

    @staticmethod
    def thread_warnings(result: dict[str, Any]) -> list[str]:
        return [w for w in result["warnings"] if w.startswith("In no Plan thread:")]


class TestEnlistIntoThread(EnlistThreadCase):
    def test_existing_thread_gets_the_members_task_appended(self) -> None:
        sid = self.begin(THREADED_PLAN)
        res = self.enlist(
            [{"name": "rev-1", "role": "verifier", "brief": "Review impl-1.", "thread": "Build"}]
        )
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(self.thread_warnings(res), [])
        plan = self.plan_of(sid)
        self.assertEqual(
            plan["threads"][0],
            {
                "title": "Build",
                "tasks": [{"title": "Parser", "owner": "impl-1"}, {"title": "rev-1", "owner": "rev-1"}],
            },
        )
        self.assertEqual(plan["threads"][1], {"title": "Docs", "goal": "Keep README true"})
        self.assertEqual(len(plan["threads"]), 2)

    def test_thread_without_tasks_list_gets_one(self) -> None:
        sid = self.begin(THREADED_PLAN)
        res = self.enlist([{"name": "docs-1", "thread": "Docs", "task": "README pass"}])
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(
            self.plan_of(sid)["threads"][1],
            {
                "title": "Docs",
                "goal": "Keep README true",
                "tasks": [{"title": "README pass", "owner": "docs-1"}],
            },
        )

    def test_new_title_appends_a_thread_and_later_members_join_it(self) -> None:
        sid = self.begin(THREADED_PLAN)
        res = self.enlist(
            [
                {"name": "qa-1", "thread": "Review before PR", "task": "Race check"},
                {"name": "qa-2", "role": "verifier", "thread": "Review before PR"},
            ]
        )
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(self.thread_warnings(res), [])
        threads = self.plan_of(sid)["threads"]
        self.assertEqual([t["title"] for t in threads], ["Build", "Docs", "Review before PR"])
        self.assertEqual(
            threads[2],
            {
                "title": "Review before PR",
                "tasks": [{"title": "Race check", "owner": "qa-1"}, {"title": "qa-2", "owner": "qa-2"}],
            },
        )

    def test_thread_title_matches_exactly(self) -> None:
        sid = self.begin(THREADED_PLAN)
        self.assertTrue(self.enlist([{"name": "impl-2", "thread": "build"}]).get("ok"))
        self.assertEqual([t["title"] for t in self.plan_of(sid)["threads"]], ["Build", "Docs", "build"])

    def test_plan_update_is_recorded_in_history_like_any_plan_revision(self) -> None:
        sid = self.begin(THREADED_PLAN)
        self.assertEqual(self.plan_revisions(sid), [])
        before = self.admin({"action": "status"})["swarm"]["rev"]
        res = self.enlist([{"name": "qa-1", "thread": "Review"}])
        self.assertTrue(res.get("ok"), res)
        self.assertGreater(res["rev"], before)
        revisions = self.plan_revisions(sid)
        self.assertEqual(len(revisions), 1)
        self.assertEqual(revisions[0]["actor"], "coordinator")
        self.assertEqual(
            (revisions[0]["detail"]["thread_count"], revisions[0]["detail"]["task_count"]), (3, 2)
        )
        actions = [
            e["action"]
            for e in reversed(dispatch(self.api, "GET", "/activity", {"swarm_id": sid}).body["events"])
        ]
        self.assertEqual(actions[-2:], ["enlist", "plan_revision"])

    def test_refused_enlist_leaves_the_plan_unchanged(self) -> None:
        sid = self.begin(THREADED_PLAN)
        res = self.enlist([{"name": "qa-1", "thread": "Review"}, {"name": "impl-1", "thread": "Build"}])
        self.assertEqual(res.get("error"), "conflict", res)
        self.assertEqual(self.plan_of(sid), THREADED_PLAN)
        self.assertEqual(self.plan_revisions(sid), [])
        self.assertEqual(
            {m["name"] for m in self.admin({"action": "status"})["roster"]}, {"coordinator", "impl-1"}
        )


class TestEnlistWithoutThread(EnlistThreadCase):
    def test_workers_in_no_thread_get_one_refusal_naming_them(self) -> None:
        sid = self.begin(THREADED_PLAN)
        res = self.enlist(
            [
                {"name": "ban", "brief": "Ban list."},
                {"name": "qa-1", "thread": "Review"},
                {"name": "race", "brief": "Race."},
            ]
        )
        self.assertEqual(res.get("error"), "validation_error", res)
        self.assertIn("@ban, @race", res["message"])
        self.assertEqual(self.plan_of(sid), THREADED_PLAN)

    def test_member_already_owning_a_task_needs_no_thread(self) -> None:
        plan = {
            "goal": "g",
            "threads": [
                {"title": "Build", "tasks": [{"title": "Later", "owner": "impl-2"}]},
                {"title": "Docs", "tasks": [{"title": "Guide", "owner": "impl-1"}]},
            ],
        }
        sid = self.begin(plan)
        res = self.enlist([{"name": "impl-2", "brief": "Own lexer.py."}])
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(self.thread_warnings(res), [])
        self.assertEqual(self.plan_of(sid), plan)
        self.assertEqual(self.plan_revisions(sid), [])

    def test_enlist_without_any_thread_writes_no_plan_revision(self) -> None:
        sid = self.begin(THREADED_PLAN)
        res = self.enlist([{"name": "ban", "brief": "Ban list."}])
        self.assertEqual(res.get("error"), "validation_error", res)
        self.assertIn("@ban", res["message"])
        self.assertEqual(self.plan_of(sid), THREADED_PLAN)
        self.assertEqual(self.plan_revisions(sid), [])


class TestLegacyPlan(EnlistThreadCase):
    def test_plans_without_threads_are_not_converted_and_still_warn(self) -> None:
        legacy_plans: list[Any] = [
            None,
            {"goal": "Ship it"},
            {"goal": "Ship it", "tasks": {"impl-1": "parser", "qa-1": "races"}},
            {"goal": "Ship it", "threads": ["storage", "redaction"]},
            {"goal": "Ship it", "threads": []},
        ]
        for index, plan in enumerate(legacy_plans):
            with self.subTest(plan=plan):
                if index:
                    self.assertTrue(self.admin({"action": "close"}).get("ok"))
                sid = self.begin(plan)
                stored = self.plan_of(sid)
                res = self.enlist([{"name": "qa-1", "thread": "storage", "task": "Races"}, {"name": "ban"}])
                self.assertTrue(res.get("ok"), res)
                self.assertEqual(self.thread_warnings(res), [_legacy_warning("@qa-1, @ban")])
                self.assertEqual(self.plan_of(sid), stored)
                self.assertEqual(self.plan_revisions(sid), [])


class TestThreadFieldValidation(EnlistThreadCase):
    def test_bad_thread_or_task_is_refused_before_any_write(self) -> None:
        sid = self.begin(THREADED_PLAN)
        cases: dict[str, dict[str, Any]] = {
            "blank_thread": {"name": "qa-1", "thread": "  "},
            "non_str_thread": {"name": "qa-1", "thread": 3},
            "blank_task": {"name": "qa-1", "thread": "Build", "task": ""},
            "non_str_task": {"name": "qa-1", "thread": "Build", "task": ["x"]},
            "task_without_thread": {"name": "qa-1", "task": "Races"},
        }
        for label, item in cases.items():
            with self.subTest(case=label):
                res = self.enlist([item])
                self.assertEqual(res.get("error"), "validation_error", res)
                self.assertIn("qa-1", res.get("message", ""))
        self.assertEqual(self.plan_of(sid), THREADED_PLAN)
        self.assertEqual(
            {m["name"] for m in self.admin({"action": "status"})["roster"]}, {"coordinator", "impl-1"}
        )

    def test_start_refuses_thread_fields(self) -> None:
        res = self.start([{"name": "impl-1", "thread": "Build"}], plan=THREADED_PLAN)
        self.assertEqual(res.get("error"), "validation_error", res)
        self.assertIn("members[0] of start does not take: thread.", res.get("message", ""))
        self.assertEqual(self.admin({"action": "status"}).get("error"), "not_found")

    def test_schema_documents_thread_and_task(self) -> None:
        item = self.ctx.tools["swarm_admin"].schema["parameters"]["properties"]["members"]["items"]
        self.assertEqual(item["properties"]["thread"]["type"], "string")
        self.assertEqual(item["properties"]["task"]["type"], "string")


class TestCoordinatorSkillEnlistThread(unittest.TestCase):
    def test_later_waves_paragraph_gives_each_member_its_thread(self) -> None:
        text = (COORDINATOR_SKILL.parent / "references/later-waves.md").read_text(encoding="utf-8")
        later = text.split("## Enlist\n", 1)[1].split("\n## ", 1)[0]
        self.assertIn(f"- {ENLIST_SENTENCE}", later.splitlines())


if __name__ == "__main__":
    unittest.main()
