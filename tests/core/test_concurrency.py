"""Concurrency tests: pause-hook race, 20-thread writers, 2-process writers, and concurrent Cursors.

Every test runs in WAL (the stdlib default) and again in DELETE mode, the mode Hermes' journal
policy leaves when it refuses WAL.
"""

from __future__ import annotations

import sqlite3
import subprocess
import sys
import tempfile
import threading
import unittest
from collections.abc import Callable
from pathlib import Path

from swarm_board.core.board import SwarmBoard
from swarm_board.core.db import DEFAULT_MAX_RETRIES, JournalPolicy, SwarmDB
from swarm_board.core.models import (
    COORDINATOR_NAME,
    DEFAULT_BUSY_TIMEOUT_MS,
    MemberSpec,
    MessageDraft,
    ReadQuery,
    SwarmSpec,
)

_REPO_ROOT = Path(__file__).resolve().parents[2]


def keep_journal_mode(path: Path) -> None:
    """A policy that leaves the file in its current mode, as Hermes does when it refuses WAL."""
    _ = path


class TestBoardConcurrency(unittest.TestCase):
    expected_mode = "wal"

    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-conc-", dir="/var/tmp")
        self.db_path = Path(self._tmpdir.name) / "swarm.db"

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def open_db(
        self,
        *,
        busy_timeout_ms: int = DEFAULT_BUSY_TIMEOUT_MS,
        max_retries: int = DEFAULT_MAX_RETRIES,
        before_commit_hook: Callable[[], None] | None = None,
    ) -> SwarmDB:
        policy: JournalPolicy | None = keep_journal_mode if self.expected_mode == "delete" else None
        return SwarmDB(
            self.db_path,
            busy_timeout_ms=busy_timeout_ms,
            max_retries=max_retries,
            before_commit_hook=before_commit_hook,
            journal_policy=policy,
        )

    def open_board(self, *, max_live_members: int = 8) -> SwarmBoard:
        return SwarmBoard(self.open_db(), max_live_members=max_live_members)

    def assert_journal_mode(self) -> None:
        conn = sqlite3.connect(str(self.db_path))
        try:
            mode = str(conn.execute("PRAGMA journal_mode").fetchone()[0]).lower()
        finally:
            conn.close()
        self.assertEqual(mode, self.expected_mode)

    def test_deterministic_pause_hook_race_allocates_gapless_seq_and_monotonic_rev(self) -> None:
        board = self.open_board()
        swarm = board.create_swarm(
            SwarmSpec(
                title="Pause Hook Race",
                lead_session_id="lead-race",
                lead_conversation_id="conv-race",
                members=(MemberSpec(name="w1"), MemberSpec(name="w2")),
            )
        )

        entered = threading.Event()
        release = threading.Event()

        def _pause_once() -> None:
            entered.set()
            release.wait(timeout=5.0)

        board_a = SwarmBoard(self.open_db(before_commit_hook=_pause_once))
        board_b = SwarmBoard(self.open_db(busy_timeout_ms=50, max_retries=30))

        seqs: list[tuple[str, int, int]] = []
        errors: list[BaseException] = []

        def _post(target: SwarmBoard, author: str, text: str) -> None:
            try:
                res = target.post_message(swarm.id, MessageDraft(author=author, text=text))
                seqs.append((author, res.message.seq, res.rev))
            except BaseException as exc:  # pragma: no cover
                errors.append(exc)

        t1 = threading.Thread(target=_post, args=(board_a, "w1", "from w1"))
        t1.start()
        self.assertTrue(entered.wait(timeout=2.0))

        t2 = threading.Thread(target=_post, args=(board_b, "w2", "from w2"))
        t2.start()
        threading.Event().wait(0.08)
        release.set()

        t1.join(timeout=5.0)
        t2.join(timeout=5.0)

        self.assertEqual(errors, [])
        self.assertEqual(len(seqs), 2)
        self.assertEqual(sorted(item[1] for item in seqs), [1, 2])
        self.assertEqual(sorted(item[2] for item in seqs), [swarm.rev + 1, swarm.rev + 2])
        self.assert_journal_mode()

    def test_twenty_thread_concurrent_posting_produces_gapless_monotonic_seq(self) -> None:
        thread_count = 20
        posts_per_thread = 5
        members = tuple(MemberSpec(name=f"w{i}") for i in range(thread_count))
        board = self.open_board(max_live_members=thread_count)
        swarm = board.create_swarm(
            SwarmSpec(
                title="20-Thread Stress",
                lead_session_id="lead-threads",
                lead_conversation_id="conv-threads",
                members=members,
            )
        )

        barrier = threading.Barrier(thread_count)
        observed_seqs: list[int] = []
        observed_revs: list[int] = []
        errors: list[BaseException] = []
        lock = threading.Lock()

        def _worker(idx: int) -> None:
            local_board = self.open_board(max_live_members=thread_count)
            try:
                barrier.wait(timeout=5.0)
                for n in range(posts_per_thread):
                    res = local_board.post_message(
                        swarm.id,
                        MessageDraft(author=f"w{idx}", text=f"thread {idx} msg {n}"),
                    )
                    with lock:
                        observed_seqs.append(res.message.seq)
                        observed_revs.append(res.rev)
            except BaseException as exc:  # pragma: no cover
                with lock:
                    errors.append(exc)

        threads = [threading.Thread(target=_worker, args=(i,)) for i in range(thread_count)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=30.0)

        self.assertEqual(errors, [])
        total = thread_count * posts_per_thread
        self.assertEqual(sorted(observed_seqs), list(range(1, total + 1)))
        self.assertEqual(
            sorted(observed_revs),
            list(range(swarm.rev + 1, swarm.rev + total + 1)),
        )

        final = board.get_swarm(swarm.id)
        assert final is not None
        self.assertEqual(final.head_seq, total)
        self.assertEqual(final.rev, swarm.rev + total)
        self.assert_journal_mode()

    def test_two_process_concurrent_posting_produces_gapless_monotonic_seq(self) -> None:
        posts_per_proc = 25
        board = self.open_board()
        swarm = board.create_swarm(
            SwarmSpec(
                title="2-Process Stress",
                lead_session_id="lead-proc",
                lead_conversation_id="conv-proc",
                members=(MemberSpec(name="p1"), MemberSpec(name="p2")),
            )
        )

        worker_code = (
            "import sys; "
            f"sys.path.insert(0, {str(_REPO_ROOT)!r}); "
            "from swarm_board.core.board import SwarmBoard; "
            "from swarm_board.core.db import SwarmDB; "
            "from swarm_board.core.models import MessageDraft; "
            "db_path, swarm_id, author, count, mode = "
            "sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4]), sys.argv[5]; "
            "policy = (lambda path: None) if mode == 'delete' else None; "
            "b = SwarmBoard(SwarmDB(db_path, journal_policy=policy)); "
            "seqs = [b.post_message(swarm_id, MessageDraft(author=author, text=f'{author}-{i}')).message.seq "
            "for i in range(count)]; "
            "print(','.join(str(s) for s in seqs))"
        )

        def _spawn(author: str) -> subprocess.Popen[str]:
            return subprocess.Popen(
                [
                    sys.executable,
                    "-I",
                    "-B",
                    "-c",
                    worker_code,
                    str(self.db_path),
                    swarm.id,
                    author,
                    str(posts_per_proc),
                    self.expected_mode,
                ],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )

        p1 = _spawn("p1")
        p2 = _spawn("p2")

        out1, err1 = p1.communicate(timeout=30)
        out2, err2 = p2.communicate(timeout=30)

        self.assertEqual(p1.returncode, 0, msg=f"proc 1 stderr: {err1}")
        self.assertEqual(p2.returncode, 0, msg=f"proc 2 stderr: {err2}")

        seqs1 = [int(x) for x in out1.strip().split(",") if x]
        seqs2 = [int(x) for x in out2.strip().split(",") if x]
        combined = sorted(seqs1 + seqs2)
        total = posts_per_proc * 2
        self.assertEqual(combined, list(range(1, total + 1)))

        read_all = board.read_messages(
            swarm.id,
            reader=COORDINATOR_NAME,
            query=ReadQuery(since=0, limit=100, advance_cursor=False),
        )
        self.assertEqual([m.seq for m in read_all.messages], list(range(1, total + 1)))
        self.assert_journal_mode()

    def test_concurrent_cursor_reads_see_every_post_once_while_writers_post(self) -> None:
        readers = ("r1", "r2", "r3", "r4")
        writers = ("w1", "w2", "w3", "w4")
        posts_per_writer = 10
        total = len(writers) * posts_per_writer
        board = self.open_board()
        swarm = board.create_swarm(
            SwarmSpec(
                title="Cursor Stress",
                lead_session_id="lead-cursor",
                lead_conversation_id="conv-cursor",
                members=tuple(MemberSpec(name=n) for n in readers + writers),
            )
        )

        writers_done = threading.Event()
        seen: dict[str, list[int]] = {name: [] for name in readers}
        errors: list[BaseException] = []
        lock = threading.Lock()

        def _write(name: str) -> None:
            local = self.open_board()
            try:
                for i in range(posts_per_writer):
                    local.post_message(swarm.id, MessageDraft(author=name, text=f"{name}-{i}"))
            except BaseException as exc:  # pragma: no cover
                with lock:
                    errors.append(exc)

        def _read(name: str) -> None:
            local = self.open_board()
            try:
                while True:
                    finished = writers_done.is_set()
                    res = local.read_messages(swarm.id, reader=name, query=ReadQuery(limit=7))
                    seen[name].extend(m.seq for m in res.messages)
                    if finished and not res.has_more:
                        return
            except BaseException as exc:  # pragma: no cover
                with lock:
                    errors.append(exc)

        write_threads = [threading.Thread(target=_write, args=(n,)) for n in writers]
        read_threads = [threading.Thread(target=_read, args=(n,)) for n in readers]
        for t in write_threads + read_threads:
            t.start()
        for t in write_threads:
            t.join(timeout=30.0)
        writers_done.set()
        for t in read_threads:
            t.join(timeout=30.0)

        self.assertEqual(errors, [])
        for name in readers:
            self.assertEqual(seen[name], list(range(1, total + 1)), name)
            peek = board.read_messages(swarm.id, reader=name, query=ReadQuery(advance_cursor=False))
            self.assertEqual((peek.cursor_before, peek.messages), (total, ()), name)
        self.assert_journal_mode()


class TestBoardConcurrencyInDeleteMode(TestBoardConcurrency):
    expected_mode = "delete"


if __name__ == "__main__":
    unittest.main()
