"""A burst of posts far above normal use is refused for some seconds, for one author and for a whole Board."""

from __future__ import annotations

import unittest

from swarm_board.core.board import SwarmBoard
from swarm_board.core.models import MessageDraft
from tests.core.test_decisions_551 import fields
from tests.hermes.test_hooks import LEAD, LEAD_CONV
from tests.hermes.test_post_keys import PostCase

OF_ONE_AUTHOR = 40
OF_A_BOARD = 120
MEMBERS = ("impl-1", "impl-2", "rev-1")


class TestPostLimit(PostCase):
    def burst(self, name: str, count: int = OF_ONE_AUTHOR) -> None:
        def store(board: SwarmBoard) -> None:
            for n in range(count):
                board.post_message(self.sid, MessageDraft(author=name, text=f"[checkpoint] step {n}"))

        self.core().in_one_transaction(store)

    def fill_the_board(self) -> None:
        for name in MEMBERS:
            self.burst(name)
        self.assertEqual(self.head(), OF_A_BOARD)

    def head(self) -> int:
        swarm = self.core().get_swarm(self.sid)
        assert swarm is not None
        return swarm.head_seq

    def wait_of(self, name: str) -> int:
        answer = self.refused(name, "one more", "rate_limited")
        wait: int = answer["retry_after_seconds"]
        self.assertIn(f"{wait} second", answer["message"])
        return wait

    def test_a_loop_of_one_author_is_refused_and_the_others_go_on(self) -> None:
        self.burst("impl-1")
        self.assertEqual(self.wait_of("impl-1"), 60)
        self.stored("impl-2", "[checkpoint] parser")
        self.stored("coordinator", "go on")

    def test_the_named_wait_is_enough_and_not_too_long(self) -> None:
        self.burst("impl-1", 20)
        self.ctx.clock.advance(30)
        self.burst("impl-1", 20)
        self.ctx.clock.advance(10)
        self.assertEqual(self.wait_of("impl-1"), 20)
        self.ctx.clock.advance(19)
        self.assertEqual(self.wait_of("impl-1"), 1)
        self.ctx.clock.advance(1)
        self.burst("impl-1", 20)
        self.assertEqual(self.wait_of("impl-1"), 30)

    def test_the_limit_of_a_board_holds_for_an_author_without_a_post(self) -> None:
        self.fill_the_board()
        self.assertEqual(self.wait_of("coordinator"), 60)
        self.start("lead-of-another-swarm")
        answer = self.ctx.call_as_lead("swarm_post", {"text": "hi"}, session_id="lead-of-another-swarm")
        self.assertTrue(answer["ok"], answer)

    def test_every_process_counts_the_posts_of_the_others(self) -> None:
        other = self.restarted()
        for n in range(OF_ONE_AUTHOR):
            self.stored("impl-1", f"step {n}", ctx=other if n % 2 else self.ctx)
        self.assertEqual(self.say("impl-1", "one more", ctx=other)["error"], "rate_limited")
        self.assertEqual(self.wait_of("impl-1"), 60)

    def test_only_new_posts_of_the_tool_are_refused(self) -> None:
        first = self.stored("rev-1", "[done] all read", key="k")
        for name, count in (("impl-1", 40), ("impl-2", 40), ("rev-1", 39)):
            self.burst(name, count)
        self.assertEqual(self.wait_of("coordinator"), 60)
        self.assertEqual(self.say("rev-1", "[done] all read", key="k"), first)
        for args in (
            {"action": "enlist", "members": [{"name": "late", "brief": "Read the plan."}]},
            {"action": "ask", "decision": fields()},
            {"action": "kill", "member": "late"},
            {"action": "close", "summary": "over"},
        ):
            answer = self.ctx.call_as_lead("swarm_admin", args, session_id=LEAD, conversation_id=LEAD_CONV)
            self.assertTrue(answer["ok"], answer)
        self.assertEqual(self.head(), OF_A_BOARD + 3)

    def test_the_decisions_of_the_lead_take_no_room_from_its_posts(self) -> None:
        for _ in range(OF_ONE_AUTHOR + 5):
            self.core().ask_decision(self.sid, fields())
        self.stored("coordinator", "go on with the parser")

    def test_a_refused_post_leaves_its_key_free(self) -> None:
        self.burst("impl-1")
        self.refused("impl-1", "one more", "rate_limited", key="k")
        self.ctx.clock.advance(60)
        self.assertEqual(self.stored("impl-1", "another text", key="k")["seq"], OF_ONE_AUTHOR + 1)

    def test_a_clock_that_goes_back_or_forward_never_locks_a_board(self) -> None:
        for jump in (-86_400 * 400, -86_400, -59, -1, 1, 59, 86_400 * 365):
            with self.subTest(jump=jump):
                self.ctx.clock.advance(120)
                self.burst("impl-1")
                self.ctx.clock.advance(jump)
                answer = self.say("impl-1", "after the jump")
                if not answer["ok"]:
                    self.assertIn(answer["retry_after_seconds"], range(1, 61))
                    self.ctx.clock.advance(answer["retry_after_seconds"])
                    self.stored("impl-1", "after the named wait")

    def test_a_loop_is_still_refused_after_the_clock_went_back(self) -> None:
        self.burst("impl-1")
        self.ctx.clock.advance(-3_600)
        self.burst("impl-1")
        self.assertEqual(self.wait_of("impl-1"), 60)


if __name__ == "__main__":
    unittest.main()
