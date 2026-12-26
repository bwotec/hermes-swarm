"""A Member keeps the job that it was enlisted for when it runs on another route."""

from __future__ import annotations

import sqlite3
from contextlib import closing
from typing import Any

from swarm_board.hermes.tools import marker
from tests.hermes.fake_ctx import pre_llm_call_payload
from tests.hermes.test_allowed_routes import option
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase


class TestJobOnAnotherRoute(HookTestCase):
    def configure(self, *names: str, mode: str = "auto") -> None:
        settings = {"default": names[0], "options": [option(name) for name in names]}
        self.ctx.config = {
            "model": {"default": f"model-of-{names[-1]}"},
            "delegation": {"backend": "model_map", "backends": {"model_map": settings}},
        }
        self.ctx.set_setting("member_models", mode)

    def lead(self, **args: Any) -> dict[str, Any]:
        answer = self.ctx.call_as_lead("swarm_admin", args, session_id=LEAD, conversation_id=LEAD_CONV)
        self.assertTrue(answer["ok"], answer)
        return answer

    def begin(self, *jobs: str | None) -> list[str]:
        members = [{"role": "scout", **({"option": job} if job else {})} for job in jobs]
        started = self.lead(action="start", title="Jobs", members=members)
        self.sid = str(started["swarm_id"])
        return [str(member["name"]) for member in started["members"]]

    def send(self, name: str, route: str | None = None) -> None:
        """What Hermes does with one task: the middleware, then the start of the subagent."""
        task = {"goal": f"{marker(self.sid, name)} Go.", **({"option": route} if route else {})}
        ids = {"session_id": LEAD, "conversation_id": LEAD_CONV, "task_id": "turn"}
        sent, _ = self.ctx.apply_tool_request("delegate_task", {"tasks": [task]}, **ids)
        self.spawn(f"sa-{name}", f"child-{name}", goal=sent["tasks"][0]["goal"])

    def row(self, name: str) -> tuple[str, str | None]:
        rows = {row["name"]: row for row in self.lead(action="status")["roster"]}
        return rows[name]["job"], rows[name].get("route")

    def test_the_status_says_the_job_and_the_route_that_ran(self) -> None:
        self.configure("general", "deep", "review")
        first, second = self.begin("adversary", "adversary")
        self.send(first, "deep")
        self.send(second, "review")
        self.assertEqual(self.row(first), ("Adversary", "deep"))
        self.assertEqual(self.row(second), ("Adversary", "review"))

    def test_in_the_mode_main_each_member_keeps_its_job(self) -> None:
        self.configure("general", "review", mode="main")
        names = self.begin("code", "design", None)
        for name in names:
            self.send(name)
        rows = [self.row(name) for name in names]
        self.assertEqual(rows, [("Coder", "review"), ("Designer", "review"), ("Reviewer", "review")])

    def test_without_a_job_the_word_is_the_route_that_ran(self) -> None:
        self.configure("general", "fast", "deep")
        plain, fast = self.begin(None, "fast")
        self.assertEqual((self.row(plain), self.row(fast)), (("Scout", None), ("fast", None)))
        self.send(plain, "deep")
        self.send(fast, "deep")
        self.assertEqual((self.row(plain), self.row(fast)), (("deep", "deep"), ("deep", "deep")))

    def test_a_dispatch_on_another_route_changes_no_name_role_or_hint(self) -> None:
        self.configure("general", "review")
        (name,) = self.begin("adversary")
        read = "SELECT name, role, option_hint, brief_seq FROM members ORDER BY name"
        with closing(sqlite3.connect(self.ctx.db_path)) as conn:
            before = conn.execute(read).fetchall()
        self.send(name, "review")
        with closing(sqlite3.connect(self.ctx.db_path)) as conn:
            self.assertEqual(conn.execute(read).fetchall(), before)
            self.assertEqual(conn.execute("PRAGMA user_version").fetchone(), (10,))
            runs = conn.execute("SELECT requested_option FROM member_runs").fetchall()
        self.assertEqual(runs, [("review",)])

    def test_the_summary_of_the_lead_names_neither_job_nor_route(self) -> None:
        """So nothing in it can change with the route of a dispatch."""
        said = []
        for route in ("adversary", "review"):
            self.configure("general", "adversary", "review")
            (name,) = self.begin("adversary")
            self.send(name, route)
            self.post("@coordinator [checkpoint] One objection.", f"sa-{name}", f"child-{name}")
            (line,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
            said.append(line["context"].replace(self.sid, "sw_x"))
            self.lead(action="close")
        self.assertEqual(said[0], said[1])
        self.assertIn("1 unread @coordinator", said[0])
        self.assertNotRegex(said[0], "Adversary|Reviewer|review|route")
