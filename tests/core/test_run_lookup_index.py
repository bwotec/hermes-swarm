"""Tests for schema v3 member_runs(swarm_id, subagent_id, id) index and query plans."""

from __future__ import annotations

import re
import sqlite3
import tempfile
import unittest
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any, ClassVar
from unittest import mock

from swarm_board.core.board import RUN_MODEL_ACTION, RunModelReport, SwarmBoard
from swarm_board.core.db import _SCHEMA_V1_STATEMENTS, SCHEMA_VERSION, SwarmDB
from swarm_board.core.models import (
    BusyTimeoutError,
    MemberSpec,
    RunBinding,
    SwarmBoardError,
    SwarmSpec,
)

TARGET_INDEX = "idx_member_runs_swarm_subagent"
EXPECTED_INDEX_COLUMNS = ("swarm_id", "subagent_id", "id")
SEEDED_RUN_COUNT = 100_000

_MEMBER_RUNS_SELECT_RE = re.compile(r"\A\s*SELECT\b.*\bFROM\s+member_runs\b", re.IGNORECASE | re.DOTALL)
_INDEXED_BY_RE = re.compile(r"\bINDEXED\s+BY\b", re.IGNORECASE)
_SCAN_MEMBER_RUNS_RE = re.compile(r"\bSCAN\s+member_runs\b", re.IGNORECASE)
_TEMP_BTREE_RE = re.compile(r"\bTEMP\s+B-TREE\b", re.IGNORECASE)
_SEARCH_MEMBER_RUNS_RE = re.compile(r"\bSEARCH\s+member_runs\b", re.IGNORECASE)
_SEARCH_USING_TARGET_RE = re.compile(
    r"\bSEARCH\s+member_runs\s+USING\s+(?:COVERING\s+)?INDEX\s+"
    r"idx_member_runs_swarm_subagent\s*\(([^)]+)\)",
    re.IGNORECASE,
)
_SWARM_EQ_RE = re.compile(r"\bswarm_id\s*=\s*\?", re.IGNORECASE)
_SUBAGENT_EQ_RE = re.compile(r"\bsubagent_id\s*=\s*\?", re.IGNORECASE)


class _FakeClock:
    def __init__(self, start: float = 1_700_000_000.0) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


@contextmanager
def _traced_statements() -> Iterator[list[str]]:
    """Record every SQL statement executed on sqlite3 connections opened in this block."""
    real_connect = sqlite3.connect
    statements: list[str] = []

    def connect(*args: Any, **kwargs: Any) -> sqlite3.Connection:
        conn: sqlite3.Connection = real_connect(*args, **kwargs)
        conn.set_trace_callback(statements.append)
        return conn

    with mock.patch.object(sqlite3, "connect", connect):
        yield statements


def _member_runs_indexes(conn: sqlite3.Connection) -> dict[str, int]:
    rows = conn.execute("PRAGMA index_list('member_runs')").fetchall()
    return {str(row[1]): int(row[2]) for row in rows}


def _index_columns(conn: sqlite3.Connection, index_name: str) -> tuple[str, ...]:
    rows = conn.execute(f"PRAGMA index_info('{index_name}')").fetchall()
    return tuple(str(row[2]) for row in sorted(rows, key=lambda r: int(r[0])))


def _seed_populated_v2_db(path: Path) -> None:
    conn = sqlite3.connect(str(path), isolation_level=None)
    try:
        conn.execute("PRAGMA foreign_keys = ON")
        for stmt in _SCHEMA_V1_STATEMENTS:
            conn.execute(stmt)
        conn.execute("ALTER TABLE member_runs ADD COLUMN requested_option TEXT")
        conn.execute(
            "INSERT INTO swarms (id, title, goal, plan_json, state, lead_session_id, "
            "lead_conversation_id, surface, profile, head_seq, rev, created_at, updated_at, closed_at) "
            "VALUES ('sw_v2_probe', 'V2 Probe', 'goal', '{}', 'active', 'lead-v2', 'conv-v2', "
            "'cli', 'default', 0, 1, 100, 102, NULL)"
        )
        conn.execute(
            "INSERT INTO members (swarm_id, name, role, option_hint, workspace_policy, "
            "owned_paths_json, brief_seq, run_state, subagent_id, child_session_id, killed_at, "
            "created_at, updated_at) VALUES "
            "('sw_v2_probe', 'coordinator', 'coordinator', NULL, 'inherit', '[]', NULL, 'running', "
            "NULL, NULL, NULL, 100, 100), "
            "('sw_v2_probe', 'impl-1', 'worker', 'fast', 'inherit', '[]', NULL, 'stopped', "
            "'sa-v2', 'cs-v2', NULL, 100, 102)"
        )
        conn.execute(
            "INSERT INTO member_runs (id, swarm_id, member, subagent_id, child_session_id, "
            "delegation_id, requested_option, started_at, ended_at, end_status, ended_with_unread, "
            "summary_redacted) VALUES "
            "(21, 'sw_v2_probe', 'impl-1', 'sa-v2', 'cs-v2', 'del-21', 'fast', 100, 101, "
            "'completed', 0, NULL), "
            "(22, 'sw_v2_probe', 'impl-1', 'sa-v2', 'cs-v2', NULL, 'deep', 101, 102, "
            "'completed', 0, NULL)"
        )
        conn.execute("PRAGMA user_version = 2")
    finally:
        conn.close()


class TestRunLookupIndexFreshAndSemantics(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-run-idx-", dir="/var/tmp")
        self.db_path = Path(self._tmpdir.name) / "swarm.db"
        self.clock = _FakeClock()
        self.board = SwarmBoard(self.db_path, clock=self.clock)

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def test_fresh_creation_sets_v9_and_creates_non_unique_run_lookup_index(self) -> None:
        self.board.db.ensure_initialized()

        health = self.board.inspect_health()
        self.assertEqual(SCHEMA_VERSION, 10)
        self.assertEqual(health.user_version, 10)
        self.assertEqual(health.user_version, SCHEMA_VERSION)

        def _inspect(conn: sqlite3.Connection) -> tuple[dict[str, int], tuple[str, ...]]:
            return _member_runs_indexes(conn), _index_columns(conn, TARGET_INDEX)

        indexes, columns = self.board.db.read(_inspect)
        self.assertIn("idx_member_runs_child_session", indexes)
        self.assertIn(TARGET_INDEX, indexes)
        self.assertEqual(indexes[TARGET_INDEX], 0)
        self.assertEqual(columns, EXPECTED_INDEX_COLUMNS)

    def test_repeated_runs_allowed_and_newest_run_semantics_hold_for_both_callers(self) -> None:
        swarm = self.board.create_swarm(
            SwarmSpec(
                title="Repeated Runs",
                lead_session_id="lead-rep",
                lead_conversation_id="conv-rep",
                members=(MemberSpec(name="impl-1", role="worker"),),
            )
        )
        run1 = self.board.bind_member_run(
            swarm.id,
            "impl-1",
            RunBinding(subagent_id="sa-repeat", child_session_id="cs-repeat", parent_session_id="lead-rep"),
        )
        finished = self.board.finish_member_run("cs-repeat", end_status="completed")
        self.assertIsNotNone(finished)

        self.clock.advance(5)
        run2 = self.board.bind_member_run(
            swarm.id,
            "impl-1",
            RunBinding(subagent_id="sa-repeat", child_session_id="cs-repeat", parent_session_id="lead-rep"),
        )
        self.assertGreater(run2.id, run1.id)

        attached = self.board.attach_delegation_id(
            swarm.id,
            delegation_id="del-newest",
            subagent_ids=("sa-repeat",),
        )
        self.assertEqual(attached, 1)

        runs = self.board.list_member_runs(swarm.id, member="impl-1")
        self.assertEqual(
            [(r.id, r.subagent_id, r.delegation_id) for r in runs],
            [
                (run1.id, "sa-repeat", None),
                (run2.id, "sa-repeat", "del-newest"),
            ],
        )

        # Second attach sees newest Run already populated and does not fall back to the older Run.
        self.assertEqual(
            self.board.attach_delegation_id(
                swarm.id,
                delegation_id="del-other",
                subagent_ids=("sa-repeat",),
            ),
            0,
        )
        runs_after = self.board.list_member_runs(swarm.id, member="impl-1")
        self.assertEqual([r.delegation_id for r in runs_after], [None, "del-newest"])

        recorded = self.board.record_run_models(
            swarm.id,
            (
                RunModelReport(
                    subagent_id="sa-repeat",
                    model="gpt-newest",
                    provider="openrouter",
                    reasoning_effort="high",
                ),
            ),
        )
        self.assertEqual(recorded, 1)

        model_events = [
            ev
            for ev in self.board.list_audit_events(swarm_id=swarm.id, order="asc")
            if ev.action == RUN_MODEL_ACTION
        ]
        self.assertEqual(len(model_events), 1)
        self.assertEqual(model_events[0].actor, "impl-1")
        self.assertEqual(
            (
                model_events[0].detail.get("run_id"),
                model_events[0].detail.get("model"),
                model_events[0].detail.get("provider"),
                model_events[0].detail.get("reasoning_effort"),
            ),
            (run2.id, "gpt-newest", "openrouter", "high"),
        )


class TestRunLookupIndexProbeAndMigration(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-run-probe-", dir="/var/tmp")
        self.root = Path(self._tmpdir.name)

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def test_populated_v2_optional_probe_refuses_then_normal_read_upgrades_to_v3(self) -> None:
        db_path = self.root / "populated-v2.db"
        _seed_populated_v2_db(db_path)
        bytes_before = db_path.read_bytes()

        probe_policy_before: list[Path] = []
        v2_probe = SwarmDB(db_path, journal_policy=probe_policy_before.append)
        self.assertFalse(v2_probe.open_if_initialized())
        self.assertEqual(probe_policy_before, [])
        self.assertEqual(v2_probe.inspect_health().user_version, 2)
        self.assertEqual(db_path.read_bytes(), bytes_before)

        raw_check = sqlite3.connect(str(db_path))
        try:
            self.assertNotIn(TARGET_INDEX, _member_runs_indexes(raw_check))
        finally:
            raw_check.close()

        # Normal read initializes/upgrades v2 -> v8 in place while preserving rows and ids.
        upgrade_policy: list[Path] = []
        upgraded_db = SwarmDB(db_path, journal_policy=upgrade_policy.append)

        def _read_rows_and_indexes(
            conn: sqlite3.Connection,
        ) -> tuple[list[tuple[int, str, str | None, str | None]], dict[str, int], tuple[str, ...]]:
            rows = conn.execute(
                "SELECT id, member, delegation_id, requested_option FROM member_runs ORDER BY id ASC"
            ).fetchall()
            parsed = [
                (
                    int(r[0]),
                    str(r[1]),
                    str(r[2]) if r[2] is not None else None,
                    str(r[3]) if r[3] is not None else None,
                )
                for r in rows
            ]
            return parsed, _member_runs_indexes(conn), _index_columns(conn, TARGET_INDEX)

        rows_after, indexes_after, columns_after = upgraded_db.read(_read_rows_and_indexes)
        self.assertEqual(upgrade_policy, [db_path])
        self.assertEqual(upgraded_db.inspect_health().user_version, 10)
        self.assertEqual(
            rows_after,
            [(21, "impl-1", "del-21", "fast"), (22, "impl-1", None, "deep")],
        )
        self.assertIn("idx_member_runs_child_session", indexes_after)
        self.assertIn(TARGET_INDEX, indexes_after)
        self.assertEqual(indexes_after[TARGET_INDEX], 0)
        self.assertEqual(columns_after, EXPECTED_INDEX_COLUMNS)

        # After upgrade, open_if_initialized() returns True without running policy or writing.
        watcher = sqlite3.connect(str(db_path))
        try:
            dv_before = int(watcher.execute("PRAGMA data_version").fetchone()[0])
            probe_policy_after: list[Path] = []
            v3_probe = SwarmDB(db_path, journal_policy=probe_policy_after.append)
            self.assertTrue(v3_probe.open_if_initialized())
            dv_after = int(watcher.execute("PRAGMA data_version").fetchone()[0])
        finally:
            watcher.close()
        self.assertEqual((probe_policy_after, dv_after), ([], dv_before))

    def test_future_v8_refused_by_probe_ensure_and_read(self) -> None:
        v4_path = self.root / "future-v8.db"
        conn = sqlite3.connect(str(v4_path), isolation_level=None)
        try:
            conn.execute("PRAGMA user_version = 11")
        finally:
            conn.close()

        with self.subTest(method="open_if_initialized"):
            db = SwarmDB(v4_path, busy_timeout_ms=50, max_retries=0)
            with self.assertRaises(SwarmBoardError) as raised:
                db.open_if_initialized()
            self.assertNotIsInstance(raised.exception, BusyTimeoutError)

        with self.subTest(method="ensure_initialized"):
            db = SwarmDB(v4_path, busy_timeout_ms=50, max_retries=0)
            with self.assertRaises(SwarmBoardError) as raised:
                db.ensure_initialized()
            self.assertNotIsInstance(raised.exception, BusyTimeoutError)

        with self.subTest(method="read"):
            db = SwarmDB(v4_path, busy_timeout_ms=50, max_retries=0)
            with self.assertRaises(SwarmBoardError) as raised:
                db.read(lambda c: c.execute("SELECT 1").fetchone())
            self.assertNotIsInstance(raised.exception, BusyTimeoutError)


class TestRunLookupQueryPlan(unittest.TestCase):
    """Verify EXPLAIN QUERY PLAN for both real callers on one 100,000-Run fixture."""

    _tmpdir: ClassVar[tempfile.TemporaryDirectory[str]]
    db_path: ClassVar[Path]
    board: ClassVar[SwarmBoard]
    active_swarm_id: ClassVar[str]

    @classmethod
    def setUpClass(cls) -> None:
        cls._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-run-plan-", dir="/var/tmp")
        cls.addClassCleanup(cls._tmpdir.cleanup)
        cls.db_path = Path(cls._tmpdir.name) / "seeded-100k.db"
        clock = _FakeClock()
        cls.board = SwarmBoard(cls.db_path, clock=clock)

        active = cls.board.create_swarm(
            SwarmSpec(
                title="Active 100k Fixture",
                lead_session_id="lead-active",
                lead_conversation_id="conv-active",
                members=(MemberSpec(name="impl-1", role="worker"),),
            )
        )
        other = cls.board.create_swarm(
            SwarmSpec(
                title="Closed 100k Fixture",
                lead_session_id="lead-other",
                lead_conversation_id="conv-other",
                members=(MemberSpec(name="impl-1", role="worker"),),
            )
        )
        cls.board.close_swarm(other.id)
        cls.active_swarm_id = active.id

        half = SEEDED_RUN_COUNT // 2

        def _bulk_seed(conn: sqlite3.Connection) -> None:
            active_rows = (
                (active.id, "impl-1", f"sa-active-{i}", f"cs-active-{i}", 1000 + i, 1001 + i, "completed", 0)
                for i in range(half)
            )
            other_rows = (
                (other.id, "impl-1", f"sa-other-{i}", f"cs-other-{i}", 2000 + i, 2001 + i, "completed", 0)
                for i in range(SEEDED_RUN_COUNT - half)
            )
            sql = (
                "INSERT INTO member_runs "
                "(swarm_id, member, subagent_id, child_session_id, started_at, ended_at, "
                "end_status, ended_with_unread) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
            )
            conn.executemany(sql, active_rows)
            conn.executemany(sql, other_rows)

        cls.board.db.write_transaction(_bulk_seed)

    def _explain_details(self, sql: str) -> list[str]:
        def _query(conn: sqlite3.Connection) -> list[str]:
            rows = conn.execute(f"EXPLAIN QUERY PLAN {sql}").fetchall()
            return [str(row[3]) for row in rows]

        return self.board.db.read(_query)

    def _assert_caller_plan_uses_index(
        self,
        *,
        caller: str,
        expected_subagent_id: str,
        statements: list[str],
    ) -> None:
        selects = [stmt for stmt in statements if _MEMBER_RUNS_SELECT_RE.search(stmt)]
        self.assertEqual(
            len(selects),
            1,
            f"{caller} must execute exactly one SELECT against member_runs; saw {selects!r}",
        )
        sql = selects[0]
        self.assertIn(expected_subagent_id, sql, f"{caller} SELECT did not target {expected_subagent_id!r}")
        self.assertIsNone(
            _INDEXED_BY_RE.search(sql),
            f"{caller} SELECT must not force INDEXED BY: {sql!r}",
        )

        details = self._explain_details(sql)
        self.assertTrue(details, f"{caller} EXPLAIN QUERY PLAN returned no rows for {sql!r}")

        plan_context = f"caller={caller} sql={sql!r} plan={details!r}"
        self.assertEqual(
            [d for d in details if _SCAN_MEMBER_RUNS_RE.search(d)],
            [],
            f"unexpected table SCAN on member_runs ({plan_context})",
        )
        self.assertEqual(
            [d for d in details if _TEMP_BTREE_RE.search(d)],
            [],
            f"unexpected TEMP B-TREE sort for ORDER BY ({plan_context})",
        )

        search_rows = [d for d in details if _SEARCH_MEMBER_RUNS_RE.search(d)]
        self.assertEqual(
            len(search_rows),
            1,
            f"expected exactly one SEARCH member_runs row ({plan_context})",
        )
        match = _SEARCH_USING_TARGET_RE.search(search_rows[0])
        self.assertIsNotNone(
            match,
            f"SEARCH member_runs must use {TARGET_INDEX} ({plan_context})",
        )
        assert match is not None
        constraint = match.group(1)
        self.assertIsNotNone(
            _SWARM_EQ_RE.search(constraint),
            f"index constraint must bind swarm_id=? ({plan_context})",
        )
        self.assertIsNotNone(
            _SUBAGENT_EQ_RE.search(constraint),
            f"index constraint must bind subagent_id=? ({plan_context})",
        )

    def test_seeded_fixture_has_100000_valid_runs(self) -> None:
        def _check(conn: sqlite3.Connection) -> tuple[int, list[tuple[Any, ...]]]:
            count = int(conn.execute("SELECT COUNT(*) FROM member_runs").fetchone()[0])
            fk_issues = [tuple(r) for r in conn.execute("PRAGMA foreign_key_check").fetchall()]
            return count, fk_issues

        count, fk_issues = self.board.db.read(_check)
        self.assertEqual(count, SEEDED_RUN_COUNT)
        self.assertEqual(fk_issues, [])

    def test_attach_delegation_id_miss_uses_run_lookup_index(self) -> None:
        with _traced_statements() as statements:
            updated = self.board.attach_delegation_id(
                self.active_swarm_id,
                delegation_id="del-miss",
                subagent_ids=("sa-missing-attach",),
            )
        self.assertEqual(updated, 0)
        self._assert_caller_plan_uses_index(
            caller="attach_delegation_id",
            expected_subagent_id="sa-missing-attach",
            statements=statements,
        )

    def test_record_run_models_miss_uses_run_lookup_index(self) -> None:
        with _traced_statements() as statements:
            written = self.board.record_run_models(
                self.active_swarm_id,
                (RunModelReport(subagent_id="sa-missing-model", model="gpt-test"),),
            )
        self.assertEqual(written, 0)
        self._assert_caller_plan_uses_index(
            caller="record_run_models",
            expected_subagent_id="sa-missing-model",
            statements=statements,
        )


if __name__ == "__main__":
    unittest.main()
