"""The Reject cap counts the deliveries that were rejected, not the REJECT posts."""

from __future__ import annotations

import unittest

from swarm_board.core.models import MemberSpec, MessageDraft, PostResult
from tests.core.test_projection import _BoardCase


class TestRejectedDeliveries(_BoardCase):
    member_names = ("impl-1",)

    def setUp(self) -> None:
        super().setUp()
        reviewers = tuple(MemberSpec(name=name, role="verifier") for name in ("rev-1", "rev-2"))
        self.board.enlist_members(self.swarm.id, reviewers)

    def say(self, author: str, text: str) -> PostResult:
        self.clock.advance(60)
        return self.board.post_message(self.swarm.id, MessageDraft(author=author, text=text))

    def deliver(self) -> None:
        """One Run of the producer that ends with a delivery."""
        self.begin("impl-1")
        self.say("impl-1", "[done] ready")
        self.finish("impl-1")

    def begin(self, *names: str) -> None:
        self.clock.advance(60)
        for name in names:
            self.start(name)

    def reject(self, reviewer: str, key: str = "ac-1") -> PostResult:
        result = self.say(reviewer, f"[done] @coordinator\nREJECT @impl-1 {key}")
        self.finish(reviewer)
        return result

    def count(self, key: str = "ac-1") -> int:
        return {r.key: r.count for r in self.board.reject_rounds(self.swarm.id)}[key]

    def notices(self) -> list[str]:
        texts = self.board.read_messages(self.swarm.id).messages
        return [m.text for m in texts if m.author == "system" and "Reject cap" in m.text]

    def test_two_reviewers_of_one_delivery_count_once(self) -> None:
        self.deliver()
        self.begin("rev-1", "rev-2")
        first, second = self.reject("rev-1"), self.reject("rev-2")
        self.assertEqual([r.count for r in (*first.reject_rounds, *second.reject_rounds)], [1, 1])
        (only,) = self.board.reject_rounds(self.swarm.id)
        self.assertEqual((only.count, only.capped), (1, False))
        self.assertEqual(only.seqs, (first.message.seq, second.message.seq), "every verdict is still cited")

    def test_a_repair_that_is_under_way_before_the_second_verdict_is_not_what_was_judged(self) -> None:
        self.deliver()
        self.begin("rev-1", "rev-2")
        self.reject("rev-1")
        self.deliver()
        self.reject("rev-2")
        self.assertEqual(self.count(), 1)

    def test_three_rejected_deliveries_reach_the_cap_with_one_notice(self) -> None:
        seqs = []
        for round_ in (1, 2, 3):
            self.deliver()
            self.begin("rev-1", "rev-2")
            seqs += [self.reject(name).message.seq for name in ("rev-1", "rev-2")]
            self.assertEqual(self.count(), round_)
            self.assertEqual(len(self.notices()), int(round_ == 3))
        (notice,) = self.notices()
        self.assertIn("impl-1 has 3 rejected deliveries on `ac-1`", notice)
        self.assertIn(", ".join(f"#{seq}" for seq in seqs[:5]), notice)
        self.deliver()
        self.begin("rev-1")
        self.reject("rev-1")
        self.assertEqual((self.count(), len(self.notices())), (4, 1))

    def test_a_resumed_reviewer_judges_the_newest_delivery(self) -> None:
        for _ in range(2):
            self.deliver()
            self.begin("rev-1")
            self.reject("rev-1")
        self.assertEqual(self.count(), 2)

    def test_a_delivery_in_the_second_in_which_the_reviewer_starts_is_what_it_judges(self) -> None:
        self.deliver()
        self.begin("rev-1")
        self.reject("rev-1")
        self.deliver()
        self.start("rev-2")
        self.reject("rev-2")
        self.assertEqual(self.count(), 2)

    def test_each_criterion_counts_its_own_deliveries(self) -> None:
        self.deliver()
        self.begin("rev-1", "rev-2")
        self.reject("rev-1", "ac-1,perf")
        self.reject("rev-2", "perf")
        self.deliver()
        self.begin("rev-1")
        self.reject("rev-1", "perf")
        self.assertEqual((self.count("ac-1"), self.count("perf")), (1, 2))

    def test_a_reviewer_without_a_run_start_still_counts(self) -> None:
        self.deliver()
        self.reject("rev-1")
        self.assertEqual(self.count(), 1)
        self.reject("rev-2")
        self.reject("rev-1")
        self.assertEqual((self.count(), len(self.notices())), (3, 1))

    def test_work_without_a_delivery_still_counts_once(self) -> None:
        self.begin("impl-1", "rev-1", "rev-2")
        self.say("impl-1", "[checkpoint] half of it")
        self.reject("rev-1")
        self.assertEqual(self.count(), 1)
        self.say("impl-1", "[done] posted after both reviewers started")
        self.reject("rev-2")
        self.assertEqual(self.count(), 1)
        self.begin("rev-1")
        self.reject("rev-1")
        self.assertEqual(self.count(), 2)

    def test_only_a_post_that_opens_with_done_by_the_producer_is_a_delivery(self) -> None:
        self.deliver()
        self.begin("rev-1")
        self.reject("rev-1")
        self.say("impl-1", "Not yet [done], one test is red")
        self.say("coordinator", "[done] for today")
        self.begin("rev-2")
        self.reject("rev-2")
        self.assertEqual(self.count(), 1)

    def test_a_closed_swarm_keeps_the_number(self) -> None:
        self.deliver()
        self.begin("rev-1", "rev-2")
        self.reject("rev-1")
        self.reject("rev-2")
        self.board.close_swarm(self.swarm.id)
        self.assertEqual(self.count(), 1)


if __name__ == "__main__":
    unittest.main()
