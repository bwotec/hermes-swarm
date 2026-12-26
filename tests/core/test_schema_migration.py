"""Tests for SQLite v1/v2->v3 migration, History member_models fields, and Run requested_option."""

from __future__ import annotations

import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from swarm_board.core.board import MEMBER_DISPATCH_ACTION, MemberDispatch, SwarmBoard
from swarm_board.core.db import _SCHEMA_V1_STATEMENTS, SCHEMA_VERSION, SwarmDB
from swarm_board.core.models import (
    COORDINATOR_NAME,
    CheckinRequest,
    MemberSpec,
    RunBinding,
    SwarmBoardError,
    SwarmSpec,
)
from swarm_board.core.projection import read_snapshot

_V1_SEED_SQL: tuple[str, ...] = (
    "INSERT INTO swarms (id, title, goal, plan_json, state, lead_session_id, lead_conversation_id, "
    "surface, profile, head_seq, rev, created_at, updated_at, closed_at) VALUES ('sw_v1', 'V1 Swarm', "
    "'goal', '{}', 'active', 'lead-1', 'conv-1', 'cli', 'default', 1, 2, 100, 101, NULL)",
    "INSERT INTO members (swarm_id, name, role, option_hint, workspace_policy, owned_paths_json, "
    "brief_seq, run_state, subagent_id, child_session_id, killed_at, created_at, updated_at) VALUES "
    "('sw_v1', 'coordinator', 'coordinator', NULL, 'inherit', '[]', NULL, 'running', NULL, NULL, "
    "NULL, 100, 100), "
    "('sw_v1', 'impl-1', 'worker', 'fast', 'inherit', '[]', NULL, 'stopped', 'sa-1', 'cs-1', NULL, 100, 101)",
    "INSERT INTO member_runs (swarm_id, member, subagent_id, child_session_id, delegation_id, started_at, "
    "ended_at, end_status, ended_with_unread, summary_redacted) VALUES "
    "('sw_v1', 'impl-1', 'sa-1', 'cs-1', 'del-1', 100, 101, 'completed', 0, NULL)",
    "INSERT INTO messages (swarm_id, seq, author, kind, text, mentions_json, mention_all, refs_json, "
    "created_at) VALUES ('sw_v1', 1, 'impl-1', 'post', 'v1 hello', '[]', 0, '[]', 101)",
    "INSERT INTO cursors (swarm_id, member, last_read_seq, updated_at) VALUES "
    "('sw_v1', 'coordinator', 0, 100), ('sw_v1', 'impl-1', 1, 101)",
    "INSERT INTO audit_events (swarm_id, at, actor, action, detail_redacted_json) VALUES "
    "('sw_v1', 100, 'coordinator', 'swarm_start', '{\"member_count\":1}')",
)


def _seed_v1_db(path: Path) -> None:
    conn = sqlite3.connect(str(path), isolation_level=None)
    try:
        conn.execute("PRAGMA foreign_keys = ON")
        for stmt in (*_SCHEMA_V1_STATEMENTS, *_V1_SEED_SQL):
            conn.execute(stmt)
        conn.execute("PRAGMA user_version = 1")
    finally:
        conn.close()


class TestSchemaMigrationToV3(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-agy66-mig-", dir="/var/tmp")
        self.root = Path(self._tmpdir.name)

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def _index_list(self, conn: sqlite3.Connection, table: str) -> dict[str, int]:
        rows = conn.execute(f"PRAGMA index_list('{table}')").fetchall()
        return {str(row[1]): int(row[2]) for row in rows}

    def _index_columns(self, conn: sqlite3.Connection, index_name: str) -> tuple[str, ...]:
        rows = conn.execute(f"PRAGMA index_info('{index_name}')").fetchall()
        return tuple(str(row[2]) for row in sorted(rows, key=lambda r: int(r[0])))

    def _seed_v2_db(self, path: Path) -> None:
        conn = sqlite3.connect(str(path), isolation_level=None)
        try:
            conn.execute("PRAGMA foreign_keys = ON")
            for stmt in _SCHEMA_V1_STATEMENTS:
                conn.execute(stmt)
            conn.execute("ALTER TABLE member_runs ADD COLUMN requested_option TEXT")
            conn.execute(
                "INSERT INTO swarms (id, title, goal, plan_json, state, lead_session_id, "
                "lead_conversation_id, surface, profile, head_seq, rev, created_at, updated_at, "
                "closed_at) VALUES ('sw_v2', 'V2 Swarm', 'v2 goal', '{}', 'active', 'lead-2', "
                "'conv-2', 'cli', 'default', 1, 3, 200, 202, NULL)"
            )
            conn.execute(
                "INSERT INTO members (swarm_id, name, role, option_hint, workspace_policy, "
                "owned_paths_json, brief_seq, run_state, subagent_id, child_session_id, "
                "killed_at, created_at, updated_at) VALUES "
                "('sw_v2', 'coordinator', 'coordinator', NULL, 'inherit', '[]', NULL, 'running', "
                "NULL, NULL, NULL, 200, 200), "
                "('sw_v2', 'impl-1', 'worker', 'fast', 'inherit', '[]', NULL, 'stopped', "
                "'sa-2', 'cs-2', NULL, 200, 202)"
            )
            conn.execute(
                "INSERT INTO member_runs (id, swarm_id, member, subagent_id, child_session_id, "
                "delegation_id, requested_option, started_at, ended_at, end_status, "
                "ended_with_unread, summary_redacted) VALUES "
                "(10, 'sw_v2', 'impl-1', 'sa-2', 'cs-2', 'del-10', 'fast', 200, 201, 'completed', 0, NULL), "
                "(11, 'sw_v2', 'impl-1', 'sa-2', 'cs-2', 'del-11', 'deep', 201, 202, 'completed', 0, NULL)"
            )
            conn.execute(
                "INSERT INTO messages (swarm_id, seq, author, kind, text, mentions_json, mention_all, "
                "refs_json, created_at) VALUES ('sw_v2', 1, 'impl-1', 'post', 'v2 hello', '[]', 0, "
                "'[]', 202)"
            )
            conn.execute(
                "INSERT INTO cursors (swarm_id, member, last_read_seq, updated_at) VALUES "
                "('sw_v2', 'coordinator', 0, 200), ('sw_v2', 'impl-1', 1, 202)"
            )
            conn.execute(
                "INSERT INTO audit_events (swarm_id, at, actor, action, detail_redacted_json) VALUES "
                "('sw_v2', 200, 'coordinator', 'swarm_start', '{\"member_count\":1}')"
            )
            conn.execute("PRAGMA user_version = 2")
        finally:
            conn.close()

    def test_v1_migrates_on_first_read_preserves_rows_and_second_open_writes_nothing(self) -> None:
        db_path = self.root / "v1.db"
        _seed_v1_db(db_path)
        self.assertEqual(SwarmDB(db_path).inspect_health().user_version, 1)

        snap = read_snapshot(SwarmDB(db_path), "sw_v1", tail=None, include_audit=True)
        assert snap is not None
        self.assertEqual((SCHEMA_VERSION, SwarmDB(db_path).inspect_health().user_version), (10, 10))
        self.assertEqual(snap.swarm.title, "V1 Swarm")
        self.assertEqual([m.name for m in snap.members], [COORDINATOR_NAME, "impl-1"])
        self.assertEqual(
            [
                (r.id, r.member, r.subagent_id, r.child_session_id, r.delegation_id, r.requested_option)
                for r in snap.runs
            ],
            [(1, "impl-1", "sa-1", "cs-1", "del-1", None)],
        )
        self.assertEqual([m.text for m in snap.messages], ["v1 hello"])
        self.assertEqual({c.member: c.last_read_seq for c in snap.cursors}, {"coordinator": 0, "impl-1": 1})
        self.assertEqual([e.action for e in snap.audit_events], ["swarm_start"])

        watcher = sqlite3.connect(str(db_path))
        try:
            run_indexes = self._index_list(watcher, "member_runs")
            self.assertIn("idx_member_runs_child_session", run_indexes)
            self.assertIn("idx_member_runs_swarm_subagent", run_indexes)
            self.assertEqual(run_indexes["idx_member_runs_swarm_subagent"], 0)
            self.assertEqual(
                self._index_columns(watcher, "idx_member_runs_swarm_subagent"),
                ("swarm_id", "subagent_id", "id"),
            )

            dv_before = int(watcher.execute("PRAGMA data_version").fetchone()[0])
            policy_calls: list[Path] = []
            snap2 = read_snapshot(SwarmDB(db_path, journal_policy=policy_calls.append), "sw_v1", tail=None)
            assert snap2 is not None
            dv_after = int(watcher.execute("PRAGMA data_version").fetchone()[0])
        finally:
            watcher.close()
        self.assertEqual((policy_calls, dv_after), ([], dv_before))

    def test_failed_version_write_rolls_back_requested_option_and_allows_retry(self) -> None:
        path = self.root / "v1.db"
        _seed_v1_db(path)
        db = SwarmDB(path, journal_policy=lambda _: None)
        conn = db._connect()

        def deny_version_write(action: int, name: str | None, value: str | None, *_: object) -> int:
            if action == sqlite3.SQLITE_PRAGMA and name == "user_version" and value is not None:
                return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK

        conn.set_authorizer(deny_version_write)
        with (
            patch.object(db, "_connect", return_value=conn),
            self.assertRaisesRegex(sqlite3.DatabaseError, "not authorized"),
        ):
            db.ensure_initialized()

        watcher = sqlite3.connect(path)
        try:
            self.assertEqual(watcher.execute("PRAGMA user_version").fetchone(), (1,))
            columns = [row[1] for row in watcher.execute("PRAGMA table_info(member_runs)")]
            self.assertNotIn("requested_option", columns)
        finally:
            watcher.close()
        snap = read_snapshot(SwarmDB(path), "sw_v1", tail=None)
        assert snap is not None
        self.assertEqual([(r.subagent_id, r.requested_option) for r in snap.runs], [("sa-1", None)])

    def test_v2_migrates_on_first_read_preserves_rows_and_second_open_writes_nothing(self) -> None:
        db_path = self.root / "v2.db"
        self._seed_v2_db(db_path)
        self.assertEqual(SwarmDB(db_path).inspect_health().user_version, 2)

        pre_check = sqlite3.connect(str(db_path))
        try:
            pre_indexes = self._index_list(pre_check, "member_runs")
        finally:
            pre_check.close()
        self.assertIn("idx_member_runs_child_session", pre_indexes)
        self.assertNotIn("idx_member_runs_swarm_subagent", pre_indexes)

        probe_policy_before: list[Path] = []
        self.assertFalse(SwarmDB(db_path, journal_policy=probe_policy_before.append).open_if_initialized())
        self.assertEqual(probe_policy_before, [])
        self.assertEqual(SwarmDB(db_path).inspect_health().user_version, 2)

        snap = read_snapshot(SwarmDB(db_path), "sw_v2", tail=None, include_audit=True)
        assert snap is not None
        self.assertEqual((SCHEMA_VERSION, SwarmDB(db_path).inspect_health().user_version), (10, 10))
        self.assertEqual((snap.swarm.title, snap.swarm.goal), ("V2 Swarm", "v2 goal"))
        self.assertEqual([m.name for m in snap.members], [COORDINATOR_NAME, "impl-1"])
        self.assertEqual(
            [
                (r.id, r.member, r.subagent_id, r.child_session_id, r.delegation_id, r.requested_option)
                for r in snap.runs
            ],
            [
                (10, "impl-1", "sa-2", "cs-2", "del-10", "fast"),
                (11, "impl-1", "sa-2", "cs-2", "del-11", "deep"),
            ],
        )
        self.assertEqual([m.text for m in snap.messages], ["v2 hello"])
        self.assertEqual({c.member: c.last_read_seq for c in snap.cursors}, {"coordinator": 0, "impl-1": 1})
        self.assertEqual([e.action for e in snap.audit_events], ["swarm_start"])

        watcher = sqlite3.connect(str(db_path))
        try:
            run_indexes = self._index_list(watcher, "member_runs")
            self.assertIn("idx_member_runs_child_session", run_indexes)
            self.assertIn("idx_member_runs_swarm_subagent", run_indexes)
            self.assertEqual(run_indexes["idx_member_runs_swarm_subagent"], 0)
            self.assertEqual(
                self._index_columns(watcher, "idx_member_runs_swarm_subagent"),
                ("swarm_id", "subagent_id", "id"),
            )
            all_indexes = {
                str(row[0])
                for row in watcher.execute("SELECT name FROM sqlite_master WHERE type = 'index'").fetchall()
            }
            self.assertTrue(
                {
                    "idx_swarms_one_active_per_lead",
                    "idx_swarms_active_conversation",
                    "idx_members_subagent",
                    "idx_member_runs_child_session",
                    "idx_member_runs_swarm_subagent",
                    "idx_audit_events_swarm_at",
                }.issubset(all_indexes)
            )

            dv_before = int(watcher.execute("PRAGMA data_version").fetchone()[0])
            probe_policy_after: list[Path] = []
            self.assertTrue(SwarmDB(db_path, journal_policy=probe_policy_after.append).open_if_initialized())
            dv_after_probe = int(watcher.execute("PRAGMA data_version").fetchone()[0])
            self.assertEqual((probe_policy_after, dv_after_probe), ([], dv_before))

            policy_calls: list[Path] = []
            snap2 = read_snapshot(SwarmDB(db_path, journal_policy=policy_calls.append), "sw_v2", tail=None)
            assert snap2 is not None
            dv_after = int(watcher.execute("PRAGMA data_version").fetchone()[0])
        finally:
            watcher.close()
        self.assertEqual((policy_calls, dv_after), ([], dv_before))

    def test_version_8_file_is_refused(self) -> None:
        db_path = self.root / "v8.db"
        conn = sqlite3.connect(str(db_path), isolation_level=None)
        try:
            conn.execute("PRAGMA user_version = 11")
        finally:
            conn.close()
        with self.assertRaises(SwarmBoardError):
            SwarmDB(db_path).ensure_initialized()
        with self.assertRaises(SwarmBoardError):
            read_snapshot(SwarmDB(db_path), "sw_v1")


class TestHistoryAndRequestedOption(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-agy66-mig-", dir="/var/tmp")
        self.board = SwarmBoard(Path(self._tmpdir.name) / "swarm.db", clock=lambda: 1_700_000_000.0)

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def _run_options(self, swarm_id: str, member: str) -> list[str | None]:
        return [r.requested_option for r in self.board.list_member_runs(swarm_id, member=member)]

    def test_history_member_models_present_only_when_set(self) -> None:
        s_plain = self.board.create_swarm(SwarmSpec("Plain", "l1", "c1", members=(MemberSpec("w1"),)))
        self.board.enlist_members(s_plain.id, (MemberSpec("w2"),))
        ev_plain = {e.action: e.detail for e in self.board.list_audit_events(swarm_id=s_plain.id)}
        self.assertEqual(set(ev_plain["swarm_start"]) & {"member_models", "members", "options"}, set())
        self.assertEqual(ev_plain["enlist"], {"members": ["w2"], "count": 1})

        s_mod = self.board.create_swarm(
            SwarmSpec(
                "Modes",
                "l2",
                "c2",
                members=(MemberSpec("a", option="fast"), MemberSpec("b", option=None)),
                member_models="routes",
            )
        )
        self.board.enlist_members(
            s_mod.id,
            (MemberSpec("c", option="general"), MemberSpec("d", option=None)),
            member_models="main",
        )
        ev_mod = {e.action: e.detail for e in self.board.list_audit_events(swarm_id=s_mod.id)}
        self.assertEqual(
            (
                ev_mod["swarm_start"]["member_models"],
                ev_mod["swarm_start"]["members"],
                ev_mod["swarm_start"]["options"],
            ),
            ("routes", ["a", "b"], ["fast", None]),
        )
        self.assertEqual(
            ev_mod["enlist"],
            {"members": ["c", "d"], "count": 2, "member_models": "main", "options": ["general", None]},
        )

    def test_history_member_models_effective_persists_only_when_supplied(self) -> None:
        s_auto = self.board.create_swarm(
            SwarmSpec(
                "Auto",
                "l3",
                "c3",
                members=(MemberSpec("a", option="fast"), MemberSpec("b", option=None)),
                member_models="auto",
            ),
            member_models_effective="routes",
        )
        self.board.enlist_members(
            s_auto.id,
            (MemberSpec("c", option=None),),
            member_models="auto",
            member_models_effective="subagents",
        )
        ev_auto = {e.action: e.detail for e in self.board.list_audit_events(swarm_id=s_auto.id)}
        self.assertEqual(
            (
                ev_auto["swarm_start"]["member_models"],
                ev_auto["swarm_start"]["member_models_effective"],
                ev_auto["swarm_start"]["members"],
                ev_auto["swarm_start"]["options"],
            ),
            ("auto", "routes", ["a", "b"], ["fast", None]),
        )
        self.assertEqual(
            ev_auto["enlist"],
            {
                "members": ["c"],
                "count": 1,
                "member_models": "auto",
                "member_models_effective": "subagents",
                "options": [None],
            },
        )

        # Direct calls omitting member_models_effective omit the key on both events.
        s_no_eff = self.board.create_swarm(
            SwarmSpec("NoEff", "l4", "c4", members=(MemberSpec("m1", option="fast"),), member_models="routes")
        )
        self.board.enlist_members(s_no_eff.id, (MemberSpec("m2", option="fast"),), member_models="routes")
        ev_no_eff = {e.action: e.detail for e in self.board.list_audit_events(swarm_id=s_no_eff.id)}
        self.assertNotIn("member_models_effective", ev_no_eff["swarm_start"])
        self.assertNotIn("member_models_effective", ev_no_eff["enlist"])

        # Direct calls without member_models write no routing metadata even if effective is passed.
        s_plain = self.board.create_swarm(
            SwarmSpec("PlainEff", "l5", "c5", members=(MemberSpec("x"),)),
            member_models_effective="routes",
        )
        self.board.enlist_members(
            s_plain.id,
            (MemberSpec("y"),),
            member_models_effective="subagents",
        )
        ev_plain = {e.action: e.detail for e in self.board.list_audit_events(swarm_id=s_plain.id)}
        self.assertEqual(
            set(ev_plain["swarm_start"]) & {"member_models", "member_models_effective", "members", "options"},
            set(),
        )
        self.assertEqual(ev_plain["enlist"], {"members": ["y"], "count": 1})

    def test_reused_subagent_inherits_only_its_own_swarm_dispatch(self) -> None:
        members = (MemberSpec("worker"),)
        first = self.board.create_swarm(SwarmSpec("First", "l1", "c1", members=members))
        self.board.bind_member_run(first.id, "worker", RunBinding("sa", "cs1"))

        for method in ("bind", "checkin"):
            with self.subTest(method=method):
                swarm = self.board.create_swarm(SwarmSpec(method, method, method, members=members))
                self.board.record_lead_child(parent_session_id=method, subagent_id="sa")
                dispatch = MemberDispatch("worker", "sa", "del", "fast")
                self.board.record_member_dispatches(swarm.id, (dispatch,))
                self.assertEqual(self._run_options(first.id, "worker"), [None])
                if method == "bind":
                    self.board.bind_member_run(swarm.id, "worker", RunBinding("sa", "cs2"))
                else:
                    self.board.checkin_member(swarm.id, "worker", CheckinRequest(method, "sa", "cs3"))
                (run,) = self.board.list_member_runs(swarm.id, member="worker")
                self.assertEqual((run.requested_option, run.delegation_id), ("fast", "del"))

    def test_requested_option_update_inherit_and_missing_subagent(self) -> None:
        members = tuple(MemberSpec(n) for n in ("m1", "m2", "m3", "m4"))
        swarm = self.board.create_swarm(SwarmSpec("Options", "l1", "c1", members=members))
        for sa in ("sa-1", "sa-2", "sa-3"):
            self.board.record_lead_child(parent_session_id="l1", subagent_id=sa)

        r1 = self.board.bind_member_run(swarm.id, "m1", RunBinding("sa-1", "cs-1"))
        self.assertIsNone(r1.requested_option)
        rec = self.board.record_member_dispatches
        self.assertEqual(rec(swarm.id, (MemberDispatch("m1", "sa-1", "d1", " fast "),)), 1)
        self.assertEqual(rec(swarm.id, (MemberDispatch("m1", "sa-1", "d1", "fast"),)), 0)
        self.assertEqual(self._run_options(swarm.id, "m1"), ["fast"])

        rec(
            swarm.id,
            (
                MemberDispatch("m2", "sa-2", "d2", "deep"),
                MemberDispatch("m3", "sa-3", "d3", "cheap"),
                MemberDispatch("m4", None, "d4", "ignored"),
            ),
        )
        self.board.bind_member_run(swarm.id, "m2", RunBinding("sa-2", "cs-2"))
        self.assertEqual(self._run_options(swarm.id, "m2"), ["deep"])

        self.board.checkin_member(swarm.id, "m3", CheckinRequest("c1", "sa-3", "cs-3"))
        self.assertEqual(self._run_options(swarm.id, "m3"), ["cheap"])

        ev = self.board.list_audit_events(swarm_id=swarm.id, order="asc")
        dispatches = {e.detail["member"]: e.detail for e in ev if e.action == MEMBER_DISPATCH_ACTION}
        self.assertEqual(
            dispatches["m1"],
            {"member": "m1", "subagent_id": "sa-1", "delegation_id": "d1", "option": "fast"},
        )
        self.assertEqual(dispatches["m4"], {"member": "m4", "subagent_id": None, "delegation_id": "d4"})


if __name__ == "__main__":
    unittest.main()
