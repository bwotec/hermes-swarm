"""Activity from surviving Member sessions after a gateway restart."""

import sqlite3
from contextlib import closing
from unittest.mock import patch

from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.hermes import hooks
from tests.hermes.test_hooks import HookTestCase


class TestActivityRestart(HookTestCase):
    def start_child(self) -> None:
        self.sid = self.start_swarm()
        self.spawn("sa-0-impl", "child", goal=f"[swarm:{self.sid} member:impl-1] Work")

    def tool(self, session: str = "child", task: str = "sa-0-impl") -> None:
        result = self.ctx.fire("post_tool_call", session_id=session, task_id=task, tool_name="terminal")
        self.assertEqual(result, [None])

    def test_missing_database_is_never_opened(self) -> None:
        with patch.object(sqlite3, "connect", wraps=sqlite3.connect) as connect:
            self.tool()
            connect.assert_not_called()
        self.assertEqual(list(self.root.iterdir()), [])

    def test_missing_file_does_not_consume_first_miss_or_reset_throttle(self) -> None:
        self.tool("foreign")
        self.start_child()
        self.tool()
        with patch.object(sqlite3, "connect", wraps=sqlite3.connect) as connect:
            self.tool("foreign")
            connect.assert_called_once()
            connect.reset_mock()
            self.ctx.clock.advance(59)
            self.tool()
            connect.assert_not_called()

    def test_single_read_sees_committed_wal_run_during_write(self) -> None:
        self.sid = self.start_swarm()
        with closing(sqlite3.connect(self.db_path)) as writer:
            self.assertEqual(writer.execute("PRAGMA journal_mode = WAL").fetchone(), ("wal",))
            self.spawn("sa-0-impl", "child", goal=f"[swarm:{self.sid} member:impl-1] Work")
            writer.execute("BEGIN IMMEDIATE")
            with patch.dict(hooks._ACTIVITY, clear=True):
                with patch.object(sqlite3, "connect", wraps=sqlite3.connect) as connect:
                    self.tool("foreign")
                    connect.assert_called_once()
                writer.rollback()
                self.tool()
                (run,) = self.core().list_member_runs(self.sid, member="impl-1")
                self.assertEqual(run.last_activity_at, int(self.ctx.clock()))

    def test_failed_read_retries_only_after_sixty_seconds(self) -> None:
        self.start_child()
        before = self.dump()
        with patch.dict(hooks._ACTIVITY, clear=True):
            busy = sqlite3.OperationalError("database is locked")
            with patch.object(sqlite3, "connect", side_effect=busy) as connect:
                self.tool()
                self.ctx.clock.advance(59)
                self.tool("other")
                connect.assert_called_once()
                self.assertEqual(connect.call_args.kwargs["timeout"], 0.05)
            self.tool()
            self.assertEqual(self.dump(), before)
            self.ctx.clock.advance(1)
            self.tool()
            (run,) = self.core().list_member_runs(self.sid, member="impl-1")
            self.assertEqual(run.last_activity_at, int(self.ctx.clock()))

    def test_first_miss_restores_all_swarms_without_rebinding(self) -> None:
        self.start_child()
        other = self.start_swarm(lead="second", conv="other")
        self.spawn("sa-1", "peer", parent="second", goal=f"[swarm:{other} member:impl-1]")
        before = self.dump()
        with patch.dict(hooks._ACTIVITY, clear=True):
            self.tool("foreign")
            self.tool(task="wrong")
            self.assertEqual(self.dump(), before)
            self.tool()
            self.tool("peer", "sa-1")
            for sid in (self.sid, other):
                (run,) = self.core().list_member_runs(sid, member="impl-1")
                self.assertEqual(run.last_activity_at, int(self.ctx.clock()))
            self.ctx.clock.advance(59)
            with patch.object(sqlite3, "connect", wraps=sqlite3.connect) as connect:
                self.tool()
                self.tool("peer", "sa-1")
                connect.assert_not_called()

    def test_kill_and_close_after_rebuild_prevent_activity(self) -> None:
        self.start_child()
        other = self.start_swarm(lead="second", conv="other")
        self.spawn("sa-2", "closed", parent="second", goal=f"[swarm:{other} member:impl-1]")
        with patch.dict(hooks._ACTIVITY, clear=True):
            self.tool("foreign")
            self.core().kill_member(self.sid, "impl-1")
            self.core().close_swarm(other)
            before = self.dump()
            self.tool()
            self.tool("closed", "sa-2")
            for sid in (self.sid, other):
                with self.subTest(swarm=sid):
                    (run,) = self.core().list_member_runs(sid, member="impl-1")
                    self.assertIsNone(run.last_activity_at)
            self.assertEqual(self.dump(), before)

    def test_restart_excludes_killed_closed_and_finished_runs(self) -> None:
        self.start_child()
        self.spawn("sa-1", "peer", goal=f"[swarm:{self.sid} member:rev-1]")
        self.core().kill_member(self.sid, "impl-1")
        self.core().finish_member_run("peer")
        other = self.start_swarm(lead="second", conv="other")
        self.spawn("sa-2", "closed", parent="second", goal=f"[swarm:{other} member:impl-1]")
        self.core().close_swarm(other)
        before = self.dump()
        with patch.dict(hooks._ACTIVITY, clear=True):
            self.tool("foreign")
            with patch.object(sqlite3, "connect", wraps=sqlite3.connect) as connect:
                self.tool()
                self.tool("peer", "sa-1")
                self.tool("closed", "sa-2")
                connect.assert_not_called()
        self.assertEqual(self.dump(), before)

    def test_restart_restores_activity_and_working_status(self) -> None:
        self.start_child()
        self.ctx.clock.advance(300)
        self.assertTrue(self.post("Started", "sa-0-impl", "child")["ok"])
        self.ctx.clock.advance(2040)
        with patch.dict(hooks._ACTIVITY, clear=True):
            self.tool()
        (run,) = self.core().list_member_runs(self.sid, member="impl-1")
        self.assertEqual(run.last_activity_at, int(self.ctx.clock()))
        self.ctx.clock.advance(60)
        ctx = ApiContext(db_path=self.db_path, clock=self.ctx.clock)
        detail = dispatch(ctx, "GET", f"/swarms/{self.sid}", {})
        members = detail.body["overview"]["members"]
        self.assertEqual(next(m["status"] for m in members if m["name"] == "impl-1"), "working")
