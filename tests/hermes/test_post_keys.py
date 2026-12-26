"""A post that is sent again with its key is stored once, and a loop of posts is refused for some seconds."""

from __future__ import annotations

import unittest
from typing import Any

from swarm_board import register
from tests.hermes.fake_ctx import FakePluginContext, subagent_stop_payload
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase

REJECT = "[done] Checked.\nREJECT @impl-1 ac-1"


class PostCase(HookTestCase):
    """A Swarm with the workers `impl-1` and `impl-2` and the verifier `rev-1`, all three at work."""

    def setUp(self) -> None:
        super().setUp()
        self.sid = self.start(LEAD)
        for name in ("impl-1", "impl-2", "rev-1"):
            self.spawn(f"sa-{name}", f"child-{name}", goal=f"[swarm:{self.sid} member:{name}] Work.")
        self.ctx.clock.advance(1)

    def start(self, lead: str) -> str:
        members = [{"name": "impl-1"}, {"name": "impl-2"}, {"name": "rev-1", "role": "verifier"}]
        started = self.ctx.call_as_lead(
            "swarm_admin",
            {"action": "start", "title": "Posts", "members": members},
            session_id=lead,
            conversation_id=lead if lead != LEAD else LEAD_CONV,
        )
        self.assertTrue(started["ok"], started)
        sid: str = started["swarm_id"]
        return sid

    def say(
        self, name: str, text: str, *, ctx: FakePluginContext | None = None, **args: Any
    ) -> dict[str, Any]:
        """The answer of `swarm_post` to the Lead or to a Member."""
        ctx, args = ctx or self.ctx, {"text": text, **args}
        if name == "coordinator":
            return ctx.call_as_lead("swarm_post", args, session_id=LEAD, conversation_id=LEAD_CONV)
        return ctx.call_as_child(
            "swarm_post",
            args,
            session_id=f"child-{name}",
            conversation_id=LEAD_CONV,
            task_id=f"sa-{name}",
        )

    def stored(self, name: str, text: str, **args: Any) -> dict[str, Any]:
        answer = self.say(name, text, **args)
        self.assertTrue(answer["ok"], answer)
        return answer

    def refused(self, name: str, text: str, error: str, **args: Any) -> dict[str, Any]:
        """The refusal, which leaves the whole store as it was."""
        before = self.dump()
        answer = self.say(name, text, **args)
        self.assertEqual((answer["ok"], answer.get("error")), (False, error), answer)
        self.assertEqual(self.dump(), before)
        return answer

    def restarted(self) -> FakePluginContext:
        """Another process of the same profile: a second plugin on the same database."""
        ctx = FakePluginContext(db_path=self.db_path, clock=self.ctx.clock)
        register(ctx)
        return ctx


class TestARepeatWithAKey(PostCase):
    def test_the_same_key_and_text_get_the_first_answer_and_store_nothing(self) -> None:
        self.stored("impl-1", "[done] parser")
        first = self.stored("rev-1", REJECT, key="ac-1 round 1", refs=[1])
        self.assertEqual(first["reject_rounds"][0]["count"], 1)
        self.stored("impl-1", "[checkpoint] going on")
        before = self.dump()
        self.assertEqual(self.say("rev-1", REJECT, key="ac-1 round 1", refs=[1]), first)
        self.assertEqual(self.dump(), before)

    def test_the_first_answer_comes_back_after_a_restart(self) -> None:
        first = self.stored("impl-1", "[done] parser", key="k")
        self.ctx.clock.advance(86_400)
        before = self.dump()
        self.assertEqual(self.say("impl-1", "[done] parser", key="k", ctx=self.restarted()), first)
        self.assertEqual(self.dump(), before)

    def test_the_first_answer_comes_back_whatever_became_of_the_members_it_called(self) -> None:
        text = "[checkpoint] @impl-1 please look"
        first = self.stored("rev-1", text, key="k")
        self.ctx.fire(
            "subagent_stop", **subagent_stop_payload(parent_session_id=LEAD, child_session_id="child-impl-1")
        )
        self.assertNotEqual(self.stored("rev-1", f"{text} again")["warnings"], first["warnings"])
        self.assertEqual(self.say("rev-1", text, key="k"), first)
        self.core().kill_member(self.sid, "impl-1")
        self.assertEqual(self.say("rev-1", text, key="k"), first)

    def test_a_repeat_adds_no_verdict_and_never_reaches_the_reject_cap(self) -> None:
        for _ in range(4):
            self.stored("rev-1", REJECT, key="round 1")
        rounds = self.core().reject_rounds(self.sid)
        self.assertEqual([(r.producer, r.key, r.count) for r in rounds], [("impl-1", "ac-1", 1)])

    def test_the_same_key_with_another_text_is_refused_and_names_the_first_post(self) -> None:
        first = self.stored("impl-1", "[done] parser", key="k")
        answer = self.refused("impl-1", "[done] lexer", "conflict", key="k")
        self.assertIn(f"#{first['seq']}", answer["message"])
        self.assertIn("new key", answer["message"])

    def test_a_key_belongs_to_one_author_and_one_swarm(self) -> None:
        first = self.stored("impl-1", "[done] parser", key="k")
        other = self.stored("impl-2", "[done] lexer", key="k")
        lead = self.stored("coordinator", "go on", key="k")
        self.assertEqual([other["seq"], lead["seq"]], [first["seq"] + 1, first["seq"] + 2])
        second = self.start("lead-of-another-swarm")
        answer = self.ctx.call_as_lead(
            "swarm_post", {"text": "hello", "key": "k"}, session_id="lead-of-another-swarm"
        )
        self.assertEqual((answer["ok"], answer["swarm_id"], answer["seq"]), (True, second, 1))

    def test_a_refused_post_leaves_its_key_free(self) -> None:
        self.refused("impl-1", "see the last one", "validation_error", key="k", refs=[900])
        self.assertEqual(self.stored("impl-1", "[done] another text", key="k")["seq"], 1)

    def test_a_key_that_is_no_text_or_too_long_is_refused(self) -> None:
        for key in (7, "k" * 101, " "):
            with self.subTest(key=key):
                self.refused("impl-1", "hello", "validation_error", key=key)
        self.stored("impl-1", "hello", key="k" * 100)

    def test_the_schema_offers_the_key_in_few_bytes_and_does_not_require_it(self) -> None:
        schema = self.ctx.tools["swarm_post"].schema["parameters"]
        self.assertEqual(schema["required"], ["text"])
        self.assertEqual(schema["properties"]["key"]["type"], "string")
        self.assertLessEqual(len(schema["properties"]["key"]["description"].encode()), 150)

    def test_the_keys_of_a_swarm_go_with_it(self) -> None:
        self.stored("impl-1", "[done] parser", key="k")
        board = self.core()
        board.close_swarm(self.sid)
        self.ctx.clock.advance(40 * 86_400)
        board.prune_closed_swarms(apply=True)
        self.assertNotIn("[done] parser", "\n".join(self.dump()))
        self.assertEqual([line for line in self.dump() if 'INTO "post_keys"' in line], [])


class TestTheSameTextAgain(PostCase):
    """The warning that a post is a copy; the copy is stored all the same."""

    def copies_of(self, answer: dict[str, Any]) -> list[str]:
        self.assertTrue(answer["ok"], answer)
        return [warning for warning in answer["warnings"] if "same text" in warning]

    def run_again(self, name: str) -> None:
        self.ctx.fire(
            "subagent_stop", **subagent_stop_payload(parent_session_id=LEAD, child_session_id=f"child-{name}")
        )
        self.ctx.clock.advance(1)
        self.spawn(f"sa-{name}", f"child-{name}", goal="[continue] Go on.")
        self.ctx.clock.advance(1)

    def test_a_copy_is_stored_with_a_warning_that_names_the_first_post(self) -> None:
        first = self.stored("rev-1", REJECT)
        self.assertEqual(self.copies_of(first), [])
        self.stored("impl-2", "[checkpoint] another author does not matter")
        for n in (2, 3):
            answer = self.stored("rev-1", REJECT)
            (warning,) = self.copies_of(answer)
            self.assertIn(f"#{first['seq']}", warning)
            (round_,) = answer["reject_rounds"]
            self.assertEqual((len(round_["seqs"]), round_["count"]), (n, 1), "stored, and one delivery")

    def test_a_new_key_does_not_hide_a_copy(self) -> None:
        self.stored("rev-1", REJECT)
        self.assertEqual(len(self.copies_of(self.stored("rev-1", REJECT, key="only on the retry"))), 1)

    def test_a_verdict_after_the_producer_wrote_is_a_new_round(self) -> None:
        self.stored("rev-1", REJECT)
        self.stored("impl-1", "[done] fixed")
        self.assertEqual(self.copies_of(self.stored("rev-1", REJECT)), [])

    def test_a_verdict_after_a_new_run_of_either_side_is_a_new_round(self) -> None:
        for name in ("rev-1", "impl-1"):
            with self.subTest(name=name):
                self.stored("rev-1", REJECT)
                self.run_again(name)
                self.assertEqual(self.copies_of(self.stored("rev-1", REJECT)), [])

    def test_only_the_last_post_of_the_author_within_a_minute_is_compared(self) -> None:
        self.stored("impl-1", "[checkpoint] tests pass")
        self.assertEqual(self.copies_of(self.stored("impl-2", "[checkpoint] tests pass")), [])
        self.stored("impl-1", "[checkpoint] docs next")
        self.assertEqual(self.copies_of(self.stored("impl-1", "[checkpoint] tests pass")), [])
        self.ctx.clock.advance(60)
        self.assertEqual(self.copies_of(self.stored("impl-1", "[checkpoint] tests pass")), [])


if __name__ == "__main__":
    unittest.main()
