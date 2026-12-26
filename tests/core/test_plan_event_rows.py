"""The rows that a write leaves in `thread_events`, and the work it does for them inside the write lock."""

from __future__ import annotations

import random
import sqlite3
import tempfile
import unittest
from collections.abc import Callable
from functools import partial
from pathlib import Path
from typing import Any

from swarm_board.core.board import MemberDispatch, SwarmBoard
from swarm_board.core.db import SwarmDB
from swarm_board.core.models import (
    CheckinRequest,
    MemberSpec,
    MessageDraft,
    RunBinding,
    SwarmBoardError,
    SwarmSpec,
)
from swarm_board.core.plan_state import owner_state, plan_key_states, plan_transition_events
from swarm_board.core.projection import (
    SwarmSnapshot,
    derive_overview,
    load_member_statuses,
    load_owner_states,
    load_snapshot,
)
from tests.core.test_decisions_551 import fields

Key = tuple[str, str]
Row = tuple[str, str, str, int]


class _Case(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory(prefix="swarm-board-event-rows-", dir="/var/tmp")
        self.addCleanup(tmp.cleanup)
        self.now = 1_700_000_000
        self.db = SwarmDB(Path(tmp.name) / "swarm.db")
        self.board = SwarmBoard(self.db, clock=lambda: self.now, max_live_members=1_000)

    def start(self, plan: dict[str, Any], *members: MemberSpec) -> None:
        self.sid = self.board.create_swarm(SwarmSpec("Rows", "lead", "conv", members=members, plan=plan)).id

    def run_member(self, name: str, turn: int = 1) -> None:
        self.board.bind_member_run(
            self.sid, name, RunBinding(f"sa-{name}", f"cs-{name}"), supersede_open=turn > 1
        )

    def post(self, author: str, text: str) -> None:
        self.board.post_message(self.sid, MessageDraft(author, text))

    def rows(self) -> list[Row]:
        return self.db.read(
            lambda conn: [
                tuple(row)
                for row in conn.execute(
                    "SELECT thread_key, task_key, kind, at FROM thread_events ORDER BY id"
                )
            ]
        )

    def states(self) -> dict[Key, str]:
        """The state of every thread and task of the Plan, derived from the whole Swarm at this second."""

        def _q(conn: sqlite3.Connection) -> dict[Key, str]:
            snapshot = load_snapshot(conn, self.sid, include_thread_times=True)
            assert snapshot is not None
            return plan_key_states(snapshot.swarm.plan, snapshot.plan_keys, self._owner_states(snapshot))

        return self.db.read(_q)

    def _owner_states(self, snapshot: SwarmSnapshot) -> dict[str, str]:
        return {
            row.name: owner_state(row.status, row.state, row.verdict.kind if row.verdict else None)
            for row in derive_overview(snapshot, now=self.now)
        }

    def assert_rows_of(self, write: Callable[[], object]) -> bool:
        """`write` leaves the rows that the whole Plan before and after it gives, in the order of the Plan."""
        before, stored = self.states(), self.rows()
        try:
            write()
        except SwarmBoardError:
            self.assertEqual(self.rows(), stored)
            return False
        expected = []
        for key, state in self.states().items():
            kinds = [kind for thread, task, kind, _ in stored if (thread, task) == key]
            for kind in plan_transition_events(
                before.get(key), state, has_start="start" in kinds, last_kind=kinds[-1] if kinds else None
            ):
                expected.append((*key, kind, self.now))
        self.assertEqual(self.rows()[len(stored) :], expected)
        return True


class _TwoMembersCase(_Case):
    """Two Members share a thread, each with one task."""

    def setUp(self) -> None:
        super().setUp()
        tasks = [{"title": "Parser", "owner": "impl-1"}, {"title": "Writer", "owner": "impl-2"}]
        plan = {"threads": [{"title": "Build", "tasks": tasks}]}
        self.start(plan, MemberSpec("impl-1"), MemberSpec("impl-2"), MemberSpec("rev-1", "verifier"))

    def new_rows(self, write: Callable[[], object]) -> list[tuple[str, str]]:
        """The rows of `write` as (title, kind)."""
        titles = self.db.read(
            lambda conn: {
                (row[0], row[1]): row[2] or "Build"
                for row in conn.execute("SELECT thread_key, task_key, task_identity FROM plan_keys")
            }
        )
        stored = len(self.rows())
        write()
        return [(titles[thread, task], kind) for thread, task, kind, _ in self.rows()[stored:]]

    def deliver(self, *names: str) -> None:
        for name in names:
            self.run_member(name)
            self.post(name, "[done] built")
            self.board.finish_member_run(f"cs-{name}")


class TestTheRowsOfOneCause(_TwoMembersCase):
    def test_a_reject_reopens_and_the_read_of_it_leaves_no_row(self) -> None:
        self.deliver("impl-1", "impl-2")
        reject = "[done] @impl-1 checked\nREJECT @impl-1 tests"
        self.assertEqual(
            self.new_rows(lambda: self.post("rev-1", reject)), [("Build", "reopen"), ("Parser", "reopen")]
        )
        self.assertEqual(self.states()[self.rows()[0][0], ""], "needs_attention")
        self.assertEqual(self.new_rows(lambda: self.board.read_messages(self.sid, reader="impl-1")), [])
        self.assertEqual(self.states()[self.rows()[0][0], ""], "done")
        self.assertEqual(self.new_rows(lambda: self.post("rev-1", "@impl-1 thanks")), [])
        # The thread was never said to have ended again, so the next Run does not reopen it twice.
        self.now += 1
        self.assertEqual(self.new_rows(lambda: self.run_member("impl-1", turn=2)), [])
        self.assertEqual(self.states()[self.rows()[0][0], ""], "moving")

    def test_a_reject_that_a_running_member_did_not_read_reopens_at_its_stop(self) -> None:
        self.run_member("impl-1")
        self.post("impl-1", "[done] built")
        self.assertEqual(self.new_rows(lambda: self.post("rev-1", "[done] no\nREJECT @impl-1 tests")), [])
        self.assertEqual(
            self.new_rows(lambda: self.board.finish_member_run("cs-impl-1")), [("Parser", "reopen")]
        )

    def test_a_reject_in_a_brief_reopens_too(self) -> None:
        self.deliver("impl-1")
        brief = "Repair what this says.\nREJECT @impl-1 tests\nfor @impl-1"
        late = MemberSpec("impl-3", brief=brief)
        self.assertEqual(
            self.new_rows(lambda: self.board.enlist_members(self.sid, [late])), [("Parser", "reopen")]
        )

    def test_a_close_reopens_what_the_lead_had_done(self) -> None:
        tasks = [{"title": "Report", "owner": "coordinator"}]
        self.board.update_plan(self.sid, {"threads": [{"title": "Build", "tasks": tasks}]})
        self.assertEqual(
            self.new_rows(lambda: self.post("coordinator", "[done] sent")),
            [("Build", "end"), ("Report", "end")],
        )
        self.assertEqual(
            self.new_rows(lambda: self.board.close_swarm(self.sid)),
            [("Build", "reopen"), ("Report", "reopen")],
        )

    def test_a_delivery_from_before_the_start_of_an_earlier_run_does_not_count(self) -> None:
        self.run_member("impl-1")
        self.now -= 20
        self.run_member("impl-1", turn=2)
        self.now += 5
        self.assertEqual(self.new_rows(lambda: self.post("impl-1", "[done] built")), [])
        self.now += 20
        self.assertEqual(self.new_rows(lambda: self.post("impl-1", "[done] built")), [("Parser", "end")])

    def test_a_state_that_time_alone_changed_leaves_no_row(self) -> None:
        self.post("impl-1", "Shall I begin?")
        task = self.states().keys()
        self.assertEqual({self.states()[key] for key in task}, {"queued"})
        self.now += 601
        self.assertIn("needs_attention", self.states().values())
        self.assertEqual(self.new_rows(lambda: self.post("rev-1", "a note")), [])
        self.assertEqual(self.new_rows(lambda: self.run_member("impl-1")), [])
        # The other owner keeps the thread started, whatever its own state is by now.
        self.assertEqual(self.new_rows(lambda: self.run_member("impl-2")), [("Writer", "start")])

    def test_a_dispatch_without_a_task_starts_and_a_dispatch_with_one_does_not(self) -> None:
        lost, sent = MemberDispatch("impl-1", None, None), MemberDispatch("impl-2", "sa-impl-2", None)
        self.assertEqual(self.new_rows(lambda: self.board.record_member_dispatches(self.sid, [sent])), [])
        self.assertEqual(
            self.new_rows(lambda: self.board.record_member_dispatches(self.sid, [lost])),
            [("Build", "start"), ("Parser", "start")],
        )
        self.assertEqual(
            self.new_rows(lambda: self.board.kill_member(self.sid, "impl-1")), [("Parser", "end")]
        )

    def test_a_new_member_reopens_the_thread_of_a_task_that_only_its_name_shows(self) -> None:
        tasks = [{"title": "Parser", "owner": "impl-1"}, {"id": "extra", "title": "", "owner": "impl-3"}]
        self.board.update_plan(self.sid, {"threads": [{"title": "Build", "tasks": tasks}]})
        self.deliver("impl-1")
        self.assertEqual(
            self.new_rows(lambda: self.board.enlist_members(self.sid, [MemberSpec("impl-3")])),
            [("Build", "reopen")],
        )


class TestTheRowsOfASharedTask(_TwoMembersCase):
    """What moves a task of several owners, and that the task of one owner stays as it was."""

    def share(self, *owners: str) -> None:
        self.board.update_plan(
            self.sid, {"threads": [{"title": "Build", "tasks": [{"title": "Report", "owner": list(owners)}]}]}
        )

    def test_every_owner_moves_the_task(self) -> None:
        self.share("impl-2", "impl-1")
        both = [("Build", "start"), ("Report", "start")]
        self.assertEqual(self.new_rows(lambda: self.run_member("impl-1")), both)
        self.assertEqual(self.new_rows(lambda: self.post("impl-1", "[done] built")), [])
        self.assertEqual(self.new_rows(lambda: self.run_member("impl-2")), [])
        self.assertEqual(
            self.new_rows(lambda: self.post("impl-2", "[done] built")), [("Build", "end"), ("Report", "end")]
        )
        self.now += 1
        self.assertEqual(
            self.new_rows(lambda: self.run_member("impl-1", turn=2)),
            [("Build", "reopen"), ("Report", "reopen")],
        )

    def test_a_retirement_without_a_delivery_starts_a_task_that_waited(self) -> None:
        self.share("impl-1", "impl-2")
        self.assertEqual(
            self.new_rows(lambda: self.board.kill_member(self.sid, "impl-2")),
            [("Build", "start"), ("Report", "start")],
        )

    def test_a_retirement_ends_the_task_of_one_owner_that_had_stopped(self) -> None:
        self.run_member("impl-1")
        self.board.finish_member_run("cs-impl-1")
        self.assertEqual(
            self.new_rows(lambda: self.board.kill_member(self.sid, "impl-1")), [("Parser", "end")]
        )

    def test_a_retirement_after_a_reject_reopens_only_the_shared_task(self) -> None:
        tasks = [{"title": "Report", "owner": ["impl-1", "impl-2"]}, {"title": "Parser", "owner": "impl-1"}]
        reopened = [("Build", "reopen"), ("Report", "reopen")]
        # Only a verifier or the Lead gives a verdict, and a verifier only in a post that opens with [done].
        for author, text, rows in (
            ("impl-2", "[done] all of it\nREJECT @impl-1 tests", []),
            ("rev-1", "wrong\nREJECT @impl-1 tests", []),
            ("rev-1", "[done] checked\nREJECT @impl-1 tests", reopened),
            ("rev-1", "[done] checked\nREJECT @impl-1 tests\nACCEPT @impl-1", reopened),
            ("coordinator", "REJECT @impl-1 tests", reopened),
        ):
            with self.subTest(author=author, text=text):
                self.setUp()
                self.board.update_plan(self.sid, {"threads": [{"title": "Build", "tasks": tasks}]})
                self.deliver("impl-2")
                self.run_member("impl-1")
                self.post("impl-1", "[done] built")
                # A delivery stays Done while its Member runs and has not read the REJECT.
                self.assertEqual(self.new_rows(partial(self.post, author, text)), [])
                self.assertEqual(self.new_rows(lambda: self.board.kill_member(self.sid, "impl-1")), rows)

    def test_a_reject_of_a_member_that_was_retired_before_is_no_verdict(self) -> None:
        self.share("impl-1", "impl-2")
        self.deliver("impl-1", "impl-2")
        self.assertEqual(self.new_rows(lambda: self.board.kill_member(self.sid, "impl-1")), [])
        reject = "[done] checked\nREJECT @impl-1 tests"
        self.assertEqual(self.new_rows(lambda: self.post("rev-1", reject)), [])

    def test_a_reject_before_the_last_delivery_does_not_count_after_a_retirement(self) -> None:
        self.share("impl-1", "impl-2")
        self.deliver("impl-1", "impl-2")
        self.post("rev-1", "[done] no\nREJECT @impl-1 tests")
        self.now += 1
        self.run_member("impl-1", turn=2)
        self.assertEqual(
            self.new_rows(lambda: self.post("impl-1", "[done] repaired")),
            [("Build", "end"), ("Report", "end")],
        )
        self.assertEqual(self.new_rows(lambda: self.board.kill_member(self.sid, "impl-1")), [])

    def test_a_name_that_is_not_on_the_roster_holds_the_task_until_it_delivers(self) -> None:
        self.share("impl-1", "late-1")
        self.assertEqual(
            self.new_rows(lambda: self.run_member("impl-1")), [("Build", "start"), ("Report", "start")]
        )
        self.assertEqual(self.new_rows(lambda: self.post("impl-1", "[done] built")), [])
        self.assertEqual(
            self.new_rows(lambda: self.board.enlist_members(self.sid, [MemberSpec("late-1")])), []
        )
        self.assertEqual(self.new_rows(lambda: self.run_member("late-1")), [])
        self.assertEqual(
            self.new_rows(lambda: self.post("late-1", "[done] built")), [("Build", "end"), ("Report", "end")]
        )


class TestTheRowsOfAnyWrite(_Case):
    def test_random_writes_leave_the_rows_of_the_whole_plan(self) -> None:
        kinds: set[str] = set()
        for seed in range(4):
            with self.subTest(seed=seed):
                self.setUp()
                kinds |= self._sequence(random.Random(seed))
        self.assertEqual(kinds, {"start", "end", "reopen"})

    def test_random_writes_with_several_owners_leave_the_rows_of_the_whole_plan(self) -> None:
        kinds: set[str] = set()
        for seed in range(100, 108):
            with self.subTest(seed=seed):
                self.setUp()
                kinds |= self._sequence(random.Random(seed), most_owners=3)
        self.assertEqual(kinds, {"start", "end", "reopen"})

    def _plan(self, rng: random.Random, names: list[str], most_owners: int) -> dict[str, Any]:
        owners = [*names, "coordinator", "nobody", "late-6", "late-7"]

        def owner() -> Any:
            if most_owners == 1:
                return rng.choice(owners)
            several = rng.choices(owners, k=rng.randint(1, most_owners))
            return several if len(several) > 1 or rng.random() < 0.3 else several[0]

        threads: list[Any] = []
        for t in range(rng.randint(2, 5)):
            tasks = [{"title": f"Task {k}", "owner": owner()} for k in range(rng.choice((0, 1, 1, 2, 3)))]
            thread: dict[str, Any] = {"title": f"Thread {t}", "tasks": tasks}
            if rng.random() < 0.2:
                thread = {"goal": f"No name {t}", "tasks": tasks}
            if rng.random() < 0.3:
                tasks.append({"id": "only-owner", "title": "", "owner": owner()})
            threads.append(thread)
        rng.shuffle(threads)
        return {"threads": threads}

    def _sequence(self, rng: random.Random, most_owners: int = 1) -> set[str]:
        names = [f"impl-{n}" for n in range(1, 5)] + ["rev-1", "rev-2"]
        self.start(
            self._plan(rng, names, most_owners),
            *(MemberSpec(n, "verifier" if "rev" in n else "worker") for n in names),
        )
        texts = (
            "[done] built",
            "[checkpoint] half",
            "Shall I go on?",
            "a note",
            "[done] @{0} REJECT @{0} tests",
        )

        def text() -> str:
            line = rng.choice(texts).format(rng.choice(names))
            call = rng.choice(("", "", " @all", f" @{rng.choice(names)}"))
            verdict = f"\nREJECT @{rng.choice(names)} tests" if rng.random() < 0.25 else ""
            return line + call + verdict

        def one_write() -> None:
            name = rng.choice(names)
            kind = rng.choice(("post", "post", "post", "run", "run", "stop", "stop", "read", "rare"))
            if kind == "read":
                # A read moves a state too, and leaves no row.
                stored = self.rows()
                self.board.read_messages(self.sid, reader=name)
                self.assertEqual(self.rows(), stored)
                return
            if kind == "rare":
                kind = rng.choice(("kill", "enlist", "enlist", "plan", "dispatch", "checkin", "decision"))
            if most_owners > 1 and rng.random() < 0.08:
                kind = "kill"
            author = rng.choice((name, name, "coordinator"))
            said, plan, turn = text(), self._plan(rng, names, most_owners), rng.randint(1, 2)
            sent = MemberDispatch(name, None if rng.random() < 0.5 else f"sa-{name}", None)
            place = f"Thread {rng.randint(0, 6)}" if rng.random() < 0.6 else None
            late = MemberSpec(
                f"late-{len(names)}", brief=text() if rng.random() < 0.6 else None, thread=place
            )
            writes: dict[str, Callable[[], object]] = {
                "post": lambda: self.post(author, said),
                "run": lambda: self.run_member(name, turn),
                "stop": lambda: self.board.finish_member_run(f"cs-{name}"),
                "kill": lambda: self.board.kill_member(self.sid, name),
                "enlist": lambda: self.board.enlist_members(self.sid, [late]),
                "plan": lambda: self.board.update_plan(self.sid, plan),
                "dispatch": lambda: self.board.record_member_dispatches(self.sid, [sent]),
                "checkin": lambda: self._check_in(name),
                "decision": lambda: self.board.ask_decision(self.sid, fields()),
            }
            if self.assert_rows_of(writes[kind]) and kind == "enlist":
                names.append(late.name)
            self.assert_statuses_of(rng.sample(names, rng.randint(1, 4)))

        for step in range(70):
            self.now += rng.choice((0, 0, 1, 30, 601, 901, 4_000, -20))
            with self.subTest(step=step):
                one_write()
        self.assertTrue(self.assert_rows_of(lambda: self.board.close_swarm(self.sid)))
        return {kind for _, _, kind, _ in self.rows()}

    def assert_statuses_of(self, names: list[str]) -> None:
        def _q(conn: sqlite3.Connection) -> tuple[dict[str, str], dict[str, str]]:
            snapshot = load_snapshot(conn, self.sid)
            assert snapshot is not None
            overview = {row.name: row.status for row in derive_overview(snapshot, now=self.now)}
            some = load_member_statuses(conn, snapshot.swarm, [*names, "nobody"], now=self.now)
            return dict(some), {name: overview[name] for name in names}

        self.assertEqual(*self.db.read(_q))

        def _owners(conn: sqlite3.Connection) -> tuple[dict[str, str], dict[str, str]]:
            snapshot = load_snapshot(conn, self.sid)
            assert snapshot is not None
            whole = self._owner_states(snapshot)
            return load_owner_states(conn, snapshot.swarm, [*names, "nobody"], now=self.now), {
                name: whole[name] for name in names
            }

        self.assertEqual(*self.db.read(_owners))

    def _check_in(self, name: str) -> None:
        self.board.record_lead_child(
            parent_session_id="lead", subagent_id=f"sa-{name}", marker=(self.sid, name)
        )
        self.board.checkin_member(self.sid, name, CheckinRequest("conv", f"sa-{name}", f"cs-{name}"))


class _CountedRow(sqlite3.Row):
    """A row that says so when Python gets it."""

    fetched = 0

    def __new__(cls, cursor: sqlite3.Cursor, row: tuple[Any, ...]) -> _CountedRow:
        cls.fetched += 1
        return super().__new__(cls, cursor, row)


class _CountingDB(SwarmDB):
    """Counts the statements between BEGIN IMMEDIATE and COMMIT, and the rows that they give to Python."""

    def _connect(self, path: str | None = None) -> sqlite3.Connection:
        conn = super()._connect(path)
        conn.row_factory = _CountedRow
        self.statements: list[str] = []

        def seen(statement: str) -> None:
            if statement == "BEGIN IMMEDIATE":
                self.statements, _CountedRow.fetched = [], 0
            else:
                self.statements.append(statement)

        conn.set_trace_callback(seen)
        return conn


class TestTheWorkOfAPostInsideTheLock(_Case):
    """`_grow` makes a Swarm of a given size, whose Members all own a task and mostly have ended."""

    def _grow(self, members: int, posts: int) -> _CountingDB:
        names = [f"impl-{n}" for n in range(1, members + 1)]
        tasks = [{"title": f"Work of {name}", "owner": name} for name in names]
        threads = [{"title": f"Thread {at}", "tasks": tasks[at : at + 3]} for at in range(0, members, 3)]
        self.start({"threads": threads}, *(MemberSpec(name) for name in names))
        ended = [name for name in names if name not in ("impl-1", "impl-2")]

        def _tx(conn: sqlite3.Connection) -> None:
            conn.executemany(
                "INSERT INTO member_runs "
                "(swarm_id, member, subagent_id, child_session_id, started_at, ended_at) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                [(self.sid, name, f"sa-{name}", f"cs-{name}", self.now, self.now) for name in ended],
            )
            conn.executemany(
                "UPDATE members SET run_state = 'stopped', subagent_id = ? WHERE swarm_id = ? AND name = ?",
                [(f"sa-{name}", self.sid, name) for name in ended],
            )
            conn.executemany(
                "INSERT INTO messages (swarm_id, seq, author, kind, text, mentions_json, created_at) "
                "VALUES (?, ?, ?, 'post', ?, ?, ?)",
                [
                    (self.sid, n, names[n % members], f"note {n}", f'["{names[-n % members]}"]', self.now)
                    for n in range(1, posts + 1)
                ],
            )
            conn.execute("UPDATE swarms SET head_seq = ? WHERE id = ?", (posts, self.sid))

        self.db.write_transaction(_tx)
        self.run_member("impl-1")
        self.run_member("impl-2")
        self.now += 5
        counted = _CountingDB(self.db.path)
        self.board = SwarmBoard(counted, clock=lambda: self.now)
        return counted

    def test_an_enlist_into_a_thread_writes_only_the_keys_of_its_task(self) -> None:
        counted = self._grow(330, 1_400)
        self.board = SwarmBoard(counted, clock=lambda: self.now, max_live_members=1_000)
        self.board.enlist_members(self.sid, [MemberSpec("late-1", thread="Thread 3", task="More")])
        written = [s for s in counted.statements if s.startswith(("INSERT", "UPDATE", "DELETE"))]
        self.assertEqual(
            [s.split("(")[0].strip() for s in written if "plan_keys" in s], ["INSERT INTO plan_keys"]
        )
        self.assertLessEqual(len(counted.statements), 45)

    def test_the_statements_and_the_rows_stay_the_same_in_a_large_swarm(self) -> None:
        for text, most_statements, most_rows in (
            ("halfway @coordinator", 20, 12),
            # Who joined with the first Wave, and the key of each thread and task.
            ("[done] built", 32, 850),
        ):
            work = []
            for members, posts in ((9, 40), (330, 1_400)):
                with self.subTest(text=text, members=members, posts=posts):
                    self.setUp()
                    counted = self._grow(members, posts)
                    self.post("impl-1", text)
                    work.append(len(counted.statements))
                    self.assertLessEqual(len(counted.statements), most_statements)
                    # Every post resolves its calls against the names of the roster, the Lead included.
                    self.assertLessEqual(_CountedRow.fetched, members + 1 + most_rows)
            self.assertEqual(work[0], work[1], text)


if __name__ == "__main__":
    unittest.main()
