"""A poll without news does not read the store again, and no write and no moment is missed for it."""

from __future__ import annotations

import dataclasses
import itertools
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from collections.abc import Callable, Iterator, Mapping
from contextlib import closing, contextmanager, suppress
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest import mock

from swarm_board.api import handlers
from swarm_board.api.handlers import dispatch
from swarm_board.core.advice import ADVICE_ACTION, END_UNKNOWN, Ended, claim, finish
from swarm_board.core.call_notice import find_open_run
from swarm_board.core.db import SwarmDB
from swarm_board.core.kept_reads import KeptReads
from swarm_board.core.models import COORDINATOR_NAME, MessageDraft
from swarm_board.host_start import LOCK_FILENAME

from .poll_story import T0, PartsClient, Story, copy_store

SECOND_NS = 10**9
HOUR_NS = 3600 * SECOND_NS
RENAME = "UPDATE swarms SET title = ?, rev = rev + 1"


@contextmanager
def statements() -> Iterator[list[str]]:
    """Every SQL statement of each connection that is opened inside, with one entry for the opening."""
    ran: list[str] = []
    real_connect = sqlite3.connect

    def connect(*args: Any, **kwargs: Any) -> sqlite3.Connection:
        ran.append("connect")
        conn: sqlite3.Connection = real_connect(*args, **kwargs)
        conn.set_trace_callback(ran.append)
        return conn

    with mock.patch("sqlite3.connect", connect):
        yield ran


class _Disk:
    """The files of a store as a file system with coarse times shows them. A test sets each value."""

    def __init__(self, db_path: Path) -> None:
        self.names = (str(db_path), f"{db_path}-wal")
        self.real_stat = os.stat
        self.modified_ns = self.now_ns = 0
        self.is_frozen = False  # then nothing but the time moves, as between a write and its publication
        self.seen: dict[str, Any] = {}

    def stat(self, path: Any, *args: Any, **kwargs: Any) -> Any:
        name = str(path)
        if name not in self.names:
            return self.real_stat(path, *args, **kwargs)
        found = self.seen[name] if self.is_frozen else self.real_stat(path, *args, **kwargs)
        self.seen[name] = found
        times = {"st_mtime_ns": self.modified_ns, "st_ctime_ns": self.modified_ns}
        kept = {key: getattr(found, key) for key in ("st_dev", "st_ino", "st_size", "st_mode")}
        return SimpleNamespace(**kept, **times)

    @contextmanager
    def shown(self) -> Iterator[None]:
        with mock.patch("os.stat", self.stat), mock.patch("time.time_ns", lambda: self.now_ns):
            yield


@contextmanager
def moments(acts: Mapping[int, Callable[[], None]]) -> Iterator[list[str]]:
    """Number, from 1, each look at a file of a store and the moments before and after each opening."""
    seen: list[str] = []

    def reach(moment: str) -> None:
        seen.append(moment)
        acts.get(len(seen), lambda: None)()

    real_stat, real_connect = os.stat, sqlite3.connect

    def look(path: Any, *args: Any, **kwargs: Any) -> os.stat_result:
        if str(path).endswith((".db", ".db-wal")):
            reach("look")
        return real_stat(path, *args, **kwargs)

    def connect(*args: Any, **kwargs: Any) -> sqlite3.Connection:
        reach("open")
        conn: sqlite3.Connection = real_connect(*args, **kwargs)
        reach("opened")
        return conn

    with mock.patch("os.stat", look), mock.patch("sqlite3.connect", connect):
        yield seen


class _PollCase(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory(prefix="swarm-board-quiet-", dir="/var/tmp")
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name)
        self.db_path = self.home / "plugin-data" / "swarm-board" / "swarm.db"
        self.db_path.parent.mkdir(parents=True)
        self.story = Story(self.db_path)
        self.ages = itertools.count(1)
        self.story.ask_decision()
        self.settle()

    def settle(self) -> None:
        """Let the last write be long ago, without waiting for it."""
        now = time.time_ns()
        at = now - HOUR_NS + next(self.ages) * 10**6
        for name in (self.db_path, Path(f"{self.db_path}-wal")):
            # Another thread can close the last connection meanwhile, which takes the WAL away.
            with suppress(FileNotFoundError):
                if name.stat().st_mtime_ns > now - HOUR_NS // 2:
                    os.utime(name, ns=(at, at))

    def get(self, path: str, **query: str) -> dict[str, Any]:
        response = dispatch(self.story.ctx, "GET", path, query)
        self.assertEqual(response.status, 200, response.body)
        return response.body

    def fresh(self, path: str, **query: str) -> dict[str, Any]:
        """The answer of handlers that never kept a read."""
        with mock.patch.object(handlers, "_KEPT", KeptReads(limit=0)):
            return self.get(path, **query)

    def assert_true_answers(self, message: str = "") -> dict[str, Any]:
        """Each polled route answers as one that keeps nothing, byte for byte. Gives the answers."""
        answers = {}
        for path, query in self.polls().items():
            older = {**query, "rev": "0", "parts": "", "token": ""}
            for asked in (query, older, {**older, "since": "1"}):
                answer = self.get(path, **asked)
                self.assertEqual(
                    json.dumps(answer), json.dumps(self.fresh(path, **asked)), f"{message} {path}"
                )
            answers[path] = json.loads(json.dumps(answer))
        return answers

    def title(self) -> str:
        """The title that the next poll of the list brings."""
        found: str = self.get("/swarms", state="active")["swarms"][0]["title"]
        return found

    def rename(self, title: str) -> None:
        """A write by another connection, which is closed after it."""
        with closing(sqlite3.connect(self.db_path)) as conn, conn:
            conn.execute(RENAME, (title,))

    def polls(self) -> dict[str, dict[str, str]]:
        """What the pane asks again and again once it holds the answers of now."""
        detail = f"/swarms/{self.story.sid}"
        full = self.get(detail, parts="")
        held = ".".join(part["token"] for part in full["parts"])
        lists = self.get("/swarms", state="active")
        decisions = self.get(f"{detail}/decisions", token="")
        return {
            "/swarms": {"state": "active", "rev": lists["rev"]},
            detail: {"rev": str(full["rev"]), "since": str(full["head_seq"]), "parts": held},
            f"{detail}/decisions": {"rev": str(decisions["rev"]), "token": decisions["token"]},
        }


class TestReadsOfAPoll(_PollCase):
    def test_the_next_poll_without_news_reads_nothing_from_the_store(self) -> None:
        polls = self.polls()
        with closing(
            sqlite3.connect(self.db_path)
        ) as reader:  # an open reader has an empty WAL beside the store
            reader.execute("SELECT * FROM swarms").fetchall()
            for path, query in polls.items():
                with self.subTest(path=path), statements() as ran:
                    self.assertTrue(self.get(path, **query)["unchanged"])
                    self.assertEqual(ran, [])

    def test_a_poll_after_a_post_reads_the_store_once(self) -> None:
        polls = self.polls()
        self.story.post("impl-1", "News")
        self.settle()
        detail = f"/swarms/{self.story.sid}"
        with statements() as ran:
            answer = self.get(detail, **polls[detail])
            self.assertEqual([post["text"] for post in answer["messages"]], ["News"])
            quiet = {**polls[detail], "rev": str(answer["rev"]), "since": str(answer["head_seq"])}
            self.assertEqual(self.get(detail, **quiet)["mode"], "delta")
        self.assertEqual(len([sql for sql in ran if " FROM member_runs WHERE" in sql]), 1)

    def reads_of(self, ran: list[str]) -> list[str]:
        """The tables that the statements read, in order; `connect` stands for each opening of the store."""
        return [
            sql if sql == "connect" else sql.split("FROM ", 1)[1].split()[0]
            for sql in ran
            if " FROM " in sql or sql == "connect"
        ]

    def test_a_new_count_comes_with_one_read_and_the_poll_after_it_reads_nothing(self) -> None:
        detail = f"/swarms/{self.story.sid}"
        held = self.polls()[detail]
        self.story.post("impl-1", "News")
        self.settle()
        with statements() as ran:
            self.get(detail, **held)
        plain = self.reads_of(ran)
        self.assertGreater(len(plain), 0)
        for done in (3, 2):
            held = self.polls()[detail]
            self.story.count("impl-1", done)
            self.settle()
            with self.subTest(done=done), statements() as ran:
                answer = self.get(detail, **held)
                came = {part["key"]: part.get("value") for part in answer["parts"] if isinstance(part, dict)}
                count = {"done": done, "total": 4, "unit": "parts", "at": self.story.now}
                self.assertEqual(came["task_counts"], {"th-Engine": {"t-1": count}})
                self.assertNotIn("thread_times", came)
                self.assertEqual(self.reads_of(ran), plain, "as after a post without a count")
            quiet = self.polls()[detail]
            with statements() as ran:
                self.assertTrue(self.get(detail, **quiet)["unchanged"])
            self.assertEqual(ran, [])

    def test_the_advice_of_the_members_costs_no_read_of_its_own(self) -> None:
        story = self.story
        story.start("impl-1")
        for number in range(400):
            story.name_model("impl-1", 1, f"model-{number}")
        detail = f"/swarms/{story.sid}"

        def reads(write: Callable[[], object]) -> list[str]:
            """The statements of the poll after `write`. The poll after that one has none."""
            query = self.polls()[detail]
            write()
            self.settle()
            with statements() as ran:
                self.assertFalse(self.get(detail, **query)["unchanged"])
            query = self.polls()[detail]
            with statements() as quiet:
                self.assertTrue(self.get(detail, **query)["unchanged"])
            self.assertEqual(quiet, [])
            return ran

        other = reads(lambda: story.name_model("impl-1", 1, "another-model"))
        self.assertEqual(reads(lambda: story.ask_advice("impl-1")("answered", "big")), other)

    def test_a_turn_of_the_lead_costs_one_read_and_hides_in_every_view_beside_a_count_and_advice(
        self,
    ) -> None:
        story = self.story
        story.start("impl-1")
        story.count("impl-1", 1)
        story.ask_advice("impl-1")("answered", "big")
        detail = f"/swarms/{story.sid}"
        views: tuple[tuple[str, dict[str, str], str], ...] = (
            ("/activity", {}, "events"),
            ("/activity", {"swarm_id": story.sid}, "events"),
            (f"{detail}/raw", {}, "audit_events"),
        )
        before = [self.fresh(path, **query)[key] for path, query, key in views]
        plain: list[str] = []
        for state in ("working", "waiting", "idle"):
            held = self.polls()[detail]
            story.lead(state)
            self.settle()
            with self.subTest(state=state):
                with statements() as ran:
                    answer = self.get(detail, **held)
                self.assertTrue(answer["unchanged"])
                self.assertEqual(answer["lead_activity"], {"state": state, "since": story.now})
                plain = plain or self.reads_of(ran)
                self.assertEqual(self.reads_of(ran), plain)
                quiet = self.polls()
                with statements() as ran:
                    for path, query in quiet.items():
                        self.assertTrue(self.get(path, **query)["unchanged"])
                self.assertEqual(ran, [])
                self.assert_true_answers(state)
        self.settle()
        held = self.polls()[detail]
        story.post("impl-1", "News")
        self.settle()
        with statements() as ran:
            self.get(detail, **held)
        self.assertEqual(self.reads_of(ran), plain, "as after a post")
        for (path, query, key), old in zip(views, before, strict=True):
            self.assertGreater(len(old), 0)
            self.assertEqual(json.dumps(self.fresh(path, **query)[key]), json.dumps(old), path)

    def test_an_end_an_undone_end_and_the_stop_each_come_with_the_next_poll(self) -> None:
        """The end of the Member's own session, its next turn, and the stop of the host."""
        story = self.story
        story.start("impl-1")
        (run,) = story.board.list_member_runs(story.sid)
        story.post("impl-1", "[done] parts ready")
        story.board.post_message(story.sid, MessageDraft(COORDINATOR_NAME, "REJECT @impl-1 tests"))
        self.settle()
        detail = f"/swarms/{story.sid}"
        plan_events: list[tuple[int, ...]] = []

        def end() -> None:
            plan_events.append(story.board.end_member_run(run.id, "completed") or ())

        def take_back() -> None:
            story.board.reopen_member_run(run.id, plan_events[-1])

        def stop() -> None:
            story.stop("impl-1", status="stale")

        shown: list[tuple[Any, ...]] = []
        for act in (end, take_back, end, stop):
            held = self.polls()
            story.wait(5)
            act()
            self.settle()
            with self.subTest(act=act.__name__, number=len(shown)):
                for path in ("/swarms", detail):
                    self.assertFalse(self.get(path, **held[path]).get("unchanged", False), path)
                older = {key: held[detail][key] for key in ("rev", "since")}  # a pane that knows no parts
                self.assertFalse(self.get(detail, **older).get("unchanged", False))
                body = self.assert_true_answers(act.__name__)[detail]
                self.assertNotIn("awaits_stop", json.dumps(body))
                full = self.fresh(detail)
                (row,) = [row for row in full["overview"]["members"] if row["name"] == "impl-1"]
                (stored,) = full["runs"]
                ended = None if stored["ended_at"] is None else stored["ended_at"] - T0
                reopened = full["thread_times"]["th-Engine"]["tasks"]["t-1"]["reopened"]
                shown.append((row["run_state"], stored["end_status"], ended, reopened))
                quiet = self.polls()
                with statements() as ran:
                    for path, query in quiet.items():
                        self.assertTrue(self.get(path, **query)["unchanged"], path)
                self.assertEqual(ran, [])
        ended = ("stopped", "completed")
        self.assertEqual(
            shown,
            [
                (*ended, 5, True),
                ("running", None, None, False),
                (*ended, 15, True),
                ("stopped", "stale", 15, True),
            ],
        )

    def test_one_pane_that_has_the_decisions_does_not_hide_them_from_another(self) -> None:
        path = f"/swarms/{self.story.sid}/decisions"
        rev = str(self.fresh(path)["rev"])
        self.assertEqual(
            self.get(path, rev=rev), {"swarm_id": self.story.sid, "rev": int(rev), "unchanged": True}
        )
        self.assertEqual([item["id"] for item in self.get(path, rev="0")["decisions"]], ["D1"])

    def test_the_read_after_a_write_leaves_the_files_as_they_are(self) -> None:
        for mode in ("wal", "delete"):
            with self.subTest(mode=mode):
                with closing(sqlite3.connect(self.db_path)) as conn:
                    conn.execute(f"PRAGMA journal_mode = {mode}")
                self.settle()
                before = (self.db_path.read_bytes(), self.db_path.stat())
                self.polls()
                self.assertEqual((self.db_path.read_bytes(), self.db_path.stat()), before)
                with statements() as ran:
                    self.assert_true_answers()
                self.assertTrue(ran)  # those of the answers to compare with


class TestSameAnswers(_PollCase):
    def test_through_the_work_of_a_swarm_every_answer_is_that_of_a_new_read(self) -> None:
        story = self.story
        for step in story.play(counts=True):
            self.assert_true_answers(f"{step}, just written:")
            self.settle()
            for wait in (0, 700):
                story.wait(wait)
                self.assert_true_answers(f"{step}, {wait} s later:")

    def test_the_clock_moves_an_answer_that_reads_nothing(self) -> None:
        self.story.start("impl-1")
        self.settle()
        detail = f"/swarms/{self.story.sid}"
        held = self.polls()[detail]
        seen = []
        with statements() as ran:
            for wait in (0, 10, 16 * 60, 3600):
                self.story.wait(wait)
                answer = self.get(detail, **{**held, "parts": ""})
                rows = next(part["rows"] for part in answer["parts"] if part["key"] == "overview.members")
                status = next(row["status"] for row in rows if row["name"] == "impl-1")
                seen.append((answer["stall"]["stalled"], answer["stall"]["idle_seconds"], status))
        self.assertEqual(ran, [])
        self.assertEqual(
            seen,
            [
                (False, 0, "working"),
                (False, 10, "working"),
                (True, 970, "needs_attention"),
                (True, 4570, "needs_attention"),
            ],
        )

    def test_what_is_outside_the_store_takes_effect_at_the_next_poll(self) -> None:
        story = self.story
        story.start("impl-1")
        story.use_tool("impl-1")
        story.wait(12 * 60)
        self.settle()
        title, ended = "First", False
        story.ctx = dataclasses.replace(
            story.ctx,
            session_titles_reader=lambda ids: dict.fromkeys(ids, title),
            session_end_reader=lambda _: ended,
        )

        def settings(**values: Any) -> None:
            story.config = {"plugins": {"entries": {"swarm-board": {"settings": values}}}}

        def host_starts() -> None:
            lock = self.home / LOCK_FILENAME
            lock.write_text("{}", encoding="utf-8")
            os.utime(lock, (story.now - 1, story.now - 1))

        def rename_chat() -> None:
            nonlocal title
            title = "Second"

        def answers() -> list[dict[str, Any]]:
            lists = self.get("/swarms", state="active")
            head = str(lists["swarms"][0]["head_seq"])
            return [lists, self.get(f"/swarms/{story.sid}", rev="0", since=head)]

        self.assert_true_answers()
        changes: dict[str, Callable[[], None]] = {
            "a Stall window": lambda: settings(stall_minutes=30),
            "no last action": lambda: settings(show_last_action=False),
            "the title of the chat": rename_chat,
            "the start of the host": host_starts,
        }
        for name, change in changes.items():
            with self.subTest(change=name):
                with statements() as ran:
                    before = answers()
                    change()
                    self.assertNotEqual(answers(), before)
                self.assertEqual(ran, [])
                self.assert_true_answers(name)

        story.stop("impl-1")
        story.wait(3600)
        self.settle()
        self.assertIs(self.assert_true_answers()["/swarms"]["swarms"][0]["lead_ended"], False)
        ended = True
        self.assertIs(self.assert_true_answers()["/swarms"]["swarms"][0]["lead_ended"], True)

    def test_the_setting_of_the_pictures_takes_effect_at_the_next_poll(self) -> None:
        story = self.story
        story.show_picture("impl-1", "[checkpoint] A first look.", "First try")
        for state in ("active", "closed"):
            if state == "closed":
                story.board.close_swarm(story.sid)
            self.settle()
            path = f"/swarms/{story.sid}"
            asked = {"rev": "0", "since": str(self.get(path)["head_seq"])}
            for round_ in (1, 2):
                for value in (True, False):
                    with self.subTest(state=state, round=round_, value=value):
                        settings = {"work_pictures": value}
                        story.config = {"plugins": {"entries": {"swarm-board": {"settings": settings}}}}
                        with statements() as ran:
                            lists, detail = self.get("/swarms"), self.get(path, **asked)
                        self.assertEqual(lists.get("work_pictures", True), value)
                        self.assertEqual("pictures" in detail, value)
                        self.assertEqual(json.dumps(detail), json.dumps(self.fresh(path, **asked)))
                        if round_ == 2:  # each setting has a read of its own by now
                            self.assertEqual(ran, [])

    def test_two_profiles_polled_in_turn_keep_their_own_answers(self) -> None:
        with tempfile.TemporaryDirectory(prefix="swarm-board-quiet-", dir="/var/tmp") as folder:
            other = Path(folder) / "swarm.db"
            copy_store(self.db_path, other)
            with closing(sqlite3.connect(other)) as conn, conn:
                conn.execute(RENAME, ("Other profile",))
            contexts = [dataclasses.replace(self.story.ctx, db_path=path) for path in (self.db_path, other)]
            for _ in range(3):
                titles = [dispatch(ctx, "GET", "/swarms", {}).body["swarms"][0]["title"] for ctx in contexts]
                self.assertEqual(titles, ["Recorded Swarm", "Other profile"])


class TestNoWriteIsMissed(_PollCase):
    def assert_news(self, title: str) -> None:
        self.assertEqual(self.title(), title)
        self.assert_true_answers(title)

    def test_a_write_by_another_connection(self) -> None:
        self.assert_news("Recorded Swarm")
        self.rename("Another writer")
        self.assert_news("Another writer")

    def test_a_write_by_another_process(self) -> None:
        self.assert_news("Recorded Swarm")
        code = "import sqlite3, sys; _, path, sql, title = sys.argv; c = sqlite3.connect(path)"
        code += "; c.execute(sql, (title,)); c.commit()"
        subprocess.run(
            [sys.executable, "-I", "-c", code, self.db_path, RENAME, "Another process"], check=True
        )
        self.assert_news("Another process")

    def test_both_writes_of_a_call_for_advice(self) -> None:
        """They change no revision: a row before the request goes out, and the same row when it ended."""
        self.story.start("impl-1")
        self.settle()
        db = self.story.board.db
        run = db.read(lambda conn: find_open_run(conn, self.story.sid, "sa-impl-1-1"))
        assert run is not None

        def newest(result: str) -> None:
            event = self.get("/activity", swarm_id=self.story.sid, limit="1")["events"][0]
            self.assertEqual((event["action"], event["detail"]["result"]), (ADVICE_ACTION, result))
            stamp = db.stamp()
            self.assertNotIn(stamp, stamps)
            stamps.append(stamp)
            self.assert_true_answers(result)
            self.settle()
            stamps.append(db.stamp())

        stamps = [db.stamp()]
        self.assert_true_answers()
        row = db.write_transaction(lambda conn: claim(conn, run, self.story.now)).row
        assert row is not None
        newest(END_UNKNOWN)
        db.write_transaction(lambda conn: finish(conn, run, row, Ended("answered", 3, "big", 5, 1)))
        newest("answered")

    def test_a_checkpoint_and_the_writes_that_use_the_wal_from_its_start_again(self) -> None:
        wal = Path(f"{self.db_path}-wal")
        with closing(sqlite3.connect(self.db_path, isolation_level=None)) as conn:
            conn.execute(RENAME, ("Before",))
            for mode in ("PASSIVE", "RESTART", "TRUNCATE"):
                self.settle()
                self.assert_news("Before")
                conn.execute(f"PRAGMA wal_checkpoint({mode})")
                self.settle()
                self.assert_news("Before")
                size = wal.stat().st_size
                conn.execute(RENAME, (mode,))
                self.assertEqual(wal.stat().st_size == size, mode != "TRUNCATE")
                self.assert_news(mode)
                conn.execute(RENAME, ("Before",))

    def test_a_store_that_was_replaced_or_restored(self) -> None:
        backup = self.db_path.with_name("backup.db")
        copy_store(self.db_path, backup)
        with closing(sqlite3.connect(backup)) as conn, conn:
            conn.execute("UPDATE swarms SET title = 'From the backup'")  # at the same revision

        def by_rename() -> None:
            shutil.copy2(backup, backup.with_suffix(".new"))
            os.replace(backup.with_suffix(".new"), self.db_path)

        def in_place() -> None:
            shutil.copyfile(backup, self.db_path)
            os.utime(self.db_path, ns=(before.st_atime_ns, before.st_mtime_ns))

        for restore in (by_rename, in_place, lambda: copy_store(backup, self.db_path)):
            self.rename("Recorded Swarm")
            self.settle()
            self.assert_news("Recorded Swarm")
            before = self.db_path.stat()
            restore()
            self.assert_news("From the backup")

    def test_a_store_that_is_gone_and_a_new_one_in_its_place(self) -> None:
        self.assert_news("Recorded Swarm")
        self.db_path.unlink()
        self.assertEqual(self.get("/swarms")["swarms"], [])
        self.assertEqual(dispatch(self.story.ctx, "GET", f"/swarms/{self.story.sid}", {}).status, 404)
        self.db_path.touch()
        self.settle()
        self.assertEqual(self.get("/swarms")["swarms"], [])

    def test_two_writes_in_one_instant(self) -> None:
        # The time on the file, and how long after it both writes and the poll come.
        whole = 1_700_000_000 * SECOND_NS
        for at, later in ((whole + 4_000_000, 3_000_000), (whole, 1_900_000_000)):
            with self.subTest(at=at):
                self.rename("Nothing yet")
                disk = _Disk(self.db_path)
                disk.modified_ns, disk.now_ns = at, at + later
                with disk.shown():
                    self.rename("First write")
                    stamp = SwarmDB(self.db_path).stamp()
                    self.assertEqual(self.title(), "First write")
                    self.rename("Other write")
                    self.assertEqual(SwarmDB(self.db_path).stamp(), stamp)  # the files tell nothing
                    self.assertEqual(self.title(), "Other write")
                    disk.now_ns += 10 * SECOND_NS
                    self.assertEqual(self.title(), "Other write")
                    with statements() as ran:
                        self.assertEqual(self.title(), "Other write")
                    self.assertEqual(ran, [])

    def test_a_write_during_the_read(self) -> None:
        real_connect = sqlite3.connect
        due = True

        def connect(*args: Any, **kwargs: Any) -> sqlite3.Connection:
            conn: sqlite3.Connection = real_connect(*args, **kwargs)
            conn.set_trace_callback(write_once)
            return conn

        def write_once(sql: str) -> None:
            nonlocal due
            if due and " FROM members WHERE" in sql:
                due = False
                self.rename("During the read")
                self.settle()

        # Another connection stays open, so the write stays in the WAL when the reader closes its own.
        with closing(real_connect(self.db_path)) as other:
            other.execute("SELECT * FROM swarms").fetchall()
            with mock.patch("sqlite3.connect", connect):
                self.assertEqual(self.title(), "Recorded Swarm")
            self.assertFalse(due)
            self.assert_news("During the read")

    def test_a_write_that_is_on_disk_and_not_yet_published(self) -> None:
        """A commit writes its frames, then shows them through shared memory, which changes no file time."""
        disk = _Disk(self.db_path)
        disk.modified_ns, disk.now_ns = HOUR_NS + 1, 2 * HOUR_NS
        with closing(sqlite3.connect(self.db_path, isolation_level=None)) as conn, disk.shown():
            conn.execute(RENAME, ("Before",))
            SwarmDB(self.db_path).stamp()
            disk.is_frozen = True
            conn.execute("BEGIN IMMEDIATE")
            conn.execute(RENAME, ("Published",))
            self.assertEqual(self.title(), "Before")
            conn.execute("COMMIT")
            self.assertEqual(self.title(), "Published")

    def test_the_last_connection_closes_while_a_poll_looks_at_the_files(self) -> None:
        """The close moves a write from the WAL to the database file, and takes the WAL away."""
        at, looks = 0, ["first"]
        while at < len(looks):
            at += 1
            self.rename("Before")
            self.settle()
            self.assertEqual(self.title(), "Before")
            with closing(sqlite3.connect(self.db_path, isolation_level=None)) as conn:
                conn.execute(RENAME, ("Committed",))
                with self.subTest(closed_before=at), moments({at: conn.close}) as looks:
                    self.assertEqual(self.title(), "Committed")
        self.assertGreater(at, 2)

    def test_a_store_behind_a_link(self) -> None:
        link = self.home / "link.db"
        link.symlink_to(self.db_path)
        self.story.ctx = dataclasses.replace(self.story.ctx, db_path=link)
        with closing(sqlite3.connect(self.db_path, isolation_level=None)) as conn:
            for title in ("One", "Two"):  # with this connection open, they are in the WAL alone
                conn.execute(RENAME, (title,))
                self.settle()
                self.assert_news(title)


class TestSwitchedStore(_PollCase):
    """The path of a profile leads to another store during one poll. That store is never kept for it."""

    def setUp(self) -> None:
        super().setUp()
        self.here, self.other = self.home / "here", self.home / "other"
        for folder in (self.here, self.other):
            folder.mkdir()
            copy_store(self.db_path, folder / "swarm.db")
        with closing(sqlite3.connect(self.other / "swarm.db")) as conn, conn:
            conn.execute(
                "UPDATE swarms SET title = 'other', lead_session_id = 'other'"
            )  # at the same revision
        for number, folder in enumerate((self.here, self.other)):
            at = time.time_ns() - HOUR_NS + number
            os.utime(folder / "swarm.db", ns=(at, at))
        detail = f"/swarms/{self.story.sid}"
        head = str(self.get(detail)["head_seq"])
        self.routes: dict[str, dict[str, str]] = {
            "/swarms": {},
            detail: {"rev": "0", "since": head},
            f"{detail}/decisions": {},
        }

    def poll_between(self, route: str, there: Callable[[], None], back: Callable[[], None], *at: int) -> int:
        """One poll with the switch before moment `at[0]`, and the way back before `at[1]` or after the poll.
        Then three polls of the first store. Gives the number of moments of the poll."""
        with mock.patch.object(handlers, "_KEPT", KeptReads(limit=8)):
            with moments(dict(zip(at, (there, back), strict=False))) as seen:
                self.get(route, **self.routes[route])
            if len(seen) >= at[0] and (len(at) == 1 or len(seen) < at[1]):
                back()
            answers = [json.dumps(self.get(route, **self.routes[route])) for _ in range(3)]
        self.assertEqual(answers, [json.dumps(self.fresh(route, **self.routes[route]))] * 3)
        self.assertNotIn('"other"', answers[0])
        return len(seen)

    def test_a_link_that_leads_elsewhere_at_any_moment_of_a_poll(self) -> None:
        link = self.home / "profile"
        link.symlink_to(self.here)
        self.story.ctx = dataclasses.replace(self.story.ctx, db_path=link / "swarm.db")

        def lead_to(folder: Path) -> None:
            new = self.home / "new"
            new.symlink_to(folder)
            new.replace(link)

        for route in self.routes:
            last = self.poll_between(route, lambda: None, lambda: None, 1)
            for first in range(1, last + 1):
                for second in range(first + 1, last + 2):
                    with self.subTest(route=route, there=first, back=second):
                        self.poll_between(
                            route, lambda: lead_to(self.other), lambda: lead_to(self.here), first, second
                        )

    def test_a_folder_that_is_exchanged_at_any_moment_of_a_poll(self) -> None:
        self.story.ctx = dataclasses.replace(self.story.ctx, db_path=self.here / "swarm.db")
        away = self.home / "away"

        def there() -> None:
            self.here.rename(away)
            self.other.rename(self.here)

        def back() -> None:
            self.here.rename(self.other)
            away.rename(self.here)

        for route in self.routes:
            last = self.poll_between(route, lambda: None, lambda: None, 1)
            for first in range(1, last + 1):
                with self.subTest(route=route, there=first):
                    self.poll_between(route, there, back, first)


class TestSharedReads(_PollCase):
    def test_an_answer_that_its_caller_changes_leaves_the_next_one_alone(self) -> None:
        self.story.fail("impl-1")
        self.story.post(COORDINATOR_NAME, "REJECT @impl-1 no-proof")
        self.story.count("impl-1", 3)
        self.settle()

        def spoil(node: Any) -> None:
            for child in list(node.values()) if isinstance(node, dict) else node:
                if isinstance(child, (dict, list)):
                    spoil(child)
            node.clear()

        head = str(self.get(f"/swarms/{self.story.sid}")["head_seq"])
        paths: dict[str, dict[str, str]] = {
            "/swarms": {"state": "active"},
            "/health": {},
            f"/swarms/{self.story.sid}": {"rev": "0", "since": head},
            f"/swarms/{self.story.sid}/decisions": {"rev": "0"},
        }
        for path, query in paths.items():
            with self.subTest(path=path):
                expected = json.dumps(self.fresh(path, **query))
                for _ in range(2):
                    answer = self.get(path, **query)
                    self.assertEqual(json.dumps(answer), expected)
                    spoil(answer)

    def test_only_the_last_reads_are_kept(self) -> None:
        with mock.patch.object(handlers, "_KEPT", KeptReads(limit=2)):
            for state in ("active", "closed", "all"):
                self.get("/swarms", state=state)
            for state, is_read in (("all", False), ("closed", False), ("active", True), ("all", True)):
                with self.subTest(state=state), statements() as ran:
                    self.get("/swarms", state=state)
                    self.assertEqual(bool(ran), is_read)

    def test_polls_at_the_same_time_as_writes_never_go_back(self) -> None:
        client = PartsClient(self.story.ctx, self.story.sid)
        client.ask()
        seen: list[list[int]] = [[] for _ in range(4)]
        failures: list[BaseException] = []
        is_over = threading.Event()

        def poll(revs: list[int]) -> None:
            try:
                while not is_over.is_set():
                    revs.append(self.get(f"/swarms/{self.story.sid}", since="99")["rev"])
                    revs.append(self.get("/swarms", state="active")["swarms"][0]["rev"])
                    revs.append(self.get(f"/swarms/{self.story.sid}/decisions")["rev"])
            except BaseException as error:
                failures.append(error)

        threads = [threading.Thread(target=poll, args=(revs,)) for revs in seen]
        for thread in threads:
            thread.start()
        for number in range(20):
            self.rename(f"Title {number}")
            self.settle()
        is_over.set()
        for thread in threads:
            thread.join(60)
        self.assertEqual(failures, [])
        for revs in seen:
            self.assertEqual(revs, sorted(revs))
        self.assertEqual(self.title(), "Title 19")
        self.assert_true_answers()


if __name__ == "__main__":
    unittest.main()
