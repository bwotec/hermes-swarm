"""Enlist places Members by Plan identity: match by id or title and assign existing tasks."""

from __future__ import annotations

import copy
import unittest
from typing import Any, cast

from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core.board import SwarmBoard
from swarm_board.core.models import RunBinding
from swarm_board.hermes.tools import SWARM_ADMIN_SCHEMA
from tests.hermes.test_tools import AdminTestCase

ID_PLAN: dict[str, Any] = {
    "goal": {"title": "Who acts next", "summary": "Place by Plan identity."},
    "threads": [
        {
            "id": "needs-you",
            "title": "Needs you and Lead tile",
            "goal": "Show who must act",
            "tasks": [{"id": "153", "title": "#153 Lead tile", "note": "keep me"}],
        },
        {
            "id": "docs",
            "title": "Docs",
            "tasks": [{"id": "readme", "title": "README", "owner": "impl-1"}],
        },
    ],
}

OWNED_PLAN: dict[str, Any] = copy.deepcopy(ID_PLAN)
OWNED_PLAN["threads"][0]["tasks"][0]["owner"] = "impl-1"
OWNED_PLAN["threads"][1]["tasks"][0].pop("owner")


class EnlistIdentityCase(AdminTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.api = ApiContext(db_path=self.ctx.db_path)

    def begin(self, plan: Any, members: list[dict[str, Any]] | None = None) -> str:
        started = self.start(
            members if members is not None else [{"name": "impl-1", "brief": "Own docs."}],
            plan=plan,
        )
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

    def rev(self) -> int:
        status = self.admin({"action": "status"})
        self.assertTrue(status.get("ok"), status)
        return int(status["swarm"]["rev"])

    def roster_names(self) -> set[str]:
        status = self.admin({"action": "status"})
        self.assertTrue(status.get("ok"), status)
        return {str(m["name"]) for m in status["roster"]}

    def messages(self, swarm_id: str) -> list[Any]:
        res = dispatch(self.api, "GET", f"/swarms/{swarm_id}", {})
        self.assertEqual(res.status, 200)
        return list(res.body["messages"])

    def enlist(self, members: list[dict[str, Any]]) -> dict[str, Any]:
        return self.admin({"action": "enlist", "members": members})


class TestEnlistByIdentity(EnlistIdentityCase):
    def test_enlist_by_thread_and_task_ids_assigns_the_existing_task(self) -> None:
        sid = self.begin(ID_PLAN)
        res = self.enlist(
            [
                {
                    "name": "coder-153",
                    "role": "worker",
                    "brief": "Own #153.",
                    "thread": "needs-you",
                    "task": "153",
                }
            ]
        )
        self.assertTrue(res.get("ok"), res)
        expected = copy.deepcopy(ID_PLAN)
        expected["threads"][0]["tasks"][0]["owner"] = "coder-153"
        self.assertEqual(self.plan_of(sid), expected)
        self.assertIn("coder-153", self.roster_names())
        revisions = [e for e in self.activity(sid) if e["action"] == "plan_revision"]
        self.assertEqual(len(revisions), 1)
        self.assertEqual(
            (revisions[0]["detail"]["thread_count"], revisions[0]["detail"]["task_count"]), (2, 2)
        )

    def test_enlist_by_titles_of_id_bearing_entries_reaches_the_same_thread_and_task(self) -> None:
        expected = copy.deepcopy(ID_PLAN)
        expected["threads"][0]["tasks"][0]["owner"] = "coder-153"
        cases = (
            ("thread_title_task_id", "Needs you and Lead tile", "153"),
            ("thread_id_task_title", "needs-you", "#153 Lead tile"),
            ("both_titles", "Needs you and Lead tile", "#153 Lead tile"),
        )
        for index, (label, thread_ref, task_ref) in enumerate(cases):
            with self.subTest(case=label):
                if index:
                    closed = self.admin({"action": "close"})
                    self.assertTrue(closed.get("ok"), closed)
                sid = self.begin(ID_PLAN)
                res = self.enlist(
                    [{"name": "coder-153", "role": "worker", "thread": thread_ref, "task": task_ref}]
                )
                self.assertTrue(res.get("ok"), res)
                self.assertEqual(self.plan_of(sid), expected)

    def test_title_only_plan_matches_by_title_and_appends_a_new_task(self) -> None:
        plan = {
            "goal": "Ship it",
            "threads": [
                {"title": "Build", "tasks": [{"title": "Parser", "owner": "impl-1"}]},
                {"title": "Docs", "tasks": [{"title": "README"}]},
            ],
        }
        sid = self.begin(plan)
        res = self.enlist(
            [
                {"name": "docs-1", "thread": "Docs", "task": "README"},
                {"name": "qa-1", "thread": "Build", "task": "Tests"},
            ]
        )
        self.assertTrue(res.get("ok"), res)
        expected = {
            "goal": "Ship it",
            "threads": [
                {
                    "title": "Build",
                    "tasks": [
                        {"title": "Parser", "owner": "impl-1"},
                        {"title": "Tests", "owner": "qa-1"},
                    ],
                },
                {"title": "Docs", "tasks": [{"title": "README", "owner": "docs-1"}]},
            ],
        }
        self.assertEqual(self.plan_of(sid), expected)

    def test_new_thread_and_new_tasks_are_created_when_nothing_matches(self) -> None:
        sid = self.begin(ID_PLAN)
        res = self.enlist(
            [
                {"name": "qa-1", "thread": "Review", "task": "Race check"},
                {"name": "qa-2", "role": "verifier", "thread": "Review"},
                {"name": "impl-2", "thread": "needs-you", "task": "Follow-up"},
            ]
        )
        self.assertTrue(res.get("ok"), res)
        expected = copy.deepcopy(ID_PLAN)
        expected["threads"][0]["tasks"].append({"title": "Follow-up", "owner": "impl-2"})
        expected["threads"].append(
            {
                "title": "Review",
                "tasks": [
                    {"title": "Race check", "owner": "qa-1"},
                    {"title": "qa-2", "owner": "qa-2"},
                ],
            }
        )
        self.assertEqual(self.plan_of(sid), expected)

    def test_retrying_the_same_enlist_does_not_create_a_duplicate_task(self) -> None:
        sid = self.begin(ID_PLAN)
        first = self.enlist([{"name": "coder-153", "role": "worker", "thread": "needs-you", "task": "153"}])
        self.assertTrue(first.get("ok"), first)
        expected = copy.deepcopy(ID_PLAN)
        expected["threads"][0]["tasks"][0]["owner"] = "coder-153"
        self.assertEqual(self.plan_of(sid), expected)
        revisions_before = [e for e in self.activity(sid) if e["action"] == "plan_revision"]

        retries = (
            {"name": "coder-153", "thread": "Needs you and Lead tile", "task": "153"},
            {"name": "coder-153", "thread": "needs-you", "task": "#153 Lead tile"},
        )
        for retry in retries:
            with self.subTest(retry=retry):
                res = self.enlist([retry])
                self.assertEqual(res.get("error"), "conflict", res)
                self.assertEqual(self.plan_of(sid), expected)
                self.assertEqual(len(expected["threads"][0]["tasks"]), 1)
                self.assertEqual(
                    [e for e in self.activity(sid) if e["action"] == "plan_revision"],
                    revisions_before,
                )
                status = self.admin({"action": "status"})
                self.assertTrue(status.get("ok"), status)
                names = [m["name"] for m in status["roster"]]
                self.assertEqual(names.count("coder-153"), 1)

    def test_task_owned_by_another_member_is_refused_naming_task_and_owner(self) -> None:
        sid = self.begin(OWNED_PLAN)
        before_plan = self.plan_of(sid)
        before_rev = self.rev()
        before_activity = self.activity(sid)
        before_roster = self.roster_names()
        before_messages = self.messages(sid)
        attempts = (
            ("needs-you", "153"),
            ("Needs you and Lead tile", "#153 Lead tile"),
        )
        for thread_ref, task_ref in attempts:
            with self.subTest(thread=thread_ref, task=task_ref):
                res = self.enlist([{"name": "qa-1", "thread": thread_ref, "task": task_ref}])
                self.assertEqual(res.get("error"), "validation_error", res)
                message = res.get("message", "")
                self.assertIn("153", message)
                self.assertIn("impl-1", message)
                self.assertEqual(self.plan_of(sid), before_plan)
                self.assertEqual(self.rev(), before_rev)
                self.assertEqual(self.activity(sid), before_activity)
                self.assertEqual(self.roster_names(), before_roster)
                self.assertEqual(self.messages(sid), before_messages)

    def test_task_with_unmatched_owner_is_assigned_by_enlist(self) -> None:
        plan = copy.deepcopy(ID_PLAN)
        plan["threads"][0]["tasks"][0]["owner"] = "missing"
        sid = self.begin(plan)
        res = self.enlist([{"name": "new", "thread": "needs-you", "task": "153"}])
        self.assertTrue(res.get("ok"), res)
        expected = copy.deepcopy(ID_PLAN)
        expected["threads"][0]["tasks"][0]["owner"] = "new"
        self.assertEqual(self.plan_of(sid), expected)

    def test_task_with_blank_owner_is_assigned_by_enlist(self) -> None:
        plan = copy.deepcopy(ID_PLAN)
        plan["threads"][0]["tasks"][0]["owner"] = ""
        sid = self.begin(plan)
        res = self.enlist([{"name": "new", "thread": "needs-you", "task": "153"}])
        self.assertTrue(res.get("ok"), res)
        expected = copy.deepcopy(ID_PLAN)
        expected["threads"][0]["tasks"][0]["owner"] = "new"
        self.assertEqual(self.plan_of(sid), expected)

    def test_task_owned_by_same_member_stays_a_noop(self) -> None:
        plan = copy.deepcopy(ID_PLAN)
        plan["threads"][0]["tasks"][0]["owner"] = "new"
        sid = self.begin(plan)
        before_plan = self.plan_of(sid)
        res = self.enlist([{"name": "new", "thread": "needs-you", "task": "153"}])
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(self.plan_of(sid), before_plan)
        self.assertEqual([e for e in self.activity(sid) if e["action"] == "plan_revision"], [])
        self.assertIn("new", self.roster_names())

    def test_task_owned_by_same_batch_member_is_refused(self) -> None:
        plan = copy.deepcopy(ID_PLAN)
        plan["threads"][0]["tasks"][0]["owner"] = "qa-2"
        plan["threads"][1]["tasks"][0].pop("owner")
        sid = self.begin(plan, members=[])
        before_plan = self.plan_of(sid)
        before_rev = self.rev()
        before_activity = self.activity(sid)
        before_roster = self.roster_names()
        before_messages = self.messages(sid)

        res = self.enlist(
            [
                {"name": "qa-1", "thread": "needs-you", "task": "153"},
                {"name": "qa-2", "thread": "docs", "task": "readme"},
            ]
        )
        self.assertEqual(res.get("error"), "validation_error", res)
        message = res.get("message", "")
        self.assertIn("153", message)
        self.assertIn("qa-2", message)
        self.assertEqual(self.plan_of(sid), before_plan)
        self.assertEqual(self.rev(), before_rev)
        self.assertEqual(self.activity(sid), before_activity)
        self.assertEqual(self.roster_names(), before_roster)
        self.assertEqual(self.messages(sid), before_messages)

    def test_batch_refusal_by_owned_task_rolls_back_earlier_placement(self) -> None:
        sid = self.begin(OWNED_PLAN)
        before_plan = self.plan_of(sid)
        before_rev = self.rev()
        before_activity = self.activity(sid)
        before_roster = self.roster_names()
        before_messages = self.messages(sid)

        res = self.enlist(
            [
                {"name": "qa-1", "thread": "docs", "task": "readme"},
                {"name": "qa-2", "thread": "needs-you", "task": "153"},
            ]
        )
        self.assertEqual(res.get("error"), "validation_error", res)
        message = res.get("message", "")
        self.assertIn("153", message)
        self.assertIn("impl-1", message)
        self.assertEqual(self.plan_of(sid), before_plan)
        self.assertEqual(self.rev(), before_rev)
        self.assertEqual(self.activity(sid), before_activity)
        self.assertEqual(self.roster_names(), before_roster)
        self.assertEqual(self.messages(sid), before_messages)

    def test_tool_schema_documents_identity_placement(self) -> None:
        item = SWARM_ADMIN_SCHEMA["parameters"]["properties"]["members"]["items"]
        thread_desc = item["properties"]["thread"]["description"]
        task_desc = item["properties"]["task"]["description"]
        self.assertIn("id or title", thread_desc)
        self.assertIn("id or title", task_desc)
        self.assertIn("assigns a matched task", task_desc)


class TestEnlistKeepsThreadTimes(EnlistIdentityCase):
    def test_assigned_existing_task_keeps_its_key_and_times(self) -> None:
        plan: dict[str, Any] = {
            "goal": "Times",
            "threads": [
                {
                    "id": "build",
                    "title": "Build",
                    "tasks": [{"id": "parser", "title": "Parser", "owner": "impl-1"}],
                }
            ],
        }
        sid = self.begin(plan)
        board = SwarmBoard(self.ctx.db_path, clock=self.ctx.clock)
        self.ctx.clock.advance(10)
        t_start = int(self.ctx.clock.now)
        board.bind_member_run(sid, "impl-1", RunBinding(subagent_id="sa-1", child_session_id="cs-1"))

        def times() -> dict[str, Any]:
            res = dispatch(self.api, "GET", f"/swarms/{sid}", {})
            self.assertEqual(res.status, 200)
            return cast(dict[str, Any], res.body["thread_times"])

        started = {
            "build": {
                "start": t_start,
                "end": None,
                "reopened": False,
                "tasks": {"parser": {"start": t_start, "end": None, "reopened": False}},
            }
        }
        self.assertEqual(times(), started)

        revised = copy.deepcopy(plan)
        revised["threads"][0]["tasks"][0].pop("owner")
        updated = self.admin({"action": "plan", "plan": revised})
        self.assertTrue(updated.get("ok"), updated)
        self.assertEqual(times(), started)

        self.ctx.clock.advance(20)
        res = self.enlist([{"name": "qa-1", "thread": "build", "task": "parser"}])
        self.assertTrue(res.get("ok"), res)
        expected_plan = copy.deepcopy(revised)
        expected_plan["threads"][0]["tasks"][0]["owner"] = "qa-1"
        self.assertEqual(self.plan_of(sid), expected_plan)
        self.assertEqual(times(), started)


if __name__ == "__main__":
    unittest.main()
