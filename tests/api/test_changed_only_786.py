"""After a write, a poll derives only the Swarm that changed, and a round of the pane reads its rows once."""

from __future__ import annotations

import dataclasses
import json
import os
import re
import sqlite3
import subprocess
import sys
import unittest
from collections import Counter
from collections.abc import Callable, Iterator
from contextlib import closing, contextmanager
from typing import Any
from unittest import mock

from swarm_board.api import handlers
from swarm_board.core import projection, swarm_rows
from swarm_board.core.lead_activity import busy_record
from swarm_board.core.live_file import folder_of, write_live
from swarm_board.core.models import MemberSpec, MessageDraft, SwarmSpec

from .poll_story import copy_store
from .test_quiet_poll import _PollCase, statements

ALL_ROWS = re.compile(r"json_group_array\(json_array\(.* FROM (\w+) WHERE")


@contextmanager
def derived() -> Iterator[list[str]]:
    """The id of each Swarm that is derived inside."""
    swarm_ids: list[str] = []
    real = projection._load_swarm_snapshot

    def load(conn: sqlite3.Connection, swarm: Any, *args: Any, **kwargs: Any) -> Any:
        swarm_ids.append(swarm.id)
        return real(conn, swarm, *args, **kwargs)

    with mock.patch.object(projection, "_load_swarm_snapshot", load):
        yield swarm_ids


@contextmanager
def parsed() -> Iterator[Counter[str]]:
    """How many rows of each table are parsed inside."""
    rows: Counter[str] = Counter()

    def counted(table: str, parse: Callable[[Any], Any]) -> Callable[[Any], Any]:
        def run(row: Any) -> Any:
            rows[table] += 1
            return parse(row)

        return run

    parsers = {table: counted(table, parse) for table, parse in swarm_rows._PARSERS.items()}
    with mock.patch.dict(swarm_rows._PARSERS, parsers):
        yield rows


class _ManySwarms(_PollCase):
    def setUp(self) -> None:
        super().setUp()
        self.detail = f"/swarms/{self.story.sid}"
        self.others = [self.add(f"Other {n}") for n in range(59)]
        self.settle()

    def add(self, title: str) -> str:
        members = (MemberSpec(name="impl-1", brief="Build"), MemberSpec(name="rev-1", role="verifier"))
        spec = SwarmSpec(
            title=title, lead_session_id=title, lead_conversation_id=title, plan={}, members=members
        )
        return self.story.board.create_swarm(spec).id

    def poll_both(self, **query: str) -> None:
        held = self.polls()
        self.get(self.detail, **held[self.detail], **query)
        self.get("/swarms", **held["/swarms"], **query)


class TestOnlyWhatChanged(_ManySwarms):
    def test_after_a_post_the_list_derives_that_swarm_alone(self) -> None:
        self.get("/swarms")
        for sid in (self.others[7], self.story.sid):
            self.story.board.post_message(sid, MessageDraft(author="impl-1", text="News"))
            with self.subTest(sid=sid), derived() as swarm_ids:
                (row,) = [row for row in self.get("/swarms")["swarms"] if row["id"] == sid]
                self.assertEqual(swarm_ids, [sid])
                self.get("/swarms")
                self.assertEqual(swarm_ids, [sid], "and the poll after it derives none")
                self.assertEqual(row, next(s for s in self.fresh("/swarms")["swarms"] if s["id"] == sid))

    def test_a_write_that_moves_no_revision_derives_its_swarm_too(self) -> None:
        story = self.story
        story.start("impl-1")
        self.poll_both()
        rev = self.get(self.detail)["rev"]
        story.wait(5)
        story.lead("working")
        with derived() as swarm_ids:
            self.get("/swarms")
        self.assertEqual(swarm_ids, [story.sid])
        self.assertEqual(self.get(self.detail)["rev"], rev)
        self.assert_true_answers()

    def test_after_a_post_only_its_row_is_parsed(self) -> None:
        story = self.story
        story.start("impl-1")
        for n in range(30):
            story.post("impl-1", f"Note {n} for @impl-2")
        self.poll_both()
        story.post("impl-1", "News for @impl-2")
        with parsed() as rows:
            self.get(self.detail)
            self.get("/swarms")
        self.assertEqual(rows, {"messages": 1})
        self.assert_true_answers()

    def test_a_row_that_is_changed_or_taken_away_is_seen(self) -> None:
        for n in range(5):
            self.story.post("impl-1", f"Note {n}")
        self.story.show_picture("impl-1", "A screen", "The pane")
        self.poll_both()
        for change in (
            "UPDATE post_pictures SET bytes = NULL",
            "DELETE FROM decisions",
            "UPDATE messages SET text = '[done] x' WHERE seq = (SELECT MAX(seq) FROM messages)",
            "UPDATE messages SET text = 'Mote' WHERE seq = 5",
            "DELETE FROM messages WHERE seq = 6",
            "UPDATE members SET role = 'scout' WHERE name = 'impl-2'",
            "DELETE FROM audit_events",
        ):
            with self.subTest(change), closing(sqlite3.connect(self.db_path)) as conn:
                with conn:
                    self.assertGreater(conn.execute(change).rowcount, 0)
                self.assert_true_answers(change)

    def test_a_restored_store_with_the_same_revision_is_seen(self) -> None:
        saved = self.home / "saved.db"
        copy_store(self.db_path, saved)
        self.story.post("impl-1", "The post that goes away")
        self.poll_both()
        with closing(sqlite3.connect(self.db_path)) as conn, closing(sqlite3.connect(saved)) as old:
            with old:
                old.execute("UPDATE swarms SET rev = rev + 1, head_seq = head_seq + 1")
                old.execute(
                    "INSERT INTO messages SELECT swarm_id, MAX(seq) + 1, author, kind, 'Another post',"
                    " mentions_json, mention_all, refs_json, created_at FROM messages WHERE swarm_id = ?",
                    (self.story.sid,),
                )
            old.backup(conn)
        self.assert_true_answers()
        self.assertIn("Another post", json.dumps(self.get(self.detail)["messages"]))

    def test_each_step_of_a_continued_member_is_seen(self) -> None:
        """Its state comes from its Runs, its mail and what the Lead posted around the newest Run."""
        story = self.story
        story.start("impl-1")
        story.post("impl-1", "[done] ready")
        rules = []
        steps: tuple[Callable[[], object], ...] = (
            lambda: story.stop("impl-1"),
            lambda: story.post("coordinator", "@impl-1 one more test"),
            lambda: story.start("impl-1", 2),
            lambda: story.stop("impl-1", 2),
            lambda: story.start("impl-1", 3),
            lambda: story.post("coordinator", "@impl-1 and one for this Run"),
            lambda: story.stop("impl-1", 3),
            lambda: story.read("impl-1"),
        )
        for step in steps:
            self.poll_both()
            story.wait(5)
            step()
            self.assert_true_answers()
            (row,) = [one for one in self.get(self.detail)["overview"]["members"] if one["name"] == "impl-1"]
            rules.append(row["rule"])
        delivered, runs = "latest_post_done", "run_active"
        left = "ended_with_unread"
        self.assertEqual(rules, [delivered, delivered, runs, delivered, runs, runs, left, delivered])

    def test_a_write_of_another_process_is_seen(self) -> None:
        self.poll_both()
        code = "import sqlite3, sys; c = sqlite3.connect(sys.argv[1]); c.execute(sys.argv[2]); c.commit()"
        change = "UPDATE members SET run_state = 'killed', killed_at = 1 WHERE name = 'impl-2'"
        subprocess.run([sys.executable, "-I", "-c", code, str(self.db_path), change], check=True)
        self.assert_true_answers()

    def test_every_table_that_a_snapshot_reads_is_compared(self) -> None:
        story = self.story
        for _ in story.play(counts=True):
            pass
        with statements() as ran:
            self.fresh(self.detail)
            self.fresh("/swarms")
        read = {table for sql in ran for table in re.findall(r"\b(?:FROM|JOIN)\s+([a-z_]+)", sql)}
        self.assertEqual(read - {"json_each", "pragma_table_info", "swarms"}, set(swarm_rows._TABLES))

    def test_a_swarm_that_was_open_loses_its_rows_and_is_not_derived_again(self) -> None:
        self.get("/swarms")
        opened = [*self.others[:7], self.story.sid]
        for sid in opened:
            self.get(f"/swarms/{sid}")
        self.story.board.post_message(self.others[20], MessageDraft(author="impl-1", text="News"))
        with derived() as swarm_ids:
            answer = self.get("/swarms")
        self.assertEqual(swarm_ids, [self.others[20]])
        self.assertEqual(answer, self.fresh("/swarms"))
        kept = handlers._KEPT.swarms._entries.items()
        left = [entry for (path, _), entry in kept if path == str(self.db_path) and entry.rows is None]
        self.assertEqual(len(left), 56)
        for entry in left:
            held = entry.snapshot
            self.assertEqual((held.audit_events, held.thread_events, held.pictures), ((), (), ()))
        for sid in opened:
            self.assertEqual(self.get(f"/swarms/{sid}"), self.fresh(f"/swarms/{sid}"))

    def test_few_swarms_keep_their_rows(self) -> None:
        for sid in (*self.others[:9], self.story.sid):
            self.get(f"/swarms/{sid}")
        kept = handlers._KEPT.swarms._entries.values()
        self.assertEqual(sum(entry.rows is not None for entry in kept), 4)
        for sid in self.others[:9]:
            self.assertEqual(self.get(f"/swarms/{sid}"), self.fresh(f"/swarms/{sid}"))


class TestWhatIsNotInTheStore(_ManySwarms):
    """What a Member does now comes from a small file, and no write of the store says that it changed."""

    def does(self, **said: list[Any]) -> None:
        story = self.story
        (run,) = [
            one for one in story.board.list_member_runs(story.sid) if one.child_session_id == "cs-impl-1-1"
        ]
        entry = {"swarm": story.sid, "seen": story.now, **said}
        process = dataclasses.asdict(busy_record("working", 0, pid=os.getpid(), gateway_pid=None))
        write_live(folder_of(self.db_path), json.dumps({"process": process, "runs": {str(run.id): entry}}))

    def live(self, **query: str) -> Any:
        answer = self.get(self.detail, **query)
        self.assertEqual(answer, self.fresh(self.detail, **query))
        return answer.get("live_actions", {}).get("impl-1")

    def test_a_new_action_comes_from_kept_reads_and_the_store_is_not_read(self) -> None:
        story = self.story
        story.start("impl-1")
        self.does(running=["run", story.now])
        self.poll_both(round="p.1")
        self.settle()
        self.poll_both(round="p.1")
        held = self.polls()[self.detail]
        for said, shown in (
            ({"running": ["edit", story.now]}, {"running": {"kind": "edit", "since": story.now}}),
            ({"done": ["read", story.now]}, {"done": {"kind": "read", "at": story.now}}),
            ({}, None),
        ):
            self.does(**said)
            with self.subTest(said), statements() as ran, derived() as swarm_ids:
                answer = self.get(self.detail, **held, round="p.1")
            self.assertEqual((ran, swarm_ids), ([], []))
            self.assertEqual(answer["unchanged"], True)
            self.assertEqual(answer.get("live_actions", {}).get("impl-1"), shown)

    def test_a_kept_swarm_that_is_derived_again_brings_no_older_action(self) -> None:
        story = self.story
        story.start("impl-1")
        self.does(running=["run", story.now])
        self.poll_both(round="p.1")
        self.does(running=["edit", story.now])
        story.post("impl-2", "News")
        self.assertEqual(self.live(round="p.2"), {"running": {"kind": "edit", "since": story.now}})
        self.does(done=["read", story.now])
        story.post("impl-2", "More")
        self.get("/swarms", round="p.3")  # the list derives the Swarm, the detail takes it over
        self.assertEqual(self.live(round="p.3"), {"done": {"kind": "read", "at": story.now}})
        story.stop("impl-1")
        self.assertIsNone(self.live(round="p.4"), "the file still has the Run, which has ended")


class TestOneRound(_ManySwarms):
    def rows_read(self, ran: list[str]) -> int:
        """How often the posts of the open Swarm were read."""
        return sum(
            found[1] == "messages" and self.story.sid in sql for sql in ran if (found := ALL_ROWS.search(sql))
        )

    def test_both_requests_of_a_round_read_the_open_swarm_once(self) -> None:
        for number, order in enumerate(((self.detail, "/swarms"), ("/swarms", self.detail))):
            self.poll_both()
            self.story.post("impl-1", f"News {number}")
            with self.subTest(order=order), statements() as ran, derived() as swarm_ids:
                answers = {path: self.get(path, round=f"p.{number}") for path in order}
            self.assertEqual(self.rows_read(ran), 1)
            self.assertEqual(swarm_ids, [self.story.sid])
            for path, answer in answers.items():
                self.assertEqual(answer, self.fresh(path))

    def test_a_round_that_no_pane_sends_is_none(self) -> None:
        for odd in (
            "p" * 9 + ".1",
            "p." + "1" * 13,
            "p.1" * 5000,
            "",
            "p",
            "p.",
            "P.1",
            "p.1\n",
            "p.\u0661",
            "a b.1",
        ):
            self.poll_both()
            self.story.post("impl-1", "News")
            with self.subTest(odd[:20]):
                for path in (self.detail, "/swarms"):
                    self.assertEqual(self.get(path, round=odd), self.fresh(path))
                kept = handlers._KEPT.swarms._entries.values()
                self.assertEqual({entry.round_id for entry in kept} & {odd}, set())

    def test_a_round_never_hides_a_later_write_for_longer_than_itself(self) -> None:
        self.poll_both()
        self.story.post("impl-1", "News")
        self.get(self.detail, round="p.1")
        with closing(sqlite3.connect(self.db_path)) as conn, conn:
            conn.execute("DELETE FROM members WHERE name = 'scout-1'")  # and no new revision
        self.settle()
        self.get("/swarms", round="p.1")
        self.assertEqual(self.get("/swarms", round="p.2"), self.fresh("/swarms"))
        self.assertEqual(self.get(self.detail, round="p.2"), self.fresh(self.detail))

    def test_a_new_revision_inside_a_round_is_shown_in_it(self) -> None:
        self.get(self.detail, round="p.1")
        self.story.post("impl-1", "[done] News")
        self.assertEqual(self.get("/swarms", round="p.1"), self.fresh("/swarms"))

    def test_another_store_never_answers_a_round(self) -> None:
        twin = self.home / "twin.db"
        copy_store(self.db_path, twin)
        with closing(sqlite3.connect(twin)) as conn, conn:
            conn.execute("DELETE FROM members WHERE name = 'scout-1'")
        self.get(self.detail, round="p.1")
        self.story.ctx = dataclasses.replace(self.story.ctx, db_path=twin)
        self.assertEqual(self.get(self.detail, round="p.1"), self.fresh(self.detail))


if __name__ == "__main__":
    unittest.main()
