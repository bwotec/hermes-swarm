"""A checker that is blocked waits for the Lead; its producer does not start it again before he answers."""

from __future__ import annotations

import threading
import unittest
from types import SimpleNamespace
from typing import Any

from tests.hermes.fake_ctx import on_session_end_payload, pre_llm_call_payload
from tests.hermes.test_division import DividedCase, checker, member
from tests.hermes.test_hooks import LEAD, LEAD_CONV
from tests.hermes.test_lead_wake import BLOCKED, ROUTE, message

ACCEPT = "ACCEPT @coder"
WAITS = (
    "@rev-1 is blocked and waits for the Lead. End your Run now and say so in your final answer. "
    "The Lead decides how it goes on."
)


class BlockedCase(DividedCase):
    """The Lead is idle and lets a `[blocked]` post wake him."""

    def setUp(self) -> None:
        super().setUp()
        self.sent: list[str] = []
        host: Any = self.ctx
        host.inject_message = self.inject
        host.sessions = SimpleNamespace(identity=lambda: {"key": ROUTE, "origin": None})
        self.ctx.config["plugins"]["entries"]["swarm-board"]["allow_gateway_injection"] = True
        self.begin(member("coder"), checker("rev-1"), checker("rev-2"))
        self.lead_turn()
        self.start("coder")
        self.post("coder", "[done] revision 1a")

    def inject(self, content: str, role: str = "user", *, session_key: str | None = None) -> bool:
        self.sent.append(content)
        return True

    def lead_turn(self, text: str = "next step?") -> str:
        """A whole turn of the Lead; what the plugin adds at its begin."""
        self.ctx.clock.advance(5)
        begin = pre_llm_call_payload(session_id=LEAD, turn_id="turn-1")
        found = self.ctx.fire("pre_llm_call", **{**begin, "user_message": text})
        self.ctx.clock.advance(5)
        end = on_session_end_payload(session_id=LEAD, failed=False, platform="desktop", task_id="t")
        self.ctx.fire(
            "on_session_end", **{**end, "completed": True, "interrupted": False, "turn_id": "turn-1"}
        )
        for thread in threading.enumerate():
            if thread.name == "swarm-board-wake":
                thread.join(10)
        self.ctx.clock.advance(5)
        return "".join(str(result["context"]) for result in found if result)

    def says(self, text: str) -> None:
        self.ctx.clock.advance(10)
        answer = self.ctx.call_as_lead(
            "swarm_post", {"text": text}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertTrue(answer["ok"], answer)

    def blocks(self, name: str = "rev-1") -> int:
        self.ctx.clock.advance(10)
        self.start(name, "coder", role="leaf")
        seq = int(self.post(name, BLOCKED)["seq"])
        self.stop(name, "coder")
        return seq

    def due(self) -> list[str]:
        """Whom the producer starts or continues now."""
        calls = self.lane().get("next_calls", [])
        started = [
            task["goal"].split("member:")[1].split("]")[0] for c in calls for task in c.get("tasks", [])
        ]
        return started + [call["subagent_id"].removeprefix("sa-") for call in calls if "subagent_id" in call]


class TestABlockedChecker(BlockedCase):
    def test_only_the_lead_is_asked_and_once(self) -> None:
        self.check("rev-2", ACCEPT)
        seq = self.blocks()
        self.assertEqual(self.sent, [message("rev-1", seq)])
        lane = self.lane()
        self.assertEqual((lane["next_step"], "next_calls" in lane), (WAITS, False))
        self.stop("coder")
        self.assertNotIn("continue @coder", self.lead_turn(self.sent[0]))
        self.assertEqual(len(self.sent), 1)
        row = next(row for row in self.admin("status")["roster"] if row["name"] == "rev-1")
        self.assertEqual(row["next_actor"], "coordinator")

    def test_the_other_checks_go_on(self) -> None:
        self.blocks()
        self.assertEqual(self.due(), ["rev-2"])
        self.check("rev-2", "REJECT @coder tests")
        self.assertTrue(self.lane()["next_step"].startswith("@rev-2 rejected #4. "))

    def test_an_answer_of_the_lead_makes_it_due_again(self) -> None:
        for text in (
            "@rev-1 the key is in the vault.",
            "@coder tell it to skip that.",
            "@all the key is there.",
        ):
            with self.subTest(text):
                self.again()
                self.check("rev-2", ACCEPT)
                self.blocks()
                self.says("@rev-2 thank you.")
                self.assertEqual(self.due(), [], "that was not for it")
                self.says(text)
                self.assertEqual(self.due(), ["rev-1"])
                self.check("rev-1", ACCEPT)
                self.assertTrue(self.lane()["next_step"].startswith("Every checker accepted #4. "))

    def test_an_answer_to_one_block_is_none_to_a_later_one(self) -> None:
        self.blocks("rev-2")
        self.says("@coder the key is in the vault.")
        self.blocks("rev-1")
        self.assertEqual(self.due(), ["rev-2"])

    def test_the_summary_names_the_producer_when_the_answer_is_there(self) -> None:
        self.check("rev-2", ACCEPT)
        self.blocks()
        self.stop("coder")
        self.says("@rev-1 the key is in the vault.")
        self.assertIn("continue @coder", self.lead_turn())

    def test_a_producer_that_the_lead_continues_sends_it_again(self) -> None:
        self.check("rev-2", ACCEPT)
        self.blocks()
        self.stop("coder")
        self.ctx.clock.advance(10)
        self.start("coder")
        self.assertEqual(self.due(), ["rev-1"])

    def test_a_run_that_the_lead_started_is_an_answer_too(self) -> None:
        self.check("rev-2", ACCEPT)
        self.blocks()
        self.ctx.clock.advance(10)
        self.start("rev-1", role="leaf")
        self.stop("rev-1")
        self.assertIn("gave no verdict on #4 in 2 Runs", self.lane()["next_step"])

    def test_a_new_delivery_sends_it_again(self) -> None:
        self.blocks()
        self.post("coder", "[done] revision 2b")
        self.assertEqual(self.due(), ["rev-2", "rev-1"])

    def test_a_block_that_it_got_over_itself_holds_nothing(self) -> None:
        self.check("rev-2", ACCEPT)
        self.ctx.clock.advance(10)
        self.start("rev-1", "coder", role="leaf")
        self.post("rev-1", BLOCKED)
        self.post("rev-1", "[checkpoint] found the key")
        self.stop("rev-1", "coder")
        self.assertEqual(self.due(), ["rev-1"])


if __name__ == "__main__":
    unittest.main()
