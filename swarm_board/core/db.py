"""Lazy SQLite storage engine and schema manager for Swarm Board."""

from __future__ import annotations

import os
import random
import sqlite3
import stat
import tempfile
import threading
import time
from collections.abc import Callable
from pathlib import Path
from typing import TypeVar

from .models import (
    DEFAULT_BUSY_TIMEOUT_MS,
    BusyTimeoutError,
    DBHealth,
    SwarmBoardError,
)

SCHEMA_VERSION = 3
DEFAULT_MAX_RETRIES = 25
_RETRY_BASE_DELAY_S = 0.005
_RETRY_MAX_DELAY_S = 0.12
_SQLITE_BUSY_CODES = frozenset({5, 6})

T = TypeVar("T")

JournalPolicy = Callable[[Path], None]
"""Sets the journal mode of an existing database file. Runs when a SwarmDB's first access is a write
or finds the file uninitialised; one whose first access reads a ready database skips it."""

_SCHEMA_V1_STATEMENTS: tuple[str, ...] = (
    """
    CREATE TABLE IF NOT EXISTS swarms (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      goal TEXT,
      plan_json TEXT NOT NULL DEFAULT '{}',
      state TEXT NOT NULL CHECK (state IN ('active', 'closed', 'abandoned')),
      lead_session_id TEXT NOT NULL,
      lead_conversation_id TEXT NOT NULL,
      surface TEXT,
      profile TEXT NOT NULL,
      head_seq INTEGER NOT NULL DEFAULT 0,
      rev INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      closed_at INTEGER
    )
    """,
    """
    CREATE UNIQUE INDEX IF NOT EXISTS idx_swarms_one_active_per_lead
      ON swarms(lead_session_id) WHERE state = 'active'
    """,
    """
    CREATE INDEX IF NOT EXISTS idx_swarms_active_conversation
      ON swarms(lead_conversation_id) WHERE state = 'active'
    """,
    """
    CREATE TABLE IF NOT EXISTS members (
      swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('coordinator', 'worker', 'verifier', 'scout')),
      option_hint TEXT,
      workspace_policy TEXT NOT NULL DEFAULT 'inherit'
        CHECK (workspace_policy IN ('inherit', 'paths', 'worktree')),
      owned_paths_json TEXT NOT NULL DEFAULT '[]',
      brief_seq INTEGER,
      run_state TEXT NOT NULL CHECK (run_state IN
        ('planned', 'starting', 'running', 'stopped', 'killed', 'unknown')),
      subagent_id TEXT,
      child_session_id TEXT,
      killed_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (swarm_id, name)
    )
    """,
    """
    CREATE UNIQUE INDEX IF NOT EXISTS idx_members_subagent
      ON members(swarm_id, subagent_id) WHERE subagent_id IS NOT NULL
    """,
    """
    CREATE TABLE IF NOT EXISTS member_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
      member TEXT NOT NULL,
      subagent_id TEXT,
      child_session_id TEXT,
      delegation_id TEXT,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      end_status TEXT CHECK (end_status IS NULL OR end_status IN
        ('completed', 'failed', 'interrupted', 'stale', 'unknown')),
      ended_with_unread INTEGER NOT NULL DEFAULT 0,
      summary_redacted TEXT,
      FOREIGN KEY (swarm_id, member) REFERENCES members(swarm_id, name) ON DELETE CASCADE
    )
    """,
    """
    CREATE INDEX IF NOT EXISTS idx_member_runs_child_session
      ON member_runs(child_session_id)
    """,
    """
    CREATE TABLE IF NOT EXISTS messages (
      swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      author TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('post', 'brief', 'control', 'system')),
      text TEXT NOT NULL,
      mentions_json TEXT NOT NULL DEFAULT '[]',
      mention_all INTEGER NOT NULL DEFAULT 0,
      refs_json TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      PRIMARY KEY (swarm_id, seq)
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS cursors (
      swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
      member TEXT NOT NULL,
      last_read_seq INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (swarm_id, member),
      FOREIGN KEY (swarm_id, member) REFERENCES members(swarm_id, name) ON DELETE CASCADE
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS audit_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      swarm_id TEXT REFERENCES swarms(id) ON DELETE CASCADE,
      at INTEGER NOT NULL,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      detail_redacted_json TEXT NOT NULL DEFAULT '{}'
    )
    """,
    """
    CREATE INDEX IF NOT EXISTS idx_audit_events_swarm_at
      ON audit_events(swarm_id, at)
    """,
)


def _is_busy_error(exc: sqlite3.OperationalError) -> bool:
    code = getattr(exc, "sqlite_errorcode", None)
    if isinstance(code, int) and (code & 0xFF) in _SQLITE_BUSY_CODES:
        return True
    msg = str(exc).lower()
    return "locked" in msg or "busy" in msg


def _sleep_backoff(attempt: int) -> None:
    delay = min(_RETRY_MAX_DELAY_S, _RETRY_BASE_DELAY_S * (1.4**attempt))
    jitter = random.uniform(0.0, delay * 0.5)
    time.sleep(delay + jitter)


class SwarmDB:
    """Lazy per-profile SQLite database with BEGIN IMMEDIATE write retries.

    ``journal_policy`` decides the journal mode (inside Hermes: ``plugin_db``); without one the
    stdlib default enables WAL. Every other path works in whatever mode the file is in.
    """

    def __init__(
        self,
        path: str | Path,
        *,
        busy_timeout_ms: int = DEFAULT_BUSY_TIMEOUT_MS,
        max_retries: int = DEFAULT_MAX_RETRIES,
        before_commit_hook: Callable[[], None] | None = None,
        journal_policy: JournalPolicy | None = None,
    ) -> None:
        self._path = Path(path)
        self._busy_timeout_ms = busy_timeout_ms
        self._max_retries = max_retries
        self._before_commit_hook = before_commit_hook
        self._journal_policy = journal_policy
        self._init_lock = threading.Lock()
        self._initialized = False

    @property
    def path(self) -> Path:
        return self._path

    def exists(self) -> bool:
        return self._path.exists()

    def _connect(self) -> sqlite3.Connection:
        timeout_s = max(0.001, self._busy_timeout_ms / 1000.0)
        conn = sqlite3.connect(str(self._path), timeout=timeout_s, isolation_level=None)
        try:
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA foreign_keys = ON")
            conn.execute(f"PRAGMA busy_timeout = {int(self._busy_timeout_ms)}")
            # NORMAL is corruption-safe only in WAL; rollback-journal modes keep SQLite's FULL default.
            mode_row = conn.execute("PRAGMA journal_mode").fetchone()
            if mode_row is not None and str(mode_row[0]).lower() == "wal":
                conn.execute("PRAGMA synchronous = NORMAL")
        except BaseException:
            conn.close()
            raise
        return conn

    def _prepare_file(self) -> None:
        self._path.parent.mkdir(parents=True, exist_ok=True)
        if not self._path.exists():
            self._publish_empty_file()
        current_mode = stat.S_IMODE(self._path.stat().st_mode)
        if current_mode & 0o077:
            os.chmod(self._path, 0o600)

    def _publish_empty_file(self) -> None:
        # Closing any descriptor of the database inode drops this process's POSIX locks on it (a sibling's
        # rollback-journal transaction), so the file is only ever published by hard-linking a temporary one.
        fd, tmp = tempfile.mkstemp(prefix=f".{self._path.name}.", suffix=".tmp", dir=self._path.parent)
        os.close(fd)
        try:
            os.link(tmp, self._path)
        except FileExistsError:
            pass  # another opener published it first
        except OSError as exc:
            if not self._path.exists():
                raise SwarmBoardError(
                    f"Cannot create the database {self._path}: this filesystem does not support hard links"
                ) from exc
        finally:
            os.unlink(tmp)

    def _probe_initialized_read_only(self) -> bool:
        # Keys on the schema version only: a schema-current read never re-runs the journal policy
        # or chmod, while first access to an empty or older-version file still initialises/migrates.
        conn = self._connect()
        try:
            conn.execute("PRAGMA query_only = ON")
            uv_row = conn.execute("PRAGMA user_version").fetchone()
            version = int(uv_row[0]) if uv_row is not None else 0
            if version > SCHEMA_VERSION:
                raise SwarmBoardError(
                    f"Unsupported swarm.db schema user_version={version} (max supported {SCHEMA_VERSION})"
                )
            return version == SCHEMA_VERSION
        finally:
            conn.close()

    def open_if_initialized(self) -> bool:
        """Mark ready and return True when the file already holds the current schema.

        Never creates directories or files, never invokes ``journal_policy``, and never runs DDL.
        """
        if self._initialized and self._path.exists():
            return True
        if not self._path.is_file():
            return False
        with self._init_lock:
            if self._initialized and self._path.exists():
                return True
            if not self._path.is_file():
                return False
            if self._run_with_busy_retry(self._probe_initialized_read_only):
                self._initialized = True
                return True
            return False

    def ensure_initialized(self, read_only: bool = False) -> None:
        """Lazily create directories, apply 0o600 permissions, the journal policy, and the schema."""
        if self._initialized and self._path.exists():
            return
        with self._init_lock:
            if self._initialized and self._path.exists():
                return
            if (
                read_only
                and self._path.exists()
                and self._run_with_busy_retry(self._probe_initialized_read_only)
            ):
                self._initialized = True
                return
            self._prepare_file()
            self._run_with_busy_retry(self._apply_journal_policy)
            self._run_with_busy_retry(self._init_schema_once)
            self._initialized = True

    def _apply_journal_policy(self) -> None:
        # After _prepare_file: the policy opens an existing 0o600 file and never creates it.
        if self._journal_policy is not None:
            self._journal_policy(self._path)
            return
        conn = self._connect()
        try:
            conn.execute("PRAGMA journal_mode = WAL")
        finally:
            conn.close()

    def _init_schema_once(self) -> None:
        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("PRAGMA user_version").fetchone()
            version = int(row[0]) if row is not None else 0
            if version > SCHEMA_VERSION:
                conn.execute("ROLLBACK")
                raise SwarmBoardError(
                    f"Unsupported swarm.db schema user_version={version} (max supported {SCHEMA_VERSION})"
                )
            if version == 0:
                for statement in _SCHEMA_V1_STATEMENTS:
                    conn.execute(statement)
                version = 1
            if version == 1:
                conn.execute("ALTER TABLE member_runs ADD COLUMN requested_option TEXT")
                version = 2
            if version == 2:
                conn.execute(
                    "CREATE INDEX IF NOT EXISTS idx_member_runs_swarm_subagent "
                    "ON member_runs(swarm_id, subagent_id, id)"
                )
                conn.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
            conn.execute("COMMIT")
        except BaseException:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            raise
        finally:
            conn.close()

    def _run_with_busy_retry(self, fn: Callable[[], T]) -> T:
        last_exc: sqlite3.OperationalError | None = None
        for attempt in range(self._max_retries + 1):
            try:
                return fn()
            except sqlite3.OperationalError as exc:
                if not _is_busy_error(exc):
                    raise
                last_exc = exc
                if attempt >= self._max_retries:
                    break
                _sleep_backoff(attempt)
        raise BusyTimeoutError(
            f"SQLite remained busy after {self._max_retries + 1} attempts on {self._path}"
        ) from last_exc

    def read(self, fn: Callable[[sqlite3.Connection], T]) -> T:
        """Execute a read-only callback against an initialized database."""
        self.ensure_initialized(read_only=True)

        def _once() -> T:
            conn = self._connect()
            try:
                conn.execute("PRAGMA query_only = ON")
                return fn(conn)
            finally:
                conn.close()

        return self._run_with_busy_retry(_once)

    def write_transaction(self, fn: Callable[[sqlite3.Connection], T]) -> T:
        """Execute a mutating callback inside a short BEGIN IMMEDIATE transaction with retry."""
        self.ensure_initialized()

        def _once() -> T:
            conn = self._connect()
            try:
                conn.execute("BEGIN IMMEDIATE")
                result = fn(conn)
                if self._before_commit_hook is not None:
                    self._before_commit_hook()
                conn.execute("COMMIT")
                return result
            except BaseException:
                if conn.in_transaction:
                    conn.execute("ROLLBACK")
                raise
            finally:
                conn.close()

        return self._run_with_busy_retry(_once)

    def inspect_health(self) -> DBHealth:
        """Return read-only health metadata without creating a missing database file."""
        if not self._path.exists():
            return DBHealth(
                path=str(self._path),
                exists=False,
                journal_mode=None,
                foreign_keys=None,
                user_version=None,
                active_swarms=0,
                total_swarms=0,
            )

        def _once() -> DBHealth:
            conn = self._connect()
            try:
                conn.execute("PRAGMA query_only = ON")
                jm_row = conn.execute("PRAGMA journal_mode").fetchone()
                fk_row = conn.execute("PRAGMA foreign_keys").fetchone()
                uv_row = conn.execute("PRAGMA user_version").fetchone()
                journal_mode = str(jm_row[0]).lower() if jm_row is not None else None
                foreign_keys = bool(int(fk_row[0])) if fk_row is not None else None
                user_version = int(uv_row[0]) if uv_row is not None else None

                active_swarms = 0
                total_swarms = 0
                has_swarms = conn.execute(
                    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'swarms'"
                ).fetchone()
                if has_swarms is not None:
                    counts = conn.execute(
                        "SELECT COUNT(*), SUM(CASE WHEN state = 'active' THEN 1 ELSE 0 END) FROM swarms"
                    ).fetchone()
                    if counts is not None:
                        total_swarms = int(counts[0] or 0)
                        active_swarms = int(counts[1] or 0)

                return DBHealth(
                    path=str(self._path),
                    exists=True,
                    journal_mode=journal_mode,
                    foreign_keys=foreign_keys,
                    user_version=user_version,
                    active_swarms=active_swarms,
                    total_swarms=total_swarms,
                )
            finally:
                conn.close()

        return self._run_with_busy_retry(_once)
