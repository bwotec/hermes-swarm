"""Who acts on a Member that needs something: its manager while it is free to, otherwise the Lead."""

from __future__ import annotations

import sqlite3
import unittest
from contextlib import closing

from swarm_board.core.models import MessageDraft, MessageRecord
from swarm_board.core.projection import MemberOverview
from tests.core.test_lane_states import MINUTE, LaneStateCase


class ActingCase(LaneStateCase):
    def row(self, name: str) -> MemberOverview:
        return self.overview()[name]

    def warn(self, author: str, text: str) -> tuple[str, ...]:
        return self.board.post_message(self.swarm.id, MessageDraft(author=author, text=text)).warnings


class TestRows(ActingCase):
    def setUp(self) -> None:
        super().setUp()
        self.start("head")
        self.start("coder", by="head")

    def test_an_unread_call_and_a_question_and_a_checkpoint_wait_for_a_free_manager(self) -> None:
        self.post("coder", "Which way?")
        self.finish("coder")
        self.assertEqual(self.row("coder").waiting_on, ())
        self.clock.advance(11 * MINUTE)
        asked = self.row("coder")
        self.assertEqual(
            (asked.reason, asked.next_actor, asked.waiting_on), ("unanswered_question", "head", ("head",))
        )
        self.post("free", "@coder look here.")
        called = self.row("coder")
        self.assertEqual((called.reason, called.next_actor), ("stopped_with_handoff", "head"))
        self.start("coder", by="head")
        self.post("coder", "[checkpoint] half of it.")
        self.finish("coder")
        self.mark_read("coder")
        self.assertEqual(self.row("coder").waiting_on, ("head",))

    def test_a_delivery_never_waits_for_the_verdict_of_the_manager(self) -> None:
        self.post("coder", "[done] ready.")
        self.finish("coder")
        delivered = ("awaiting_verdict", ("coordinator",), "head")
        for accept in (None, "ACCEPT @coder"):
            if accept is not None:
                self.post("head", accept)
            row = self.row("coder")
            self.assertEqual((row.state, row.waiting_on, row.acting), delivered, accept)

    def test_a_post_that_calls_the_lead_waits_for_the_lead(self) -> None:
        self.post("coder", "@coordinator which way?")
        self.finish("coder")
        self.clock.advance(11 * MINUTE)
        self.assertEqual(self.row("coder").next_actor, "coordinator")

    def ask(self) -> None:
        self.post("coder", "[checkpoint] half of it.")
        self.finish("coder")

    def test_a_manager_that_waits_for_another_member_is_not_free(self) -> None:
        self.start("solo", by="head")
        self.ask()
        self.assertEqual(self.row("coder").waiting_on, ("coordinator",))
        self.finish("solo")
        self.assertEqual(self.row("coder").waiting_on, ("head",))

    def test_nor_is_one_that_waits_for_the_run_of_a_retired_member(self) -> None:
        self.start("solo", by="head")
        self.ask()
        self.board.kill_member(self.swarm.id, "solo")
        self.assertEqual(self.row("coder").waiting_on, ("coordinator",))

    def test_nor_is_one_that_ended_or_went_silent(self) -> None:
        self.ask()
        self.clock.advance(15 * MINUTE + 1)
        self.assertEqual(
            (self.rule("head"), self.row("coder").waiting_on), ("run_unconfirmed", ("coordinator",))
        )
        self.finish("head")
        self.assertEqual(self.row("coder").waiting_on, ("coordinator",))

    def test_only_its_own_manager_acts_and_not_one_above(self) -> None:
        self.start("check", by="coder")
        self.post("check", "[checkpoint] half of it.")
        self.finish("check")
        self.assertEqual(self.row("check").waiting_on, ("coder",))
        self.finish("coder")
        self.assertEqual(self.row("check").waiting_on, ("coordinator",))

    def test_a_direct_member_waits_for_the_lead(self) -> None:
        self.start("free")
        self.post("free", "[done] ready.")
        self.finish("free")
        self.assertEqual(self.row("free").waiting_on, ("coordinator",))


class TestWarningOfAPost(ActingCase):
    def setUp(self) -> None:
        super().setUp()
        self.start("head")
        self.start("coder", by="head")
        self.finish("coder")
        self.start("free")

    def test_it_names_who_resumes_the_member(self) -> None:
        self.assertEqual(
            self.warn("free", "@coder look."),
            ("@coder is stopped and reads this only after @head resumes it. Ask @head to do that.",),
        )
        self.assertEqual(
            self.warn("head", "@coder look."),
            (
                "@coder is stopped and reads this only after you resume it with "
                "delegate_task(action='continue'). When that is not available, ask @coordinator.",
            ),
        )

    def test_a_silent_manager_that_calls_its_member_is_at_work_again(self) -> None:
        self.clock.advance(20 * MINUTE)
        self.assertIn("the Lead resumes it", self.warn("free", "@coder look.")[0])
        self.assertIn("after you resume it", self.warn("head", "@coder look.")[0])

    def test_it_names_the_lead_while_the_manager_waits(self) -> None:
        self.start("solo", by="head")
        self.assertEqual(
            self.warn("free", "@coder look."),
            (
                "@coder is stopped and reads this only after the Lead resumes it. "
                "Ask @coordinator to do that.",
            ),
        )

    def test_and_for_members_of_two_leaders(self) -> None:
        self.finish("free")
        self.assertIn("the Lead resumes them", self.warn("head", "@coder @free look.")[0])


class TestRejectCap(ActingCase):
    def reject_three_times(self, producer: str, by: str | None) -> MessageRecord:
        with closing(sqlite3.connect(self.db_path)) as conn, conn:
            conn.execute("UPDATE members SET role = 'verifier' WHERE name = 'free'")
        for _ in range(3):
            self.start(producer, by=by)
            self.post(producer, "[done] ready.")
            self.finish(producer)
            self.clock.advance(MINUTE)
            self.start("free")
            self.post("free", f"[done]\nREJECT @{producer} ac-1")
            self.finish("free")
            self.clock.advance(MINUTE)
        posts = self.board.read_messages(self.swarm.id).messages
        (notice,) = [post for post in posts if post.author == "system" and "Reject cap" in post.text]
        return notice

    def test_in_a_lane_it_calls_the_lead_and_the_manager_of_the_producer(self) -> None:
        self.start("head")
        notice = self.reject_three_times("coder", "head")
        self.assertEqual(notice.mentions, ("coordinator", "head"))
        self.assertTrue(
            notice.text.startswith("@coordinator @head Reject cap: coder has 3 rejected"), notice.text
        )
        self.assertTrue(notice.text.endswith("Only the Lead can accept, so a manager asks it."), notice.text)

    def test_for_a_direct_producer_it_calls_the_lead(self) -> None:
        self.lead_by(coder=None)
        notice = self.reject_three_times("coder", None)
        self.assertEqual(notice.mentions, ("coordinator",))
        self.assertTrue(notice.text.startswith("@coordinator Reject cap: coder has 3 rejected"), notice.text)


if __name__ == "__main__":
    unittest.main()
