"""A Member can lead other Members; the host says who started whom."""

from __future__ import annotations

import sqlite3
import unittest
from contextlib import closing

from swarm_board.core.models import RunBinding
from tests.core.test_projection import _BoardCase


class LaneCase(_BoardCase):
    """`head` leads `coder` and `solo`, `coder` leads `check`, and the Lead leads `head` and `free`."""

    member_names = ("head", "coder", "solo", "check", "free")

    def setUp(self) -> None:
        super().setUp()
        self.lead_by(coder="head", solo="head", check="coder")

    def lead_by(self, **managers: str | None) -> None:
        """Nothing in the plugin decides who leads whom yet, so a test writes it."""
        with closing(sqlite3.connect(self.db_path)) as conn, conn:
            for name, head in managers.items():
                conn.execute(
                    "UPDATE members SET manager = ? WHERE swarm_id = ? AND name = ?",
                    (head, self.swarm.id, name),
                )

    def start(self, name: str, by: str | None = None) -> None:
        binding = RunBinding(f"sa-{name}", f"cs-{name}", manager_task=f"sa-{by}" if by else None)
        self.board.bind_member_run(self.swarm.id, name, binding, supersede_open=True)

    def act(self, name: str) -> None:
        self.board.record_tool_activity(self.swarm.id, f"sa-{name}", f"cs-{name}")

    def managers(self) -> dict[str, str | None]:
        return {m.name: m.manager for m in self.board.list_members(self.swarm.id) if m.name != "coordinator"}

    def history(self, *actions: str) -> list[tuple[str, dict[str, object]]]:
        rows = self.board.list_audit_events(swarm_id=self.swarm.id, limit=500, order="asc")
        return [(row.actor, dict(row.detail)) for row in rows if row.action in actions]


class TestRetiredManager(LaneCase):
    def test_its_members_become_direct_and_history_says_so(self) -> None:
        self.start("head")
        self.board.kill_member(self.swarm.id, "head")
        self.assertEqual(
            self.managers(), {"head": None, "coder": None, "solo": None, "check": "coder", "free": None}
        )
        self.assertEqual(
            self.history("manager"),
            [
                ("coordinator", {"member": "coder", "from": "head", "to": "coordinator", "why": "retired"}),
                ("coordinator", {"member": "solo", "from": "head", "to": "coordinator", "why": "retired"}),
            ],
        )

    def test_it_ends_no_run(self) -> None:
        self.start("head")
        self.start("coder")
        self.board.kill_member(self.swarm.id, "head")
        self.assertEqual([run.ended_at for run in self.board.list_member_runs(self.swarm.id)], [None, None])

    def test_a_member_that_leads_nobody_writes_no_such_row(self) -> None:
        self.start("free")
        self.board.kill_member(self.swarm.id, "free")
        self.assertEqual(self.history("manager"), [])


if __name__ == "__main__":
    unittest.main()
