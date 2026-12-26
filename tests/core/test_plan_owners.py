"""Several owners of one Plan task: its times, its key and the Lead's revision after a retirement."""

from __future__ import annotations

import unittest
from typing import Any

from swarm_board.core.models import MemberSpec, MessageDraft, RunBinding
from swarm_board.core.plan_identity import task_owners
from tests.core.test_thread_events import _ThreadEventsCase


def _plan(owner: Any) -> dict[str, Any]:
    return {"threads": [{"title": "Build", "tasks": [{"title": "Report", "owner": owner}]}]}


class TestTaskOwners(unittest.TestCase):
    def test_one_name_or_a_list_each_name_once_in_the_order_written(self) -> None:
        for owner, names in (
            ("coder-1", ("coder-1",)),
            (["coder-2", "coder-1", "coder-2"], ("coder-2", "coder-1")),
            ([], ()),
            (None, ()),
            ("", ()),
            (7, ()),
            ({"name": "coder-1"}, ()),
            ([7, None, "", ["coder-1"], "coder-1"], ("coder-1",)),
        ):
            with self.subTest(owner=owner):
                self.assertEqual(task_owners({"title": "Report", "owner": owner}), names)
        self.assertEqual(task_owners({"title": "Report"}), ())
        self.assertEqual(task_owners("Report"), ())

    def test_with_a_roster_only_its_names_count(self) -> None:
        task = {"owner": ["ghost", "coder-1", "@coder-2"]}
        self.assertEqual(task_owners(task, {"coder-1", "coder-2"}), ("coder-1",))


class TestTimesOfSeveralOwners(_ThreadEventsCase):
    def setUp(self) -> None:
        super().setUp()
        self.sid = self.make_swarm(_plan(["impl-1", "impl-2"]))

    def deliver(self, name: str, at: int) -> None:
        self.clock.now = 1_700_000_000 + at
        self.board.post_message(self.sid, MessageDraft(author=name, text="[done] shipped"))
        self.board.finish_member_run(f"cs-{name}")

    def run_starts(self, name: str, at: int, number: int = 1) -> None:
        self.clock.now = 1_700_000_000 + at
        child = f"cs-{name}" if number == 1 else f"cs-{name}-{number}"
        self.board.bind_member_run(self.sid, name, RunBinding(f"sa-{name}-{number}", child))

    def task_times(self) -> dict[str, Any]:
        times: dict[str, Any] = self.detail_times(self.sid)["Build"]["tasks"]["Report"]
        return times

    def test_the_last_owner_ends_the_task_and_a_repair_opens_it_again(self) -> None:
        start = 1_700_000_010
        self.run_starts("impl-1", 10)
        self.run_starts("impl-2", 20)
        self.deliver("impl-1", 30)
        self.assertEqual(self.task_times(), {"start": start, "end": None, "reopened": False})
        self.deliver("impl-2", 40)
        self.assertEqual(self.task_times(), {"start": start, "end": 1_700_000_040, "reopened": False})
        self.assertEqual(self.detail_times(self.sid)["Build"]["end"], 1_700_000_040)
        self.run_starts("impl-1", 50, number=2)
        self.assertEqual([row[3] for row in self.events(self.sid)][-2:], ["reopen", "reopen"])
        self.clock.now = 1_700_000_060
        self.board.post_message(self.sid, MessageDraft(author="impl-1", text="[done] repaired"))
        self.assertEqual(self.task_times(), {"start": start, "end": 1_700_000_060, "reopened": True})

    def test_an_owner_retired_before_delivering_is_replaced_with_one_revision(self) -> None:
        self.run_starts("impl-1", 10)
        self.run_starts("impl-2", 20)
        self.deliver("impl-1", 30)
        self.clock.now = 1_700_000_040
        self.board.kill_member(self.sid, "impl-2")
        self.assertEqual(self.task_times(), {"start": 1_700_000_010, "end": None, "reopened": False})

        keys = self.key_ids(self.sid)
        self.board.enlist_members(self.sid, (MemberSpec("impl-3"),))
        self.board.update_plan(self.sid, _plan(["impl-1", "impl-3"]))
        self.assertEqual(self.key_ids(self.sid), keys)
        self.assertEqual(self.task_times(), {"start": 1_700_000_010, "end": None, "reopened": False})
        self.run_starts("impl-3", 50)
        self.deliver("impl-3", 60)
        self.assertEqual(self.task_times(), {"start": 1_700_000_010, "end": 1_700_000_060, "reopened": False})

    def test_taking_the_retired_name_out_ends_the_task(self) -> None:
        self.run_starts("impl-1", 10)
        self.deliver("impl-1", 30)
        self.board.kill_member(self.sid, "impl-2")
        self.clock.now = 1_700_000_050
        self.board.update_plan(self.sid, _plan("impl-1"))
        self.assertEqual(self.task_times(), {"start": 1_700_000_010, "end": 1_700_000_050, "reopened": False})

    def test_an_owner_that_delivered_before_it_was_retired_counts(self) -> None:
        self.run_starts("impl-1", 10)
        self.run_starts("impl-2", 20)
        self.deliver("impl-1", 30)
        self.board.kill_member(self.sid, "impl-1")
        self.deliver("impl-2", 40)
        self.assertEqual(self.task_times(), {"start": 1_700_000_010, "end": 1_700_000_040, "reopened": False})

    def test_a_verifier_that_checks_the_work_is_no_owner(self) -> None:
        self.board.enlist_members(self.sid, (MemberSpec("rev-1", "verifier"),))
        plan = self.plan_of(self.sid)
        self.run_starts("impl-1", 10)
        self.run_starts("impl-2", 10)
        self.run_starts("rev-1", 10)
        self.deliver("impl-1", 20)
        self.deliver("impl-2", 30)
        self.assertEqual(self.task_times()["end"], 1_700_000_030)
        self.deliver("rev-1", 40)
        self.assertEqual(self.task_times(), {"start": 1_700_000_010, "end": 1_700_000_030, "reopened": False})
        self.assertEqual(self.plan_of(self.sid), plan)
