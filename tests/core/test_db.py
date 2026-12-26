"""Tests for lazy SQLite schema initialization, locking, and stdlib purity."""

from __future__ import annotations

import ast
import errno
import os
import re
import sqlite3
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
from collections.abc import Callable, Iterator
from contextlib import closing, contextmanager
from pathlib import Path
from typing import Any
from unittest import mock

from swarm_board.core.board import SwarmBoard
from swarm_board.core.db import _SCHEMA_V1_STATEMENTS, SCHEMA_VERSION, SwarmDB, _sleep_backoff
from swarm_board.core.models import (
    COORDINATOR_NAME,
    BusyTimeoutError,
    MessageDraft,
    ReadQuery,
    SwarmBoardError,
    SwarmSpec,
)

EXPECTED_TABLES = frozenset(
    {
        "swarms",
        "members",
        "member_runs",
        "messages",
        "cursors",
        "audit_events",
        "thread_events",
        "plan_keys",
        "decisions",
        "decision_images",
        "read_receipts",
        "post_keys",
        "post_pictures",
    }
)
_SETS_JOURNAL_MODE = re.compile(r"journal_mode\s*=", re.IGNORECASE)


def keep_journal_mode(path: Path) -> None:
    """A policy that leaves the file in its current mode, as Hermes does when it refuses WAL."""
    _ = path


def on_disk_journal_mode(path: Path) -> str:
    conn = sqlite3.connect(str(path))
    try:
        row = conn.execute("PRAGMA journal_mode").fetchone()
        return str(row[0]).lower()
    finally:
        conn.close()


@contextmanager
def traced_statements() -> Iterator[list[str]]:
    """Record every SQL statement run on connections opened while the context is active."""
    real_connect = sqlite3.connect
    statements: list[str] = []

    def connect(*args: Any, **kwargs: Any) -> sqlite3.Connection:
        conn: sqlite3.Connection = real_connect(*args, **kwargs)
        conn.set_trace_callback(statements.append)
        return conn

    with mock.patch.object(sqlite3, "connect", connect):
        yield statements


def _insert_audit(conn: sqlite3.Connection) -> None:
    conn.execute(
        "INSERT INTO audit_events (swarm_id, at, actor, action, detail_redacted_json) "
        "VALUES (NULL, 1, 'test', 'probe', '{}')"
    )


def _count_audit(conn: sqlite3.Connection) -> int:
    return int(conn.execute("SELECT COUNT(*) FROM audit_events").fetchone()[0])


def _table_names(conn: sqlite3.Connection) -> set[str]:
    rows = conn.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
    ).fetchall()
    return {str(row[0]) for row in rows}


class _Clock:
    def __init__(self) -> None:
        self.now = 1_700_000_000.0

    def __call__(self) -> float:
        return self.now


class TestJournalPolicy(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-journal-", dir="/var/tmp")
        self.db_path = Path(self._tmpdir.name) / "profile" / "swarm.db"

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def recording_policy(self) -> tuple[list[tuple[Path, bool, int]], Callable[[Path], None]]:
        calls: list[tuple[Path, bool, int]] = []

        def policy(path: Path) -> None:
            mode = stat.S_IMODE(path.stat().st_mode) if path.exists() else -1
            calls.append((path, path.exists(), mode))

        return calls, policy

    def test_injected_policy_owns_the_journal_mode_and_the_core_sets_none(self) -> None:
        calls, policy = self.recording_policy()
        with traced_statements() as statements:
            db = SwarmDB(self.db_path, journal_policy=policy)
            db.write_transaction(_insert_audit)
            self.assertEqual(db.read(_count_audit), 1)

        self.assertTrue(statements, "the trace saw no statements at all")
        self.assertEqual([s for s in statements if _SETS_JOURNAL_MODE.search(s)], [])
        # The policy runs once, on a file the core already created with 0600.
        self.assertEqual(calls, [(self.db_path, True, 0o600)])
        health = db.inspect_health()
        self.assertEqual((health.journal_mode, health.user_version), ("delete", SCHEMA_VERSION))
        self.assertEqual(stat.S_IMODE(self.db_path.stat().st_mode), 0o600)

    def test_stdlib_default_still_puts_a_standalone_database_in_wal(self) -> None:
        with traced_statements() as statements:
            SwarmDB(self.db_path).write_transaction(_insert_audit)

        self.assertEqual(
            [s for s in statements if _SETS_JOURNAL_MODE.search(s)], ["PRAGMA journal_mode = WAL"]
        )
        self.assertEqual(on_disk_journal_mode(self.db_path), "wal")

    def make_delete_mode_database(self) -> None:
        """A schema-current database the policy left in DELETE mode."""
        SwarmDB(self.db_path, journal_policy=keep_journal_mode).write_transaction(_insert_audit)
        self.assertEqual(on_disk_journal_mode(self.db_path), "delete")

    def test_a_read_never_changes_mode_or_permissions_of_a_schema_current_database(self) -> None:
        self.make_delete_mode_database()
        self.db_path.chmod(0o644)

        reader = SwarmDB(self.db_path)  # the stdlib default would enable WAL if it ran
        self.assertEqual(reader.read(_count_audit), 1)

        self.assertEqual(on_disk_journal_mode(self.db_path), "delete")
        self.assertEqual(stat.S_IMODE(self.db_path.stat().st_mode), 0o644)

    def test_policy_never_runs_on_the_read_first_path_or_health(self) -> None:
        self.make_delete_mode_database()
        calls, policy = self.recording_policy()
        db = SwarmDB(self.db_path, journal_policy=policy)

        health = db.inspect_health()
        self.assertEqual(db.read(_count_audit), 1)

        self.assertEqual((health.journal_mode, health.user_version), ("delete", SCHEMA_VERSION))
        self.assertEqual(calls, [])

    def test_rollback_journal_connections_keep_full_sync_and_wal_ones_normal(self) -> None:
        def synchronous(conn: sqlite3.Connection) -> int:
            return int(conn.execute("PRAGMA synchronous").fetchone()[0])

        delete_db = SwarmDB(self.db_path, journal_policy=keep_journal_mode)
        wal_db = SwarmDB(self.db_path.with_name("wal.db"))
        # synchronous=NORMAL is corruption-safe only in WAL; DELETE keeps SQLite's FULL (2).
        self.assertEqual((delete_db.write_transaction(synchronous), delete_db.read(synchronous)), (2, 2))
        self.assertEqual((wal_db.write_transaction(synchronous), wal_db.read(synchronous)), (1, 1))

    def test_an_existing_wal_database_is_never_downgraded(self) -> None:
        SwarmDB(self.db_path).write_transaction(_insert_audit)
        db = SwarmDB(self.db_path, journal_policy=keep_journal_mode)

        db.write_transaction(_insert_audit)
        self.assertEqual(db.read(_count_audit), 2)
        self.assertEqual(on_disk_journal_mode(self.db_path), "wal")

    def test_a_database_written_by_the_default_core_opens_unchanged_under_a_policy(self) -> None:
        clock = _Clock()
        old = SwarmBoard(self.db_path, clock=clock)  # the stdlib default is what main writes
        swarm = old.create_swarm(SwarmSpec(title="Old", lead_session_id="lead", lead_conversation_id="conv"))
        old.post_message(swarm.id, MessageDraft(author=COORDINATOR_NAME, text="before"))

        board = SwarmBoard(SwarmDB(self.db_path, journal_policy=keep_journal_mode), clock=clock)
        board.post_message(swarm.id, MessageDraft(author=COORDINATOR_NAME, text="after"))
        page = board.read_messages(
            swarm.id, reader=COORDINATOR_NAME, query=ReadQuery(since=0, limit=10, advance_cursor=False)
        )

        self.assertEqual([m.text for m in page.messages], ["before", "after"])
        health = board.inspect_health()
        self.assertEqual((health.journal_mode, health.user_version), ("wal", 10))
        self.assertEqual(board.db.read(_table_names), EXPECTED_TABLES)

    def test_prune_works_in_delete_mode(self) -> None:
        clock = _Clock()
        board = SwarmBoard(SwarmDB(self.db_path, journal_policy=keep_journal_mode), clock=clock)
        swarm = board.create_swarm(SwarmSpec(title="Done", lead_session_id="lead", lead_conversation_id="c"))
        board.close_swarm(swarm.id)
        clock.now += 31 * 86400

        result = board.prune_closed_swarms(retention_days=30, apply=True)

        self.assertEqual(result.deleted_ids, (swarm.id,))
        self.assertIsNone(board.get_swarm(swarm.id))
        self.assertEqual(on_disk_journal_mode(self.db_path), "delete")

    def _open_if_initialized(self, db: SwarmDB) -> bool:
        fn = getattr(db, "open_if_initialized", None)
        self.assertTrue(callable(fn), "SwarmDB.open_if_initialized must exist")
        assert callable(fn)
        result = fn()
        self.assertIsInstance(result, bool)
        assert isinstance(result, bool)
        return result

    def test_open_if_initialized_probes_without_creating_migrating_or_running_policy(self) -> None:
        calls, policy = self.recording_policy()

        # 1. Missing file: False, creates no file or parent directory, never runs policy.
        missing_db = SwarmDB(self.db_path, busy_timeout_ms=50, max_retries=0, journal_policy=policy)
        self.assertFalse(self._open_if_initialized(missing_db))
        self.assertFalse(self.db_path.parent.exists())
        self.assertFalse(self.db_path.exists())
        self.assertEqual(calls, [])

        # 2. Directory path: False, never runs policy.
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        dir_db = SwarmDB(self.db_path.parent, busy_timeout_ms=50, max_retries=0, journal_policy=policy)
        self.assertFalse(self._open_if_initialized(dir_db))
        self.assertEqual(calls, [])

        # 3. Empty 0-byte file: False, stays 0 bytes, never runs policy.
        empty_path = self.db_path.with_name("empty.db")
        empty_path.write_bytes(b"")
        empty_db = SwarmDB(empty_path, busy_timeout_ms=50, max_retries=0, journal_policy=policy)
        self.assertFalse(self._open_if_initialized(empty_db))
        self.assertEqual(empty_path.stat().st_size, 0)
        self.assertEqual(calls, [])

        # 4. Schema v1 DB: False, stays v1, never runs policy.
        v1_path = self.db_path.with_name("v1.db")
        v1_conn = sqlite3.connect(str(v1_path), isolation_level=None)
        try:
            v1_conn.execute("PRAGMA foreign_keys = ON")
            for stmt in _SCHEMA_V1_STATEMENTS:
                v1_conn.execute(stmt)
            v1_conn.execute("PRAGMA user_version = 1")
        finally:
            v1_conn.close()
        v1_db = SwarmDB(v1_path, busy_timeout_ms=50, max_retries=0, journal_policy=policy)
        self.assertFalse(self._open_if_initialized(v1_db))
        self.assertEqual(v1_db.inspect_health().user_version, 1)
        self.assertEqual(calls, [])

        # 5. Ready v3 DB (DELETE mode): True, never runs policy, mode stays DELETE, write works.
        self.make_delete_mode_database()
        ready_db = SwarmDB(self.db_path, busy_timeout_ms=50, max_retries=0, journal_policy=policy)
        self.assertTrue(self._open_if_initialized(ready_db))
        self.assertEqual(calls, [])
        self.assertEqual(on_disk_journal_mode(self.db_path), "delete")
        ready_db.write_transaction(_insert_audit)
        self.assertEqual(calls, [])
        self.assertEqual(on_disk_journal_mode(self.db_path), "delete")
        self.assertEqual(ready_db.read(_count_audit), 2)

        # 6. Held BEGIN EXCLUSIVE on DELETE-mode DB raises BusyTimeoutError without calling policy.
        blocker = sqlite3.connect(str(self.db_path), isolation_level=None)
        try:
            blocker.execute("BEGIN EXCLUSIVE")
            contender = SwarmDB(self.db_path, busy_timeout_ms=50, max_retries=0, journal_policy=policy)
            with self.assertRaises(BusyTimeoutError):
                self._open_if_initialized(contender)
        finally:
            if blocker.in_transaction:
                blocker.execute("ROLLBACK")
            blocker.close()
        self.assertEqual(calls, [])

    def test_open_if_initialized_refuses_v2_without_migrating_or_running_policy(self) -> None:
        calls, policy = self.recording_policy()
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        v2_path = self.db_path.with_name("v2.db")
        v2_conn = sqlite3.connect(str(v2_path), isolation_level=None)
        try:
            v2_conn.execute("PRAGMA foreign_keys = ON")
            for stmt in _SCHEMA_V1_STATEMENTS:
                v2_conn.execute(stmt)
            v2_conn.execute("ALTER TABLE member_runs ADD COLUMN requested_option TEXT")
            v2_conn.execute("PRAGMA user_version = 2")
        finally:
            v2_conn.close()

        v2_bytes_before = v2_path.read_bytes()
        v2_db = SwarmDB(v2_path, busy_timeout_ms=50, max_retries=0, journal_policy=policy)
        self.assertFalse(self._open_if_initialized(v2_db))
        self.assertEqual(v2_db.inspect_health().user_version, 2)
        v2_check = sqlite3.connect(str(v2_path), isolation_level=None)
        try:
            idx_row = v2_check.execute(
                "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_member_runs_swarm_subagent'"
            ).fetchone()
        finally:
            v2_check.close()
        self.assertIsNone(idx_row)
        self.assertEqual(v2_path.read_bytes(), v2_bytes_before)
        self.assertEqual(calls, [])


class TestSwarmDBLifecycle(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-db-", dir="/var/tmp")
        self.root = Path(self._tmpdir.name)

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def test_lazy_init_creates_no_files_or_dirs_until_first_use(self) -> None:
        nested_dir = self.root / "lazy" / "deep"
        db_path = nested_dir / "swarm.db"

        db = SwarmDB(db_path)
        self.assertFalse(nested_dir.exists())
        self.assertFalse(db_path.exists())

        health = db.inspect_health()
        self.assertFalse(health.exists)
        self.assertIsNone(health.user_version)
        self.assertFalse(nested_dir.exists())
        self.assertFalse(db_path.exists())

    def test_first_open_initializes_wal_fk_version_thirteen_tables_and_0600_perms(self) -> None:
        db_path = self.root / "profile-a" / "swarm.db"
        db = SwarmDB(db_path)

        db.ensure_initialized()

        self.assertTrue(db_path.exists())
        file_mode = stat.S_IMODE(db_path.stat().st_mode)
        self.assertEqual(file_mode, 0o600)

        health = db.inspect_health()
        self.assertTrue(health.exists)
        self.assertEqual(health.journal_mode, "wal")
        self.assertTrue(health.foreign_keys)
        self.assertEqual(health.user_version, SCHEMA_VERSION)
        self.assertEqual(health.user_version, 10)
        self.assertEqual(health.active_swarms, 0)
        self.assertEqual(health.total_swarms, 0)

        def _inspect_tables(conn: sqlite3.Connection) -> set[str]:
            rows = conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
            ).fetchall()
            return {str(row[0]) for row in rows}

        tables = db.read(_inspect_tables)
        self.assertEqual(tables, EXPECTED_TABLES)

    def test_fk_references_members_name_and_allows_duplicate_child_session_runs(self) -> None:
        db_path = self.root / "fk.db"
        db = SwarmDB(db_path)
        db.ensure_initialized()

        def _populate(conn: sqlite3.Connection) -> None:
            conn.execute(
                "INSERT INTO swarms "
                "(id, title, state, lead_session_id, lead_conversation_id, profile, created_at, updated_at) "
                "VALUES ('sw_000000000001', 'T', 'active', 's1', 'c1', 'default', 100, 100)"
            )
            conn.execute(
                "INSERT INTO members "
                "(swarm_id, name, role, run_state, created_at, updated_at) "
                "VALUES ('sw_000000000001', 'impl-1', 'worker', 'running', 100, 100)"
            )
            conn.execute(
                "INSERT INTO cursors (swarm_id, member, last_read_seq, updated_at) "
                "VALUES ('sw_000000000001', 'impl-1', 0, 100)"
            )
            # Two runs sharing identical (subagent_id, child_session_id) for continue lineage
            for started in (101, 102):
                conn.execute(
                    "INSERT INTO member_runs "
                    "(swarm_id, member, subagent_id, child_session_id, started_at) "
                    "VALUES ('sw_000000000001', 'impl-1', 'sa-1', 'child-sess-1', ?)",
                    (started,),
                )

        db.write_transaction(_populate)

        def _count_runs(conn: sqlite3.Connection) -> int:
            row = conn.execute(
                "SELECT COUNT(*) FROM member_runs WHERE child_session_id = 'child-sess-1'"
            ).fetchone()
            assert row is not None
            return int(row[0])

        self.assertEqual(db.read(_count_runs), 2)

        # Invalid member reference must be rejected by FK constraint
        def _bad_cursor(conn: sqlite3.Connection) -> None:
            conn.execute(
                "INSERT INTO cursors (swarm_id, member, last_read_seq, updated_at) "
                "VALUES ('sw_000000000001', 'ghost', 0, 100)"
            )

        with self.assertRaises(sqlite3.IntegrityError):
            db.write_transaction(_bad_cursor)

        # Deleting the swarm cascades to members, member_runs, and cursors
        def _delete_swarm(conn: sqlite3.Connection) -> None:
            conn.execute("DELETE FROM swarms WHERE id = 'sw_000000000001'")

        db.write_transaction(_delete_swarm)
        self.assertEqual(db.read(_count_runs), 0)

    def test_rejects_future_schema_user_version(self) -> None:
        db_path = self.root / "future.db"
        conn = sqlite3.connect(str(db_path))
        try:
            conn.execute("PRAGMA user_version = 99")
            conn.commit()
        finally:
            conn.close()

        db = SwarmDB(db_path)
        with self.assertRaises(SwarmBoardError):
            db.ensure_initialized()

    def test_before_commit_hook_and_busy_retry_handle_write_contention(self) -> None:
        db_path = self.root / "race.db"
        SwarmDB(db_path).ensure_initialized()

        in_hook = threading.Event()
        release_hook = threading.Event()

        def _pause() -> None:
            in_hook.set()
            release_hook.wait(timeout=5.0)

        writer_a = SwarmDB(db_path, before_commit_hook=_pause)
        writer_b = SwarmDB(db_path, busy_timeout_ms=50, max_retries=20)

        results: list[str] = []
        errors: list[BaseException] = []

        def _run_a() -> None:
            try:

                def _tx(conn: sqlite3.Connection) -> None:
                    conn.execute(
                        "INSERT INTO audit_events (swarm_id, at, actor, action, detail_redacted_json) "
                        "VALUES (NULL, 1, 'a', 'tx_a', '{}')"
                    )

                writer_a.write_transaction(_tx)
                results.append("a")
            except BaseException as exc:  # pragma: no cover
                errors.append(exc)

        def _run_b() -> None:
            try:

                def _tx(conn: sqlite3.Connection) -> None:
                    conn.execute(
                        "INSERT INTO audit_events (swarm_id, at, actor, action, detail_redacted_json) "
                        "VALUES (NULL, 2, 'b', 'tx_b', '{}')"
                    )

                writer_b.write_transaction(_tx)
                results.append("b")
            except BaseException as exc:  # pragma: no cover
                errors.append(exc)

        t_a = threading.Thread(target=_run_a)
        t_a.start()
        self.assertTrue(in_hook.wait(timeout=2.0))

        # Writer B finds the store busy while A holds the lock: only then may A commit.
        b_was_busy = threading.Event()

        def _busy(attempt: int) -> None:
            b_was_busy.set()
            _sleep_backoff(attempt)

        with mock.patch("swarm_board.core.db._sleep_backoff", _busy):
            t_b = threading.Thread(target=_run_b)
            t_b.start()
            retried = b_was_busy.wait(timeout=5.0)
            release_hook.set()
            t_a.join(timeout=5.0)
            t_b.join(timeout=5.0)
        self.assertTrue(retried, "writer B did not wait for writer A")

        self.assertEqual(errors, [])
        self.assertEqual(sorted(results), ["a", "b"])
        # The order of the commits is in the store. The threads can write their results down in either order.
        with closing(sqlite3.connect(db_path)) as conn:
            rows = conn.execute("SELECT action FROM audit_events ORDER BY id").fetchall()
        self.assertEqual(rows, [("tx_a",), ("tx_b",)])

    def test_exhausted_busy_retries_raises_busy_timeout_error(self) -> None:
        db_path = self.root / "locked.db"
        SwarmDB(db_path).ensure_initialized()

        blocker = sqlite3.connect(str(db_path), isolation_level=None)
        try:
            blocker.execute("BEGIN IMMEDIATE")
            contender = SwarmDB(db_path, busy_timeout_ms=10, max_retries=2)
            with self.assertRaises(BusyTimeoutError):
                contender.write_transaction(
                    lambda conn: conn.execute(
                        "INSERT INTO audit_events (swarm_id, at, actor, action, detail_redacted_json) "
                        "VALUES (NULL, 1, 'x', 'y', '{}')"
                    )
                )
        finally:
            blocker.execute("ROLLBACK")
            blocker.close()

    def test_first_read_on_initialized_wal_db_succeeds_while_writer_holds_lock(self) -> None:
        db_path = self.root / "wal-read-first.db"
        setup_db = SwarmDB(db_path)
        setup_db.write_transaction(
            lambda conn: conn.execute(
                "INSERT INTO audit_events (swarm_id, at, actor, action, detail_redacted_json) "
                "VALUES (NULL, 1, 'setup', 'init', '{}')"
            )
        )

        blocker = sqlite3.connect(str(db_path), isolation_level=None)
        try:
            blocker.execute("BEGIN IMMEDIATE")
            reader = SwarmDB(db_path, busy_timeout_ms=100, max_retries=0)
            count = reader.read(
                lambda conn: int(conn.execute("SELECT COUNT(*) FROM audit_events").fetchone()[0])
            )
            self.assertEqual(count, 1)
        finally:
            blocker.execute("ROLLBACK")
            blocker.close()

    def test_first_read_rejects_future_schema_version_without_write_lock(self) -> None:
        db_path = self.root / "future-read.db"
        conn = sqlite3.connect(str(db_path), isolation_level=None)
        try:
            conn.execute("PRAGMA journal_mode = WAL")
            conn.execute("PRAGMA user_version = 99")
            conn.execute("BEGIN IMMEDIATE")
            reader = SwarmDB(db_path, busy_timeout_ms=100, max_retries=0)
            with self.assertRaises(SwarmBoardError) as ctx:
                reader.read(lambda c: c.execute("SELECT 1").fetchone())
            self.assertNotIsInstance(ctx.exception, BusyTimeoutError)
        finally:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            conn.close()


_TRY_WRITE_LOCK = (
    "import sqlite3, sys\n"
    "conn = sqlite3.connect(sys.argv[1], timeout=0, isolation_level=None)\n"
    "try:\n"
    "    conn.execute('BEGIN IMMEDIATE')\n"
    "    print('acquired')\n"
    "except sqlite3.OperationalError as exc:\n"
    "    print('refused:', exc)\n"
)


class TestPrepareFileKeepsSiblingLocks(unittest.TestCase):
    """Closing any descriptor of the database inode drops this process's POSIX locks on it."""

    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-prepare-", dir="/var/tmp")
        self.db_path = Path(self._tmpdir.name) / "profile" / "swarm.db"

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def other_process_write_lock(self) -> str:
        done = subprocess.run(
            [sys.executable, "-I", "-B", "-c", _TRY_WRITE_LOCK, str(self.db_path)],
            capture_output=True,
            text=True,
            timeout=30,
            check=True,
        )
        return done.stdout.strip()

    @contextmanager
    def stale_missing_answer(self) -> Iterator[None]:
        """Path.exists answers False once for the database, as for a thread delayed after its check."""
        real_exists = Path.exists
        stale = [True]

        def exists(path: Path, *args: Any, **kwargs: Any) -> bool:
            if stale[0] and path == self.db_path:
                stale[0] = False
                return False
            return real_exists(path, *args, **kwargs)

        with mock.patch.object(Path, "exists", exists):
            yield

    def assert_prepare_keeps_sibling_write_lock(self) -> None:
        SwarmDB(self.db_path, journal_policy=keep_journal_mode).write_transaction(_insert_audit)
        self.assertEqual(on_disk_journal_mode(self.db_path), "delete")
        sibling = sqlite3.connect(str(self.db_path), isolation_level=None)
        try:
            sibling.execute("BEGIN IMMEDIATE")
            self.assertIn("locked", self.other_process_write_lock(), "control: the sibling holds the lock")
            with self.stale_missing_answer():
                SwarmDB(self.db_path)._prepare_file()
            result = self.other_process_write_lock()
            self.assertTrue(result.startswith("refused:") and "locked" in result, result)
        finally:
            if sibling.in_transaction:
                sibling.execute("ROLLBACK")
            sibling.close()

    def no_hard_links(self) -> Any:
        return mock.patch.object(os, "link", side_effect=OSError(errno.EOPNOTSUPP, "Operation not supported"))

    def os_open_spy(self) -> Any:
        return mock.patch.object(os, "open", wraps=os.open)

    def assert_never_opened_the_database(self, spy: mock.MagicMock) -> None:
        self.assertNotIn(str(self.db_path), [os.fspath(c.args[0]) for c in spy.call_args_list])

    def assert_new_empty_0600_file_and_no_leftover(self) -> None:
        self.assertEqual(sorted(p.name for p in self.db_path.parent.iterdir()), ["swarm.db"])
        info = self.db_path.stat()
        self.assertEqual((info.st_size, stat.S_IMODE(info.st_mode)), (0, 0o600))

    def test_a_stale_missing_answer_never_releases_a_sibling_write_lock(self) -> None:
        self.assert_prepare_keeps_sibling_write_lock()

    def test_without_hard_links_a_missing_database_is_refused_and_never_opened(self) -> None:
        with self.no_hard_links(), self.os_open_spy() as spy, self.assertRaises(SwarmBoardError) as raised:
            SwarmDB(self.db_path)._prepare_file()
        exc = raised.exception
        self.assertNotIsInstance(exc, BusyTimeoutError)
        self.assertIsInstance(exc.__cause__, OSError)
        self.assertIn("hard links", str(exc))
        self.assertIn(str(self.db_path), str(exc))
        self.assertNotRegex(str(exc).lower(), "locked|busy")
        self.assertEqual(list(self.db_path.parent.iterdir()), [])
        self.assert_never_opened_the_database(spy)

    def test_without_hard_links_an_existing_database_is_left_untouched(self) -> None:
        self.db_path.parent.mkdir(parents=True)
        self.db_path.write_bytes(b"existing database bytes")
        self.db_path.chmod(0o600)
        with self.no_hard_links(), self.os_open_spy() as spy, self.stale_missing_answer():
            SwarmDB(self.db_path)._prepare_file()
        self.assert_never_opened_the_database(spy)
        self.assertEqual(self.db_path.read_bytes(), b"existing database bytes")
        self.assertEqual(sorted(p.name for p in self.db_path.parent.iterdir()), ["swarm.db"])

    def test_a_missing_path_becomes_an_empty_0600_file_with_no_leftover(self) -> None:
        for umask in (0o022, 0o000):
            with self.subTest(umask=oct(umask)):
                old_umask = os.umask(umask)
                try:
                    SwarmDB(self.db_path)._prepare_file()
                finally:
                    os.umask(old_umask)
                self.assert_new_empty_0600_file_and_no_leftover()
                self.db_path.unlink()

    def test_threads_preparing_the_same_missing_path_all_succeed(self) -> None:
        thread_count = 8
        barrier = threading.Barrier(thread_count)
        errors: list[BaseException] = []

        def prepare() -> None:
            try:
                barrier.wait(timeout=5.0)
                SwarmDB(self.db_path)._prepare_file()
            except BaseException as exc:  # pragma: no cover
                errors.append(exc)

        threads = [threading.Thread(target=prepare) for _ in range(thread_count)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=10.0)

        self.assertEqual(errors, [])
        self.assert_new_empty_0600_file_and_no_leftover()


class TestCoreStdlibPurity(unittest.TestCase):
    def test_core_modules_import_only_stdlib_and_relative_imports(self) -> None:
        core_dir = Path(__file__).resolve().parents[2] / "swarm_board" / "core"
        py_files = sorted(core_dir.glob("*.py"))
        self.assertGreaterEqual(len(py_files), 3)

        forbidden_prefixes = ("hermes", "plugins", "agent", "tools")
        for path in py_files:
            tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        top = alias.name.split(".")[0]
                        self.assertNotIn(top, forbidden_prefixes, f"{path}: forbidden import {alias.name}")
                        self.assertIn(top, sys.stdlib_module_names, f"{path}: non-stdlib import {alias.name}")
                elif isinstance(node, ast.ImportFrom):
                    if node.level > 0:
                        continue
                    module = node.module or ""
                    top = module.split(".")[0]
                    self.assertNotIn(top, forbidden_prefixes, f"{path}: forbidden from-import {module}")
                    self.assertIn(top, sys.stdlib_module_names, f"{path}: non-stdlib from-import {module}")


if __name__ == "__main__":
    unittest.main()
