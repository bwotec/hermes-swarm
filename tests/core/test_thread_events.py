"""Append-only thread/task transition events: write paths, same transaction, reads and matching."""

from __future__ import annotations

import sqlite3
import tempfile
import unittest
from pathlib import Path
from typing import Any

from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core.board import MemberDispatch, SwarmBoard
from swarm_board.core.db import SwarmDB
from swarm_board.core.models import (
    CheckinRequest,
    MemberSpec,
    MessageDraft,
    ReadQuery,
    RunBinding,
    SwarmSpec,
)

PLAN: dict[str, Any] = {
    "goal": "Build it",
    "threads": [
        {
            "title": "Build",
            "tasks": [{"title": "Parser", "owner": "impl-1"}],
        }
    ],
}


class _Clock:
    def __init__(self) -> None:
        self.now = 1_700_000_000.0

    def __call__(self) -> float:
        return self.now


class _ThreadEventsCase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-t431-core-", dir="/var/tmp")
        self.db_path = Path(self._tmpdir.name) / "swarm.db"
        self.clock = _Clock()
        self.board = SwarmBoard(self.db_path, clock=self.clock)

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def make_swarm(self, plan: dict[str, Any] = PLAN, lead: str = "lead-1") -> str:
        swarm = self.board.create_swarm(
            SwarmSpec(
                title="Events",
                lead_session_id=lead,
                lead_conversation_id="conv-1" if lead == "lead-1" else f"conv-{lead}",
                goal="Build it",
                plan=plan,
                members=(MemberSpec("impl-1"), MemberSpec("impl-2")),
            )
        )
        return swarm.id

    def plan_of(self, swarm_id: str) -> dict[str, Any]:
        swarm = self.board.get_swarm(swarm_id)
        assert swarm is not None
        return dict(swarm.plan)

    def events(self, swarm_id: str | None = None) -> list[tuple[Any, ...]]:
        conn = sqlite3.connect(str(self.db_path))
        try:
            if swarm_id is None:
                rows = conn.execute(
                    "SELECT swarm_id, thread_key, task_key, kind, at FROM thread_events ORDER BY id"
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT swarm_id, thread_key, task_key, kind, at FROM thread_events "
                    "WHERE swarm_id = ? ORDER BY id",
                    (swarm_id,),
                ).fetchall()
            return [tuple(row) for row in rows]
        finally:
            conn.close()

    def plan_keys(self, swarm_id: str) -> list[tuple[Any, ...]]:
        conn = sqlite3.connect(str(self.db_path))
        try:
            rows = conn.execute(
                "SELECT thread_key, task_key, position, thread_identity, task_identity "
                "FROM plan_keys WHERE swarm_id = ? ORDER BY thread_key, task_key",
                (swarm_id,),
            ).fetchall()
            return [tuple(row) for row in rows]
        finally:
            conn.close()

    def detail_times(self, swarm_id: str) -> dict[str, Any]:
        response = dispatch(
            ApiContext(db_path=self.db_path, clock=self.clock),
            "GET",
            f"/swarms/{swarm_id}",
            {},
        )
        self.assertEqual(response.status, 200, response.body)
        times: dict[str, Any] = response.body["thread_times"]
        return times

    def key_ids(self, swarm_id: str) -> dict[tuple[str, str], tuple[str, str]]:
        return {(str(row[3]), str(row[4])): (str(row[0]), str(row[1])) for row in self.plan_keys(swarm_id)}


class TestThreadEventWrites(_ThreadEventsCase):
    def test_run_start_records_thread_and_task_start_in_the_write(self) -> None:
        swarm_id = self.make_swarm()
        self.assertEqual(self.events(swarm_id), [])
        self.clock.now += 10
        self.board.bind_member_run(swarm_id, "impl-1", RunBinding("sa-1", "cs-1"))
        rows = self.events(swarm_id)
        self.assertEqual(len(rows), 2)
        thread_row, task_row = rows
        self.assertEqual((thread_row[0], thread_row[3], thread_row[4]), (swarm_id, "start", 1_700_000_010))
        self.assertEqual(thread_row[2], "")
        self.assertTrue(thread_row[1])
        self.assertEqual(
            (task_row[0], task_row[1], task_row[3], task_row[4]),
            (swarm_id, thread_row[1], "start", 1_700_000_010),
        )
        self.assertEqual(task_row[2], self.plan_keys(swarm_id)[1][1])

    def test_posts_and_run_stop_record_done_and_reopen(self) -> None:
        swarm_id = self.make_swarm()
        self.board.bind_member_run(swarm_id, "impl-1", RunBinding("sa-1", "cs-1"))
        self.clock.now += 5
        self.board.post_message(swarm_id, MessageDraft(author="impl-1", text="[done] shipped"))
        thread_key = self.events(swarm_id)[0][1]
        task_key = self.events(swarm_id)[1][2]

        def kinds() -> list[str]:
            return [str(event[3]) for event in self.events(swarm_id)]

        self.assertEqual(kinds(), ["start", "start", "end", "end"])
        self.assertTrue(all(e[1] == thread_key for e in self.events(swarm_id)))
        self.assertEqual({e[2] for e in self.events(swarm_id) if e[3] == "end"}, {"", task_key})

        self.clock.now += 5
        self.board.post_message(swarm_id, MessageDraft(author="impl-1", text="one more fix"))
        self.assertEqual(kinds()[-2:], ["reopen", "reopen"])

        self.board.finish_member_run("cs-1")
        self.assertEqual(len(self.events(swarm_id)), 6, "Run stop working -> idle records nothing")

        self.clock.now += 5
        self.board.post_message(swarm_id, MessageDraft(author="impl-1", text="[done] really done"))
        self.assertEqual(kinds()[-2:], ["end", "end"])

    def test_dispatch_missing_starts_attention_state(self) -> None:
        swarm_id = self.make_swarm()
        self.clock.now += 7
        self.assertEqual(
            self.board.record_member_dispatches(swarm_id, (MemberDispatch("impl-1", None, "del-1", "fast"),)),
            1,
        )
        rows = self.events(swarm_id)
        self.assertEqual(sorted(e[3] for e in rows), ["start", "start"])
        self.assertEqual({e[4] for e in rows}, {1_700_000_007})

    def test_kill_ends_the_run_task_and_thread(self) -> None:
        swarm_id = self.make_swarm()
        self.board.bind_member_run(swarm_id, "impl-1", RunBinding("sa-1", "cs-1"))
        self.clock.now += 5
        self.board.kill_member(swarm_id, "impl-1")
        self.assertEqual([e[3] for e in self.events(swarm_id)], ["start", "start", "end", "end"])

    def test_checkin_records_start_like_any_run_start(self) -> None:
        swarm_id = self.make_swarm()
        self.board.record_lead_child(
            parent_session_id="lead-1", subagent_id="sa-ck", marker=(swarm_id, "impl-1")
        )
        self.clock.now += 3
        self.board.checkin_member(swarm_id, "impl-1", CheckinRequest("conv-1", "sa-ck", "cs-ck"))
        rows = self.events(swarm_id)
        self.assertEqual(sorted(e[3] for e in rows), ["start", "start"])
        self.assertEqual({e[4] for e in rows}, {1_700_000_003})

    def test_enlist_and_close_keep_events_and_enlist_adds_plan_keys(self) -> None:
        swarm_id = self.make_swarm()
        before = self.events(swarm_id)
        keys_before = self.plan_keys(swarm_id)
        self.board.enlist_members(swarm_id, (MemberSpec("impl-3", thread="Build"),))
        keys_after = self.plan_keys(swarm_id)
        self.assertEqual(self.events(swarm_id), before)
        self.assertEqual(len(keys_after), len(keys_before) + 1)
        self.assertIn(("Build", ""), {(row[3], row[4]) for row in keys_after})
        self.assertIn(("impl-3",), {(row[4],) for row in keys_before + keys_after})
        self.board.close_swarm(swarm_id)
        self.assertEqual(self.events(swarm_id), before)

    def test_new_identity_starts_fresh_and_old_events_stay_unchanged(self) -> None:
        swarm_id = self.make_swarm()
        self.board.bind_member_run(swarm_id, "impl-1", RunBinding("sa-1", "cs-1"))
        before = self.events(swarm_id)
        keys_before = self.plan_keys(swarm_id)
        self.clock.now += 10
        self.board.update_plan(
            swarm_id,
            {
                "goal": "Build it",
                "threads": [
                    {"title": "Build v2", "tasks": [{"title": "Parser", "owner": "impl-1"}]},
                ],
            },
        )
        after = self.events(swarm_id)
        self.assertEqual(after[: len(before)], before, "earlier events are append-only")
        self.assertEqual([e[3] for e in after[len(before) :]], ["start", "start"])
        keys_after = self.plan_keys(swarm_id)
        self.assertEqual({row[0] for row in keys_after}.isdisjoint({row[0] for row in keys_before}), True)
        self.assertEqual({row[3] for row in keys_after if row[1] == ""}, {"Build v2"})
        self.assertEqual({row[4] for row in keys_after if row[1] != ""}, {"Parser"})

    def test_retained_title_only_thread_keeps_key_and_times_when_newcomer_precedes_or_follows(self) -> None:
        original_plan = {
            "goal": "Build it",
            "threads": [{"title": "Build", "tasks": [{"title": "Parser", "owner": "impl-1"}]}],
        }
        for lead, front in (("lead-thread-front", True), ("lead-thread-back", False)):
            with self.subTest(order="front" if front else "back"):
                swarm_id = self.make_swarm(original_plan, lead=lead)
                self.clock.now += 10
                t_start = int(self.clock.now)
                self.board.bind_member_run(swarm_id, "impl-1", RunBinding("sa-1", "cs-1"))
                before = self.detail_times(swarm_id)
                keys_before = self.key_ids(swarm_id)
                self.assertEqual(before["Build"]["start"], t_start)

                newcomer = {"id": "extra", "title": "Build", "tasks": [{"title": "Other", "owner": "impl-2"}]}
                retained = {"title": "Build", "tasks": [{"title": "Parser", "owner": "impl-1"}]}
                threads = [newcomer, retained] if front else [retained, newcomer]
                self.clock.now += 20
                self.board.update_plan(swarm_id, {"goal": "Build it", "threads": threads})
                after = self.detail_times(swarm_id)
                keys_after = self.key_ids(swarm_id)
                self.assertEqual(after["Build"]["start"], t_start)
                self.assertEqual(after["Build"]["tasks"]["Parser"]["start"], t_start)
                self.assertIsNone(after["extra"])
                self.assertEqual(keys_after[("Build", "")][0], keys_before[("Build", "")][0])
                self.assertNotEqual(keys_after[("extra", "")][0], keys_before[("Build", "")][0])

                self.clock.now += 30
                self.board.update_plan(swarm_id, original_plan)
                self.assertEqual(self.detail_times(swarm_id), before)

    def test_retained_title_only_task_keeps_key_and_times_when_newcomer_precedes_or_follows(self) -> None:
        original_plan = {
            "goal": "Build it",
            "threads": [{"id": "build", "title": "Build", "tasks": [{"title": "Task", "owner": "impl-1"}]}],
        }
        for lead, front in (("lead-task-front", True), ("lead-task-back", False)):
            with self.subTest(order="front" if front else "back"):
                swarm_id = self.make_swarm(original_plan, lead=lead)
                self.clock.now += 10
                t_start = int(self.clock.now)
                self.board.bind_member_run(swarm_id, "impl-1", RunBinding("sa-1", "cs-1"))
                before = self.detail_times(swarm_id)
                keys_before = self.key_ids(swarm_id)
                self.assertEqual(before["build"]["tasks"]["Task"]["start"], t_start)

                newcomer = {"id": "new", "title": "Task", "owner": "impl-2"}
                retained = {"title": "Task", "owner": "impl-1"}
                tasks = [newcomer, retained] if front else [retained, newcomer]
                self.clock.now += 20
                self.board.update_plan(
                    swarm_id,
                    {"goal": "Build it", "threads": [{"id": "build", "title": "Build", "tasks": tasks}]},
                )
                after = self.detail_times(swarm_id)
                keys_after = self.key_ids(swarm_id)
                self.assertEqual(after["build"]["tasks"]["Task"]["start"], t_start)
                self.assertIsNone(after["build"]["tasks"]["new"])
                self.assertEqual(keys_after[("build", "Task")][1], keys_before[("build", "Task")][1])
                self.assertNotEqual(keys_after[("build", "new")][1], keys_before[("build", "Task")][1])

                self.clock.now += 30
                self.board.update_plan(swarm_id, original_plan)
                self.assertEqual(self.detail_times(swarm_id), before)

    def test_events_roll_back_with_the_write_when_commit_fails(self) -> None:
        swarm_id = self.make_swarm()
        self.board.bind_member_run(swarm_id, "impl-1", RunBinding("sa-1", "cs-1"))
        before = self.events(swarm_id)
        messages_before = self.board.read_messages(swarm_id).messages
        swarm_before = self.board.get_swarm(swarm_id)
        assert swarm_before is not None
        rev_before = swarm_before.rev

        def refuse_commit() -> None:
            raise RuntimeError("commit refused")

        failing = SwarmBoard(SwarmDB(self.db_path, before_commit_hook=refuse_commit), clock=self.clock)
        self.clock.now += 5
        with self.assertRaises(RuntimeError):
            failing.post_message(swarm_id, MessageDraft(author="impl-1", text="[done] shipped"))
        self.assertEqual(self.events(swarm_id), before)
        self.assertEqual(self.board.read_messages(swarm_id).messages, messages_before)
        swarm = self.board.get_swarm(swarm_id)
        self.assertIsNotNone(swarm)
        assert swarm is not None
        self.assertEqual(swarm.rev, rev_before)

    def test_reads_never_write_events_or_change_existing_rows(self) -> None:
        swarm_id = self.make_swarm()
        self.board.bind_member_run(swarm_id, "impl-1", RunBinding("sa-1", "cs-1"))
        self.board.post_message(swarm_id, MessageDraft(author="impl-1", text="[done] shipped"))
        before = self.events(swarm_id)
        keys_before = self.plan_keys(swarm_id)

        self.board.get_swarm(swarm_id)
        self.board.list_swarms()
        self.board.list_members(swarm_id)
        self.board.list_member_runs(swarm_id)
        self.board.list_audit_events(swarm_id=swarm_id)
        self.board.read_messages(swarm_id, reader="impl-2", query=ReadQuery())
        ctx = ApiContext(db_path=self.db_path, clock=self.clock)
        for path in ("/swarms", f"/swarms/{swarm_id}", f"/swarms/{swarm_id}/raw", "/activity"):
            response = dispatch(ctx, "GET", path, {})
            self.assertEqual(response.status, 200, response.body)

        self.assertEqual(self.events(swarm_id), before)
        self.assertEqual(self.plan_keys(swarm_id), keys_before)


if __name__ == "__main__":
    unittest.main()
