"""Member tool liveness through registered hooks, SQLite and detail polling."""

import sqlite3
from typing import Any
from unittest.mock import patch

from swarm_board.api.handlers import ApiContext, dispatch
from tests.core.test_run_lookup_index import _traced_statements
from tests.hermes.test_hooks import HookTestCase


class TestToolActivity(HookTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.sid = self.start_swarm()
        self.spawn("sa-0-impl", "child", goal=f"[swarm:{self.sid} member:impl-1] Work")

    def tool(self, session: str = "child", task: str = "sa-0-impl") -> None:
        self.assertEqual(
            self.ctx.fire(
                "post_tool_call",
                session_id=session,
                task_id=task,
                tool_name="terminal",
                args={"session_id": "child", "task_id": "sa-0-impl"},
            ),
            [None],
        )

    def detail(self, **query: str) -> dict[str, Any]:
        ctx = ApiContext(db_path=self.db_path, clock=self.ctx.clock)
        response = dispatch(ctx, "GET", f"/swarms/{self.sid}", query)
        self.assertEqual(response.status, 200, response.body)
        return dict(response.body)

    def status(self) -> str:
        return next(
            str(row["status"]) for row in self.detail()["overview"]["members"] if row["name"] == "impl-1"
        )

    def test_later_of_activity_and_post_controls_working(self) -> None:
        self.ctx.clock.advance(300)
        self.assertTrue(self.post("Started", "sa-0-impl", "child")["ok"])
        self.ctx.clock.advance(2040)
        self.assertEqual(self.status(), "needs_attention")
        rev = self.detail()["rev"]
        self.tool()
        active = int(self.ctx.clock())
        self.ctx.clock.advance(60)
        self.assertEqual(self.status(), "working")
        self.assertEqual(self.detail(rev=str(rev))["runs"][0]["last_activity_at"], active)
        self.ctx.clock.advance(840)
        self.assertEqual(self.status(), "working")
        self.ctx.clock.advance(1)
        self.assertEqual(self.status(), "needs_attention")
        self.assertTrue(self.post("Still working", "sa-0-impl", "child")["ok"])
        self.assertEqual(self.status(), "working")

    def test_burst_throttled_per_run_including_checkin(self) -> None:
        self.spawn("sa-1-rev", "", goal=f"[swarm:{self.sid} member:rev-1]")
        self.assertTrue(self.checkin("rev-1", "sa-1-rev", "other", swarm_id=self.sid)["ok"])
        with _traced_statements() as statements:
            self.tool()
            self.tool("other", "sa-1-rev")
            self.ctx.clock.advance(59)
            for _ in range(100):
                self.tool()
            self.assertEqual(statements.count("BEGIN IMMEDIATE"), 2)
            self.ctx.clock.advance(1)
            self.tool()
            self.assertEqual(statements.count("BEGIN IMMEDIATE"), 3)

    def test_foreign_or_closed_session_cannot_write(self) -> None:
        before = self.dump()
        with patch.object(sqlite3, "connect", wraps=sqlite3.connect) as connect:
            self.tool("foreign")
            connect.assert_called_once()
            connect.reset_mock()
            for i in range(100):
                self.tool(f"foreign-{i}")
            self.tool(task="wrong")
            connect.assert_not_called()
        self.assertEqual(self.dump(), before)
        self.core().finish_member_run("child")
        before = self.dump()
        self.tool()
        self.assertEqual(self.dump(), before)

    def test_store_failure_does_not_escape(self) -> None:
        before = self.dump()
        with patch.object(sqlite3, "connect", side_effect=sqlite3.OperationalError) as connect:
            self.tool()
            self.assertTrue(connect.called)
        self.assertEqual(self.dump(), before)
