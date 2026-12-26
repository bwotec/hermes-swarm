"""Exercise the dispatch guard through registered Hermes callbacks."""

from __future__ import annotations

import json
import sqlite3
import time
from contextlib import closing
from pathlib import Path
from typing import Any
from unittest.mock import patch

from swarm_board import register
from tests.hermes.fake_ctx import FakePluginContext, pre_llm_call_payload
from tests.hermes.test_hooks import LEAD, HookTestCase


class DispatchGuard(HookTestCase):
    def guard(self, tasks: list[dict[str, str]], **kwargs: Any) -> Any:
        payload = {"session_id": LEAD, "tool_name": "delegate_task", "args": {"tasks": tasks}, **kwargs}
        results = self.ctx.fire("pre_tool_call", **payload)
        self.assertEqual(len(results), 1)
        return results[0]

    def test_mixed_batch_block_and_retry(self) -> None:
        sid = self.start_swarm()
        marked = {"goal": f"[swarm:{sid} member:impl-1] implement"}
        task = {"goal": "review", "option": "review"}
        before = self.dump()
        result = self.guard([marked, task])
        self.assertEqual(result["action"], "block")
        self.assertEqual(self.dump(), before)
        message = result["message"]
        self.assertIn("tasks[1]", message)
        self.assertNotIn("tasks[0]", message)
        self.assertIn("envelope header", message)
        members = json.loads(message.split('swarm_admin(action="enlist", members=')[1].splitlines()[0][:-1])
        written = {"name": "reviewer-1", "role": "verifier", "option": "review"}
        self.assertEqual(
            members, [{**written, "brief": "<placeholder: write its goal, and when it is done>"}]
        )
        enlisted = self.ctx.call_as_lead(
            "swarm_admin", {"action": "enlist", "members": members}, session_id=LEAD
        )
        self.assertTrue(enlisted["ok"], enlisted)
        task["goal"] = enlisted["brief_envelopes"][0]["header"] + " review"
        self.assertIsNone(self.guard([marked, task]))

    def test_resumed_lead_and_fast_paths(self) -> None:
        sid = self.start_swarm()
        self.ctx = FakePluginContext(db_path=self.db_path)
        register(self.ctx)
        self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
        tasks = [{"goal": "audit"}]
        self.assertIsNotNone(self.guard(tasks))
        with patch("sqlite3.connect", side_effect=RuntimeError) as connect:
            self.assertIsNone(self.guard(tasks, session_id="other"))
            self.assertIsNone(self.guard(tasks, task_id="sa-0-member"))
            self.assertIsNone(self.guard(tasks, tool_name="terminal"))
            for action in ("continue", "list", "steer", "stop"):
                self.assertIsNone(self.guard(tasks, args={"action": action, "tasks": tasks}))
            connect.assert_not_called()
            self.assertIsNone(self.guard(tasks))
            connect.assert_called()
        self.assertIsNone(self.guard([{"goal": "unrelated [swarm:outside]"}]))
        for goal in (f"[swarm:{sid} member:missing]", "[swarm:sw_123456789abc member:impl-1]"):
            self.assertIsNotNone(self.guard([{"goal": goal}]))
        closed = self.ctx.call_as_lead("swarm_admin", {"action": "close"}, session_id=LEAD)
        self.assertTrue(closed["ok"])
        with patch("sqlite3.connect", side_effect=RuntimeError) as connect:
            self.assertIsNone(self.guard(tasks))
            connect.assert_not_called()

    def test_writer_fails_open(self) -> None:
        self.start_swarm()
        tasks = [{"goal": "audit"}]
        self.assertIsNotNone(self.guard(tasks))
        with closing(sqlite3.connect(self.db_path)) as writer:
            writer.execute("BEGIN IMMEDIATE")
            start = time.monotonic()
            self.assertIsNone(self.guard(tasks))
            self.assertLess(time.monotonic() - start, 2)
        self.assertIsNotNone(self.guard(tasks))

    def test_names_and_thread_choices(self) -> None:
        plan = {
            "threads": [
                {
                    "id": "ui",
                    "title": "Interface",
                    "tasks": [{"title": "Assigned", "owner": "coder-1"}, {"title": "Layout"}],
                },
                {"title": "Storage", "tasks": [{"title": "Backups"}]},
            ]
        }
        start = {"action": "start", "title": "Test", "members": [{"name": "coder-1"}], "plan": plan}
        self.assertTrue(self.ctx.call_as_lead("swarm_admin", start, session_id=LEAD)["ok"])
        kill = {"action": "kill", "member": "coder-1"}
        self.assertTrue(self.ctx.call_as_lead("swarm_admin", kill, session_id=LEAD)["ok"])
        routes = ["code", "frontend", "qa", "security", "t1", "a" * 24]
        tasks = [{"goal": "private", "option": route} for route in routes]
        message = self.guard(tasks)["message"]
        for i in range(len(tasks)):
            self.assertIn(f"tasks[{i}]", message)
        for title in ("Interface", "Storage", "Layout", "Backups"):
            self.assertIn(title, message)
        self.assertNotIn("Assigned", message)
        self.assertNotIn("private", message)
        members = json.loads(message.split('swarm_admin(action="enlist", members=')[1].splitlines()[0][:-1])
        self.assertEqual(
            [m["name"] for m in members],
            ["coder-2", "frontend-1", "qa-1", "security-1", "worker-1", "a" * 22 + "-1"],
        )
        self.assertEqual(
            [m["role"] for m in members], ["worker", "worker", "verifier", "verifier", "worker", "worker"]
        )
        self.assertEqual([m["option"] for m in members], routes)
        enlisted = self.ctx.call_as_lead(
            "swarm_admin", {"action": "enlist", "members": members}, session_id=LEAD
        )
        self.assertTrue(enlisted["ok"], enlisted)

    def test_same_title_threads_keep_both_choices(self) -> None:
        threads = [
            {"id": key, "title": "Build", "tasks": [{"title": task}]}
            for key, task in (("one", "Compile"), ("two", "Package"))
        ]
        start = {
            "action": "start",
            "title": "Test",
            "members": [{"name": "rev-1", "role": "verifier"}],
            "plan": {"threads": threads},
        }
        self.assertTrue(self.ctx.call_as_lead("swarm_admin", start, session_id=LEAD)["ok"])
        message = self.guard([{"goal": "test"}])["message"]
        for term in ("Build", "Compile", "Package", "one/Compile", "two/Package"):
            self.assertIn(term, message)

    def test_portuguese(self) -> None:
        self.start_swarm()
        self.ctx.set_setting("language", "pt-BR")
        self.assertIn("Reenvie", self.guard([{"goal": "test"}])["message"])

    def test_outside_spawn_is_not_recorded(self) -> None:
        self.start_swarm()
        before = self.dump()
        goal = "other task [swarm:outside]"
        self.assertIsNone(self.guard([{"goal": goal}]))
        self.spawn("sa-0-out", "other", goal=goal)
        self.assertEqual(self.dump(), before)

    def test_rules(self) -> None:
        skill = (Path(__file__).resolve().parents[2] / "skills/coordinator/SKILL.md").read_text()
        rules = skill.split("## Rules\n")[1].split("\n## ")[0]
        self.assertIn(
            "Enlist every agent working for the Swarm first, including pre-PR review axes and evidence "
            "captures (reviewers as `verifier`); mark unrelated work with `[swarm:outside]`.",
            rules,
        )
