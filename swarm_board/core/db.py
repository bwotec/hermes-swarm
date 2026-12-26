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
from contextlib import suppress
from pathlib import Path
from typing import NamedTuple, TypeVar

from .models import (
    DEFAULT_BUSY_TIMEOUT_MS,
    BusyTimeoutError,
    DBHealth,
    SwarmBoardError,
)

SCHEMA_VERSION = 10
DEFAULT_MAX_RETRIES = 25
_RETRY_BASE_DELAY_S = 0.005
_RETRY_MAX_DELAY_S = 0.12
_SQLITE_BUSY_CODES = frozenset({5, 6})
# Two writes less than one time step of the file system apart can leave the same time on a file. The clock of
# a kernel moves at least every 10 ms. A file system that stores whole seconds may step by two of them.
_FINE_STEP_NS = 100_000_000
_WHOLE_SECONDS_STEP_NS = 2_100_000_000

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

# Schema v4: append-only Plan thread/task transition events and the stable internal key store.
# A Swarm created by this build opts in to timing; migrated v3 Swarms keep the 0 default.
_SCHEMA_V4_STATEMENTS: tuple[str, ...] = (
    "ALTER TABLE swarms ADD COLUMN thread_times_enabled INTEGER NOT NULL DEFAULT 0",
    """
    CREATE TABLE IF NOT EXISTS thread_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
      thread_key TEXT NOT NULL,
      task_key TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL CHECK (kind IN ('start', 'end', 'reopen')),
      at INTEGER NOT NULL
    )
    """,
    """
    CREATE INDEX IF NOT EXISTS idx_thread_events_swarm
      ON thread_events(swarm_id, id)
    """,
    """
    CREATE TABLE IF NOT EXISTS plan_keys (
      swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
      thread_key TEXT NOT NULL,
      task_key TEXT NOT NULL DEFAULT '',
      position INTEGER NOT NULL,
      thread_identity TEXT NOT NULL DEFAULT '',
      task_identity TEXT NOT NULL DEFAULT '',
      task_has_id INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (swarm_id, thread_key, task_key)
    )
    """,
)

# Schema v6: the Decisions a Lead asks and the images they may carry (ADR 0010).
_SCHEMA_V6_STATEMENTS: tuple[str, ...] = (
    """
    CREATE TABLE decisions (
      swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
      n INTEGER NOT NULL,
      ask_seq INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('open', 'answered', 'withdrawn')),
      rev INTEGER NOT NULL,
      body_json TEXT NOT NULL,
      details_md TEXT,
      answer_json TEXT,
      answer_seq INTEGER,
      batch_key TEXT,
      answered_at INTEGER,
      withdrawn_at INTEGER,
      withdraw_reason TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (swarm_id, n)
    )
    """,
    """
    CREATE INDEX idx_decisions_open
      ON decisions(swarm_id) WHERE status = 'open'
    """,
    """
    CREATE TABLE decision_images (
      swarm_id TEXT NOT NULL,
      n INTEGER NOT NULL,
      k INTEGER NOT NULL,
      mime TEXT NOT NULL,
      caption TEXT,
      bytes BLOB NOT NULL,
      PRIMARY KEY (swarm_id, n, k),
      FOREIGN KEY (swarm_id, n) REFERENCES decisions(swarm_id, n) ON DELETE CASCADE
    )
    """,
)

# Schema v7: what a Member got of the posts above its Cursor. `next_offset` is the first character it
# has not got yet, or NULL when it got all of the text.
_SCHEMA_V7_STATEMENT = """
    CREATE TABLE read_receipts (
      swarm_id TEXT NOT NULL,
      member TEXT NOT NULL,
      seq INTEGER NOT NULL,
      next_offset INTEGER,
      PRIMARY KEY (swarm_id, member, seq),
      FOREIGN KEY (swarm_id, member) REFERENCES members(swarm_id, name) ON DELETE CASCADE
    )
"""

# Schema v8: the key a Member gave a post, with the answer it got, so that a repeat gets the same one.
_SCHEMA_V8_STATEMENT = """
    CREATE TABLE post_keys (
      swarm_id TEXT NOT NULL,
      author TEXT NOT NULL,
      key TEXT NOT NULL,
      seq INTEGER NOT NULL,
      answer_json TEXT NOT NULL,
      PRIMARY KEY (swarm_id, author, key),
      FOREIGN KEY (swarm_id, seq) REFERENCES messages(swarm_id, seq) ON DELETE CASCADE
    )
"""

# Schema v9: the picture of a post. `bytes` is NULL once the picture is no longer kept, and is the last
# column, so that a read of the others never loads it.
_SCHEMA_V9_STATEMENT = """
    CREATE TABLE post_pictures (
      swarm_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      caption TEXT NOT NULL,
      mime TEXT NOT NULL,
      bytes BLOB,
      PRIMARY KEY (swarm_id, seq),
      FOREIGN KEY (swarm_id, seq) REFERENCES messages(swarm_id, seq) ON DELETE CASCADE
    )
"""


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


class FileStamp(NamedTuple):
    device: int
    inode: int
    size: int
    modified_ns: int
    changed_ns: int  # also moves when a tool gives the file an older `modified_ns`


class StoreStamp(NamedTuple):
    """The state of the two files that a commit can write. A commit writes at least one of them."""

    database: FileStamp
    wal: FileStamp | None

    def is_settled(self, now_ns: int) -> bool:
        """Whether every write after `now_ns` gives a file another time than the one it has here."""
        for file in self:
            if file is not None:
                fine = file.modified_ns % 1_000_000_000
                if file.modified_ns >= now_ns - (_FINE_STEP_NS if fine else _WHOLE_SECONDS_STEP_NS):
                    return False
        return True


def _file_stamp(path: str) -> FileStamp:
    found = os.stat(path)
    return FileStamp(found.st_dev, found.st_ino, found.st_size, found.st_mtime_ns, found.st_ctime_ns)


def _store_stamp(path: str) -> StoreStamp | None:
    """The state of the files of the store at `path`, a path without links, None when they do not tell."""
    try:
        # The WAL first: the last close moves its writes to the database file, and only then takes it away.
        try:
            wal = _file_stamp(f"{path}-wal")
        except FileNotFoundError:
            wal = None
        database = _file_stamp(path)
    except OSError:
        return None
    # An empty WAL holds nothing: each reader makes one and takes it away again.
    return StoreStamp(database, wal if wal is not None and wal.size else None)


def _no_writer(conn: sqlite3.Connection, busy_timeout_ms: int) -> bool:
    """Take the write lock and give it back in one statement that changes nothing. False when a writer has it.

    A commit in WAL mode writes its frames first and shows them to readers after, which no file time tells.
    Once this got the lock, no frame that was on disk before is still to be shown.
    """
    conn.execute("PRAGMA busy_timeout = 0")
    try:
        conn.execute("UPDATE swarms SET rev = rev WHERE 0")
    except sqlite3.OperationalError:
        return False
    finally:
        conn.execute(f"PRAGMA busy_timeout = {int(busy_timeout_ms)}")
    return True


class SwarmDB:
    """Lazy per-profile SQLite database with BEGIN IMMEDIATE write retries.

    ``journal_policy`` decides the journal mode (inside Hermes: ``plugin_db``); without one the
    stdlib default enables WAL. Every other path works in whatever mode the file is in.
    ``host_start`` answers when the host that runs the Members last started, or None when that is unknown.
    ``on_commit`` is called after each write that a screen can show, see ``write_transaction``.
    """

    def __init__(  # noqa: PLR0913 - each option replaces one policy, for the host or for a test
        self,
        path: str | Path,
        *,
        busy_timeout_ms: int = DEFAULT_BUSY_TIMEOUT_MS,
        max_retries: int = DEFAULT_MAX_RETRIES,
        before_commit_hook: Callable[[], None] | None = None,
        journal_policy: JournalPolicy | None = None,
        host_start: Callable[[], int | None] | None = None,
        on_commit: Callable[[], None] | None = None,
    ) -> None:
        self._path = Path(path)
        self._busy_timeout_ms = busy_timeout_ms
        self._max_retries = max_retries
        self._before_commit_hook = before_commit_hook
        self._journal_policy = journal_policy
        self._host_start = host_start
        self._on_commit = on_commit
        self._init_lock = threading.Lock()
        self._initialized = False
        # What this object has written: "nothing", "maybe" (an error at the COMMIT) or "stored".
        self.wrote = "nothing"

    @property
    def path(self) -> Path:
        return self._path

    def exists(self) -> bool:
        return self._path.exists()

    def host_started_at(self) -> int | None:
        return self._host_start() if self._host_start is not None else None

    def _connect(self, path: str | None = None) -> sqlite3.Connection:
        timeout_s = max(0.001, self._busy_timeout_ms / 1000.0)
        conn = sqlite3.connect(path or str(self._path), timeout=timeout_s, isolation_level=None)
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
                reason = "this filesystem does not support hard links"
                refused = SwarmBoardError(f"Cannot create the database {self._path}: {reason}")
                refused.problem = f"Cannot create the database: {reason}"  # a tool answer shows no path
                raise refused from exc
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

    def _init_schema_once(self) -> None:  # noqa: PLR0912 - one branch per schema version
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
                version = 3
            if version == 3:
                for statement in _SCHEMA_V4_STATEMENTS:
                    conn.execute(statement)
                version = 4
            if version == 4:
                conn.execute("ALTER TABLE member_runs ADD COLUMN last_activity_at INTEGER")
                version = 5
            if version == 5:
                for statement in _SCHEMA_V6_STATEMENTS:
                    conn.execute(statement)
                version = 6
            if version == 6:
                conn.execute(_SCHEMA_V7_STATEMENT)
                version = 7
            if version == 7:
                conn.execute(_SCHEMA_V8_STATEMENT)
                version = 8
            if version == 8:
                conn.execute(_SCHEMA_V9_STATEMENT)
                version = 9
            if version == 9:
                conn.execute("ALTER TABLE members ADD COLUMN manager TEXT")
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

    def read_existing(self, fn: Callable[[sqlite3.Connection], T]) -> T | None:
        """Probe and read a current store on one connection, without creating or migrating it."""
        if not self._path.is_file():
            return None

        def _once() -> T | None:
            conn = sqlite3.connect(
                self._path.absolute().as_uri() + "?mode=ro",
                uri=True,
                timeout=max(0.001, self._busy_timeout_ms / 1000.0),
                isolation_level=None,
            )
            try:
                conn.row_factory = sqlite3.Row
                if conn.execute("PRAGMA user_version").fetchone()[0] != SCHEMA_VERSION:
                    return None
                return fn(conn)
            finally:
                conn.close()

        return self._run_with_busy_retry(_once)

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

    def stamp(self) -> StoreStamp | None:
        """The state of the files now, None when they do not tell. It opens nothing, so it drops no lock."""
        return _store_stamp(os.path.realpath(self._path))  # SQLite puts the WAL beside the file of a link

    def read_stamped(self, fn: Callable[[sqlite3.Connection], T]) -> tuple[T, StoreStamp | None]:
        """`read`, and the stamp that the store keeps until a write that `fn` did not see.

        None when that is not sure: the last write is too recent, a writer is at work, or the path led to
        another store meanwhile.
        """
        self.ensure_initialized(read_only=True)

        def _once() -> tuple[T, StoreStamp | None]:
            path = os.path.realpath(self._path)  # once, so a link that is switched now leads nowhere else
            now_ns = time.time_ns()
            # Before the read: a write during it changes the stamp of the next look.
            stamp = _store_stamp(path)
            conn = self._connect(path)
            try:
                # The connection holds its files from here on. The same stamp again says that they are those.
                if stamp is not None and not (
                    stamp == _store_stamp(path)
                    and stamp.is_settled(now_ns)
                    and _no_writer(conn, self._busy_timeout_ms)
                ):
                    stamp = None
                conn.execute("PRAGMA query_only = ON")
                return fn(conn), stamp
            finally:
                conn.close()

        return self._run_with_busy_retry(_once)

    def write_transaction(self, fn: Callable[[sqlite3.Connection], T], *, tell: bool = True) -> T:
        """Execute a mutating callback inside a short BEGIN IMMEDIATE transaction with retry.

        Then, with the lock free, tell ``on_commit``, unless no row changed. A write that no screen shows
        says ``tell=False``.
        """
        self.ensure_initialized()

        wrote_before = self.wrote
        changed = 0

        def _once() -> T:
            nonlocal changed
            conn = self._connect()
            try:
                conn.execute("BEGIN IMMEDIATE")
                result = fn(conn)
                if self._before_commit_hook is not None:
                    self._before_commit_hook()
                self.wrote = "maybe"
                conn.execute("COMMIT")
                self.wrote = "stored"
                changed = conn.total_changes
                return result
            except BaseException:
                if conn.in_transaction:
                    conn.execute("ROLLBACK")
                    self.wrote = wrote_before
                raise
            finally:
                conn.close()

        result = self._run_with_busy_retry(_once)
        if tell and changed and self._on_commit is not None:
            with suppress(Exception):  # the write is stored: after an error the caller would write it again
                self._on_commit()
        return result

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


class JoinedDB(SwarmDB):
    """The database seen from one open transaction: every read and write runs on its connection."""

    def __init__(self, db: SwarmDB, conn: sqlite3.Connection) -> None:
        super().__init__(db.path, host_start=db.host_started_at)
        self._conn = conn

    def read(self, fn: Callable[[sqlite3.Connection], T]) -> T:
        return fn(self._conn)

    def write_transaction(self, fn: Callable[[sqlite3.Connection], T], *, tell: bool = True) -> T:
        return fn(self._conn)
