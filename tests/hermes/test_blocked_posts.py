"""A post that opens with `[blocked]` reaches the next turn of the Lead, once, from every Member."""

from __future__ import annotations

import unittest

from swarm_board.core.models import MemberSpec
from swarm_board.core.projection import opening_marker, opens_blocked
from tests.hermes.fake_ctx import pre_llm_call_payload
from tests.hermes.test_acting_coordinator import ActingHookCase
from tests.hermes.test_hooks import LEAD, LEAD_CONV


class TestTheMarker(unittest.TestCase):
    def test_it_opens_a_post_by_the_rule_of_done(self) -> None:
        for text in ("[blocked] no key", "@impl-1, [Blocked] no key", "**[blocked]** no key", " `[blocked]`"):
            self.assertTrue(opens_blocked(text), text)
        for text in ("I am [blocked]", "[blocked](x)", "[done] was [blocked]", "blocked", "> [blocked] x"):
            self.assertFalse(opens_blocked(text), text)

    def test_it_is_no_delivery_and_no_checkpoint(self) -> None:
        self.assertIsNone(opening_marker("[blocked] no key"))


class TestTheNextTurnOfTheLead(ActingHookCase):
    def block(self, name: str, text: str = "[blocked] No key for the registry.") -> int:
        return int(self.call(name, "swarm_post", {"text": text})["seq"])

    def test_one_post_is_said_once(self) -> None:
        self.start("free")
        seq = self.block("free")
        self.assertEqual(
            self.summary(),
            f"[swarm-board] Swarm {self.sid} needs you:\n"
            f"- Blocked: @free #{seq}. Read it with swarm_read(seqs=[{seq}]).",
        )
        self.assertEqual(self.summary(), "")
        again = self.block("free")
        self.assertIn(f"- Blocked: @free #{again}. ", self.summary())

    def test_it_comes_from_inside_a_lane_also_while_the_managers_work(self) -> None:
        self.start("head")
        self.start("coder", by="head")
        self.start("check", by="coder")
        seq = self.block("check", "@coder [blocked] No key.")
        self.assertIn(f"- Blocked: @check #{seq}. ", self.summary())

    def test_several_have_one_line(self) -> None:
        self.start("free")
        self.start("head")
        seqs = [self.block("free"), self.block("head"), self.block("free")]
        self.assertIn(
            f"- Blocked: @free #{seqs[0]}, @head #{seqs[1]}, @free #{seqs[2]}. "
            f"Read them with swarm_read(seqs=[{', '.join(map(str, seqs))}]).",
            self.summary(),
        )

    def test_one_that_calls_the_lead_is_an_unread_mention_already(self) -> None:
        self.start("free")
        self.block("free", "[blocked] @coordinator No key.")
        self.assertEqual(self.summary().count("\n"), 1)
        self.assertIn("1 unread @coordinator mention(s)", self.summary())
        self.assertNotIn("Blocked", self.summary())

    def test_what_the_lead_has_read_or_wrote_and_what_only_names_the_word_is_not_said(self) -> None:
        self.start("free")
        self.block("free")
        self.lead_reads()
        self.block("free", "Nobody is [blocked] here.")
        lead = {"session_id": LEAD, "conversation_id": LEAD_CONV}
        self.ctx.call_as_lead("swarm_post", {"text": "[blocked] Mine."}, **lead)
        self.assertNotIn("Blocked", self.summary())

    def lead_reads(self) -> None:
        self.ctx.call_as_lead("swarm_read", {}, session_id=LEAD, conversation_id=LEAD_CONV)

    def test_each_lead_reads_only_its_own_swarm(self) -> None:
        self.start("free")
        self.block("free")
        (other,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id="another-lead"))
        self.assertIsNone(other)
        self.assertIn("Blocked", self.summary())

    def test_many_fit_and_the_rest_is_counted(self) -> None:
        names = [f"a-member-of-many-{n}" for n in range(12)]
        self.core().enlist_members(self.sid, [MemberSpec(name=name, role="worker") for name in names])
        for name in names:
            self.start(name)
            self.block(name)
        text = self.summary()
        self.assertLessEqual(len(text), 800)
        self.assertRegex(
            text, r"- Blocked: @a-member-of-many-0 #\d+, .* \(\+7 more\)\. Read them with swarm_read\(seqs="
        )
        self.assertEqual(self.summary(), "", "the count said the others")


if __name__ == "__main__":
    unittest.main()
