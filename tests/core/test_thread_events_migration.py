"""Migration from schema v3: new event/key tables keep every row and give old Swarms no events."""

from __future__ import annotations

import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core.board import SwarmBoard
from swarm_board.core.db import _SCHEMA_V1_STATEMENTS, SCHEMA_VERSION, SwarmDB
from swarm_board.core.models import MemberSpec, MessageDraft, RunBinding, SwarmSpec

LEGACY_PLAN = {
    "goal": "Legacy work",
    "threads": [
        {
            "title": "Legacy thread",
            "tasks": [{"title": "Ship legacy", "owner": "impl-1"}],
        }
    ],
}
ORIGINAL_TABLES = ("swarms", "members", "member_runs", "messages", "cursors", "audit_events")


def _create_v3_store(path: Path) -> None:
    """A real schema-v3 store built from the previous schema DDL and rows (no mocks)."""
    conn = sqlite3.connect(str(path), isolation_level=None)
    try:
        conn.execute("PRAGMA foreign_keys = ON")
        for statement in _SCHEMA_V1_STATEMENTS:
            conn.execute(statement)
        # Schema v2: requested_option on Runs. Schema v3: the run lookup index.
        conn.execute("ALTER TABLE member_runs ADD COLUMN requested_option TEXT")
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_member_runs_swarm_subagent "
            "ON member_runs(swarm_id, subagent_id, id)"
        )
        plan_json = json.dumps(LEGACY_PLAN, separators=(",", ":"))
        conn.execute(
            "INSERT INTO swarms (id, title, goal, plan_json, state, lead_session_id, "
            "lead_conversation_id, surface, profile, head_seq, rev, created_at, updated_at, "
            "closed_at) VALUES ('sw_v3', 'V3 Swarm', 'v3 goal', ?, 'active', 'lead-3', "
            "'conv-3', 'cli', 'default', 1, 2, 300, 302, NULL)",
            (plan_json,),
        )
        conn.execute(
            "INSERT INTO members (swarm_id, name, role, option_hint, workspace_policy, "
            "owned_paths_json, brief_seq, run_state, subagent_id, child_session_id, "
            "killed_at, created_at, updated_at) VALUES "
            "('sw_v3', 'coordinator', 'coordinator', NULL, 'inherit', '[]', NULL, 'running', "
            "NULL, NULL, NULL, 300, 300), "
            "('sw_v3', 'impl-1', 'worker', 'fast', 'inherit', '[]', NULL, 'stopped', "
            "'sa-v3', 'cs-v3', NULL, 300, 302)"
        )
        conn.execute(
            "INSERT INTO member_runs (id, swarm_id, member, subagent_id, child_session_id, "
            "delegation_id, requested_option, started_at, ended_at, end_status, "
            "ended_with_unread, summary_redacted) VALUES "
            "(31, 'sw_v3', 'impl-1', 'sa-v3', 'cs-v3', 'del-31', 'fast', 300, 302, "
            "'completed', 0, NULL)"
        )
        conn.execute(
            "INSERT INTO messages (swarm_id, seq, author, kind, text, mentions_json, "
            "mention_all, refs_json, created_at) VALUES ('sw_v3', 1, 'impl-1', 'post', "
            "'v3 hello', '[]', 0, '[]', 302)"
        )
        conn.execute(
            "INSERT INTO cursors (swarm_id, member, last_read_seq, updated_at) VALUES "
            "('sw_v3', 'coordinator', 0, 300), ('sw_v3', 'impl-1', 1, 302)"
        )
        conn.execute(
            "INSERT INTO audit_events (swarm_id, at, actor, action, detail_redacted_json) VALUES "
            "('sw_v3', 300, 'coordinator', 'swarm_start', '{\"member_count\":1}')"
        )
        conn.execute("PRAGMA user_version = 3")
    finally:
        conn.close()


def _table_rows(path: Path, table: str) -> list[tuple[object, ...]]:
    conn = sqlite3.connect(str(path))
    try:
        order = {
            "swarms": "id",
            "members": "swarm_id, name",
            "member_runs": "id",
            "messages": "swarm_id, seq",
            "cursors": "swarm_id, member",
            "audit_events": "id",
            "thread_events": "id",
            "plan_keys": "swarm_id, thread_key, task_key",
        }[table]
        return [tuple(row) for row in conn.execute(f"SELECT * FROM {table} ORDER BY {order}").fetchall()]
    finally:
        conn.close()


def _tables(path: Path) -> set[str]:
    conn = sqlite3.connect(str(path))
    try:
        return {
            str(row[0])
            for row in conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
            ).fetchall()
        }
    finally:
        conn.close()


def _columns(path: Path, table: str) -> list[str]:
    conn = sqlite3.connect(str(path))
    try:
        return [str(row[1]) for row in conn.execute(f"PRAGMA table_info('{table}')").fetchall()]
    finally:
        conn.close()


class _StepClock:
    def __init__(self, now: float) -> None:
        self.now = now

    def __call__(self) -> float:
        return self.now


class TestThreadEventsMigration(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-t431-mig-", dir="/var/tmp")
        self.db_path = Path(self._tmpdir.name) / "swarm.db"

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def test_v3_store_opens_as_v10_keeps_every_row_and_gives_old_swarms_no_events(self) -> None:
        _create_v3_store(self.db_path)
        rows_before = {table: _table_rows(self.db_path, table) for table in ORIGINAL_TABLES}
        self.assertEqual(SwarmDB(self.db_path).inspect_health().user_version, 3)
        self.assertEqual(_tables(self.db_path), set(ORIGINAL_TABLES))

        ctx = ApiContext(db_path=self.db_path, clock=lambda: 500.0)
        response = dispatch(ctx, "GET", "/swarms/sw_v3", {})
        self.assertEqual(response.status, 200, response.body)
        detail = response.body

        self.assertEqual(SCHEMA_VERSION, 10)
        self.assertEqual(SwarmDB(self.db_path).inspect_health().user_version, 10)
        self.assertEqual(
            _tables(self.db_path),
            {
                *ORIGINAL_TABLES,
                "thread_events",
                "plan_keys",
                "decisions",
                "decision_images",
                "read_receipts",
                "post_keys",
                "post_pictures",
            },
        )
        self.assertEqual(
            _columns(self.db_path, "thread_events"),
            ["id", "swarm_id", "thread_key", "task_key", "kind", "at"],
        )
        self.assertEqual(
            _columns(self.db_path, "plan_keys"),
            [
                "swarm_id",
                "thread_key",
                "task_key",
                "position",
                "thread_identity",
                "task_identity",
                "task_has_id",
            ],
        )

        # Every existing row of the six previous tables survives the migration unchanged; the new
        # eligibility marker defaults to 0 for the migrated Swarm.
        for table in ORIGINAL_TABLES:
            rows_after = _table_rows(self.db_path, table)
            if table in ("members", "member_runs"):
                self.assertEqual(rows_after, [(*row, None) for row in rows_before[table]])
            elif table == "swarms":
                self.assertEqual([tuple(row[:-1]) for row in rows_after], rows_before[table])
                self.assertEqual({row[-1] for row in rows_after}, {0})
            else:
                self.assertEqual(rows_after, rows_before[table], table)
        conn = sqlite3.connect(str(self.db_path))
        try:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM thread_events").fetchone()[0], 0)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM plan_keys").fetchone()[0], 0)
        finally:
            conn.close()

        # The old Swarm's Plan shows its identities, each with no recorded event (null).
        self.assertEqual((detail["plan"], detail["thread_times"]), (LEGACY_PLAN, {"Legacy thread": None}))

    def test_reads_and_repeated_opens_write_no_events_or_changes(self) -> None:
        _create_v3_store(self.db_path)
        ctx = ApiContext(db_path=self.db_path, clock=lambda: 500.0)
        first = dispatch(ctx, "GET", "/swarms/sw_v3", {})
        self.assertEqual(first.status, 200, first.body)
        snapshot = {table: _table_rows(self.db_path, table) for table in ORIGINAL_TABLES}
        conn = sqlite3.connect(str(self.db_path))
        try:
            dv_before = int(conn.execute("PRAGMA data_version").fetchone()[0])
        finally:
            conn.close()

        for _ in range(3):
            again = dispatch(ctx, "GET", "/swarms/sw_v3", {})
            self.assertEqual(again.status, 200, again.body)
            self.assertEqual(again.body["thread_times"], {"Legacy thread": None})
            self.assertEqual(dispatch(ctx, "GET", "/swarms", {}).status, 200)
            self.assertEqual(dispatch(ctx, "GET", "/swarms/sw_v3/raw", {}).status, 200)

        for table in (*ORIGINAL_TABLES, "thread_events", "plan_keys"):
            self.assertEqual(_table_rows(self.db_path, table), snapshot.get(table, []), table)
        conn = sqlite3.connect(str(self.db_path))
        try:
            self.assertEqual(int(conn.execute("PRAGMA data_version").fetchone()[0]), dv_before)
        finally:
            conn.close()

    def test_legacy_swarm_stays_timeless_after_writes_while_new_swarm_records(self) -> None:
        _create_v3_store(self.db_path)
        clock = _StepClock(10_000.0)
        board = SwarmBoard(self.db_path, clock=clock)
        ctx = ApiContext(db_path=self.db_path, clock=clock)
        first = dispatch(ctx, "GET", "/swarms/sw_v3", {})
        self.assertEqual(first.status, 200, first.body)
        self.assertEqual(first.body["thread_times"], {"Legacy thread": None})

        clock.now += 10
        board.update_plan(
            "sw_v3",
            {
                "goal": "Legacy work",
                "threads": [
                    {"title": "Legacy thread v2", "tasks": [{"title": "Ship legacy", "owner": "impl-1"}]}
                ],
            },
        )
        clock.now += 10
        board.enlist_members("sw_v3", (MemberSpec("impl-2", thread="Legacy thread v2"),))
        clock.now += 10
        board.bind_member_run("sw_v3", "impl-2", RunBinding("sa-2", "cs-2"))
        clock.now += 10
        board.post_message("sw_v3", MessageDraft(author="impl-2", text="[done] shipped"))

        conn = sqlite3.connect(str(self.db_path))
        try:
            event_sql = "SELECT COUNT(*) FROM thread_events WHERE swarm_id = ?"
            event_count = int(conn.execute(event_sql, ("sw_v3",)).fetchone()[0])
            key_count = int(
                conn.execute("SELECT COUNT(*) FROM plan_keys WHERE swarm_id = ?", ("sw_v3",)).fetchone()[0]
            )
        finally:
            conn.close()
        self.assertEqual((event_count, key_count), (0, 0))
        conn = sqlite3.connect(str(self.db_path))
        try:
            enabled = conn.execute(
                "SELECT thread_times_enabled FROM swarms WHERE id = ?", ("sw_v3",)
            ).fetchone()[0]
        finally:
            conn.close()
        self.assertEqual(int(enabled), 0)
        after = dispatch(ctx, "GET", "/swarms/sw_v3", {})
        self.assertEqual(after.status, 200, after.body)
        self.assertEqual(after.body["thread_times"], {"Legacy thread v2": None})

        clock.now = 20_000.0
        fresh = board.create_swarm(
            SwarmSpec(
                title="Fresh",
                lead_session_id="lead-fresh",
                lead_conversation_id="conv-fresh",
                goal="Fresh work",
                plan={
                    "threads": [
                        {"title": "Fresh thread", "tasks": [{"title": "Fresh task", "owner": "impl-1"}]}
                    ]
                },
                members=(MemberSpec("impl-1"),),
            )
        )
        clock.now += 10
        fresh_start = int(clock.now)
        board.bind_member_run(fresh.id, "impl-1", RunBinding("sa-fresh", "cs-fresh"))
        fresh_detail = dispatch(ctx, "GET", f"/swarms/{fresh.id}", {})
        self.assertEqual(fresh_detail.status, 200, fresh_detail.body)
        self.assertEqual(fresh_detail.body["thread_times"]["Fresh thread"]["start"], fresh_start)


if __name__ == "__main__":
    unittest.main()
