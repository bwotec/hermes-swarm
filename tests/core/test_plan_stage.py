"""The stage of a Plan: who writes it, what is refused, and that nothing else moves it."""

from __future__ import annotations

import json
import sqlite3
from typing import Any

from swarm_board.core.models import MemberSpec, MessageDraft, RunBinding, ValidationError
from tests.core.test_thread_events import PLAN, _ThreadEventsCase

REVIEW: dict[str, Any] = {"name": "Review", "position": 3, "total": 3}
STEP = (
    'Send "stage": {"name": "Review", "position": 3, "total": 3} inside the plan, '
    "or leave stage out to show none."
)
WRONG: dict[str, Any] = {
    "a text": "Review",
    "nothing": None,
    "a list": ["Review", 3, 3],
    "no name": {"position": 1, "total": 3},
    "a blank name": {"name": "  ", "position": 1, "total": 3},
    "a name that is a number": {"name": 3, "position": 1, "total": 3},
    "no position": {"name": "Review", "total": 3},
    "no total": {"name": "Review", "position": 3},
    "position 0": {"name": "Review", "position": 0, "total": 3},
    "a position after the last": {"name": "Review", "position": 4, "total": 3},
    "a position that is a text": {"name": "Review", "position": "3", "total": 3},
    "a position that is true": {"name": "Review", "position": True, "total": 3},
    "a total with a fraction": {"name": "Review", "position": 1, "total": 2.5},
}


class TestPlanStage(_ThreadEventsCase):
    def test_start_and_plan_store_the_stage_as_it_was_written(self) -> None:
        swarm_id = self.make_swarm({**PLAN, "stage": {"name": "Build", "position": 1, "total": 3}})
        self.assertEqual(self.plan_of(swarm_id)["stage"], {"name": "Build", "position": 1, "total": 3})
        self.assertEqual(self.board.update_plan(swarm_id, {**PLAN, "stage": REVIEW}).plan["stage"], REVIEW)
        self.assertNotIn("stage", self.board.update_plan(swarm_id, PLAN).plan)

    def test_a_wrong_stage_is_refused_with_what_to_send_and_nothing_is_stored(self) -> None:
        swarm_id = self.make_swarm({**PLAN, "stage": REVIEW})
        for number, (case, stage) in enumerate(WRONG.items()):
            with self.subTest(case=case, write="plan"):
                with self.assertRaises(ValidationError) as refused:
                    self.board.update_plan(swarm_id, {**PLAN, "stage": stage})
                self.assertEqual(refused.exception.step, STEP)
                self.assertEqual(self.plan_of(swarm_id)["stage"], REVIEW)
            with self.subTest(case=case, write="start"), self.assertRaises(ValidationError):
                self.make_swarm({**PLAN, "stage": stage}, lead=f"lead-of-{number}")
        self.assertEqual(len(self.board.list_swarms()), 1)

    def test_a_stored_plan_with_another_stage_field_opens_and_takes_new_members(self) -> None:
        swarm_id = self.make_swarm()
        with sqlite3.connect(self.db_path) as conn:
            conn.execute(
                "UPDATE swarms SET plan_json = ? WHERE id = ?",
                (json.dumps({**PLAN, "stage": "beta"}), swarm_id),
            )
        conn.close()
        self.detail_times(swarm_id)
        self.board.enlist_members(swarm_id, (MemberSpec("impl-3", thread="Build", task="Lexer"),))
        plan = self.plan_of(swarm_id)
        self.assertEqual(plan["stage"], "beta")
        self.assertEqual(plan["threads"][0]["tasks"][1], {"title": "Lexer", "owner": "impl-3"})

    def test_a_revision_of_the_stage_alone_keeps_keys_times_and_owners(self) -> None:
        swarm_id = self.make_swarm()
        self.board.bind_member_run(swarm_id, "impl-1", RunBinding("sa-1", "cs-1"))
        self.clock.now += 5
        self.board.post_message(swarm_id, MessageDraft(author="impl-1", text="[done] shipped"))
        before = (self.plan_keys(swarm_id), self.events(swarm_id), self.detail_times(swarm_id))
        self.clock.now += 60
        plan = self.board.update_plan(swarm_id, {**PLAN, "stage": REVIEW}).plan
        self.assertEqual(
            (self.plan_keys(swarm_id), self.events(swarm_id), self.detail_times(swarm_id)), before
        )
        self.assertEqual(plan["threads"], PLAN["threads"])

    def test_no_wave_delivery_or_finished_thread_moves_the_stage(self) -> None:
        first = {"name": "Build", "position": 1, "total": 3}
        swarm_id = self.make_swarm({**PLAN, "stage": first})
        self.board.bind_member_run(swarm_id, "impl-1", RunBinding("sa-1", "cs-1"))
        self.board.post_message(swarm_id, MessageDraft(author="impl-1", text="[done] shipped"))
        self.board.finish_member_run("cs-1")
        self.board.enlist_members(
            swarm_id, (MemberSpec("rev-1", "verifier"), MemberSpec("impl-3", thread="Build"))
        )
        self.assertEqual(self.plan_of(swarm_id)["stage"], first)
