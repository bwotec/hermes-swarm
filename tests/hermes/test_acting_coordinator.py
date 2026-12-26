"""Status and the summary of the Lead name who acts on a Member of a lane."""

from __future__ import annotations

import unittest
from collections.abc import Callable
from typing import Any

from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core.models import MessageDraft
from tests.hermes.fake_ctx import pre_llm_call_payload
from tests.hermes.test_hooks import LEAD, LEAD_CONV
from tests.hermes.test_member_manager import LaneHookCase
from tests.hermes.test_restart_recovery_677 import write_lock

MINUTE = 60


class ActingHookCase(LaneHookCase):
    def summary(self) -> str:
        (result,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
        return "" if result is None else str(result["context"])

    def lead(self, args: dict[str, Any]) -> dict[str, Any]:
        return self.ctx.call_as_lead("swarm_admin", args, session_id=LEAD, conversation_id=LEAD_CONV)

    def row(self, name: str) -> dict[str, Any]:
        rows = self.lead({"action": "status"})["roster"]
        return next(dict(row) for row in rows if row["name"] == name)

    def detail(self) -> dict[str, Any]:
        ctx = ApiContext(db_path=self.db_path, config_reader=lambda: self.ctx.config, clock=self.ctx.clock)
        response = dispatch(ctx, "GET", f"/swarms/{self.sid}", {})
        self.assertEqual(response.status, 200, response.body)
        return dict(response.body)

    def stop_coder_with_a_call(self) -> None:
        self.start("head")
        self.start("coder", by="head")
        self.stop("coder", by="head")
        self.start("free")
        self.call("free", "swarm_post", {"text": "@coder look here."})


class ListStory(ActingHookCase):
    """What the list of Swarms counts for the Lead. The Desktop test of the same name plays it too."""

    def listed(self) -> dict[str, Any]:
        ctx = ApiContext(db_path=self.db_path, config_reader=lambda: self.ctx.config, clock=self.ctx.clock)
        response = dispatch(ctx, "GET", "/swarms", {})
        self.assertEqual(response.status, 200, response.body)
        return dict(response.body)

    def play(self) -> dict[str, dict[str, Any]]:
        found = {}
        self.stop_coder_with_a_call()
        found["the manager continues its Member"] = self.listed()
        self.start("solo", by="head")
        self.stop("solo", by="head", status="failed")
        found["the manager has a failed one too"] = self.listed()
        self.stop("free", status="failed")
        found["a direct one failed"] = self.listed()
        self.start("free")
        self.stop("free")
        self.core().post_message(self.sid, MessageDraft(author="head", text="@free look here."))
        found["a direct one was called"] = self.listed()
        self.start("free")
        found["only the manager again"] = self.listed()
        self.stop("head")
        found["the manager is over"] = self.listed()
        return found


class TestListOfSwarms(ListStory):
    def counts(self, body: dict[str, Any]) -> tuple[int, int]:
        (row,) = body["swarms"]
        return row["needs_attention"], row["failed_members"]

    def test_a_step_of_a_manager_is_not_one_of_the_lead(self) -> None:
        found = self.play()
        self.assertEqual(
            {step: self.counts(body) for step, body in found.items()},
            {
                "the manager continues its Member": (0, 0),
                "the manager has a failed one too": (0, 0),
                "a direct one failed": (0, 1),
                "a direct one was called": (1, 0),
                "only the manager again": (0, 0),
                "the manager is over": (1, 1),
            },
        )

    def test_a_question_counts_unless_it_is_for_the_manager_that_acts(self) -> None:
        for asked, count in (("free", 1), ("head", 0)):
            with self.subTest(asked=asked):
                self.tearDown()
                self.doCleanups()
                self.setUp()
                self.start("head")
                self.start("free")
                self.start("coder", by="head")
                self.call("coder", "swarm_post", {"text": f"@{asked} which way?"})
                self.stop("coder", by="head")
                self.ctx.clock.advance(11 * MINUTE)
                row = next(row for row in self.detail()["overview"]["members"] if row["name"] == "coder")
                self.assertEqual((row["reason"], row["next_actor"]), ("unanswered_question", asked))
                self.assertEqual(self.counts(self.listed())[0], count)


class TestStatus(ActingHookCase):
    def test_a_row_names_the_free_manager_and_later_the_lead(self) -> None:
        self.stop_coder_with_a_call()
        self.assertEqual(
            (self.row("coder")["reason"], self.row("coder")["next_actor"]), ("stopped_with_handoff", "head")
        )
        self.start("solo", by="head")
        self.assertEqual(self.row("coder")["next_actor"], "coordinator")

    def test_so_does_a_member_that_stopped_without_a_delivery(self) -> None:
        self.start("head")
        self.start("coder", by="head")
        self.stop("coder", by="head")
        self.assertEqual(
            (self.row("coder")["reason"], self.row("coder")["next_actor"]), ("stopped_without_done", "head")
        )


class TestTheApi(ActingHookCase):
    def test_only_a_row_that_a_manager_acts_on_names_it(self) -> None:
        self.stop_coder_with_a_call()
        rows = {row["name"]: row for row in self.detail()["overview"]["members"]}
        self.assertEqual([name for name, row in rows.items() if "acting" in row], ["coder", "solo"])
        self.assertEqual((rows["coder"]["acting"], rows["coder"]["next_actor"]), ("head", "head"))
        self.assertFalse(any("done_ends_running" in row for row in rows.values()))


class TestOneNameInEveryReader(ActingHookCase):
    """Who acts on a stopped Member that was called: one name in the warning, the rows and the summary."""

    def setUp(self) -> None:
        super().setUp()
        self.start("head")
        self.start("coder", by="head")
        self.stop("coder", by="head")
        self.start("free")

    def readers(self) -> dict[str, str]:
        warning = str(self.call("free", "swarm_post", {"text": "@coder look here."})["warnings"])
        row = next(row for row in self.detail()["overview"]["members"] if row["name"] == "coder")
        return {
            "warning": "coordinator" if "after the Lead resumes it. Ask @coordinator" in warning else "head",
            "row": str(row["next_actor"]),
            "acting": str(row.get("acting", "coordinator")),
            "status": str(self.row("coder")["next_actor"]),
            "summary": "coordinator" if "resume with @coder" in self.summary() else "head",
        }

    def deliver(self, text: str = "[done] ready for the checks.") -> None:
        self.call("head", "swarm_post", {"text": text})

    def be_silent(self) -> None:
        self.ctx.clock.advance(15 * MINUTE + 1)

    def restart(self) -> None:
        self.ctx.clock.advance(MINUTE)
        write_lock(self.root, self.ctx.clock())
        self.ctx.clock.advance(MINUTE)

    def test_the_manager_or_the_lead(self) -> None:
        steps: dict[str, tuple[str, list[Callable[[], object]]]] = {
            "it works": ("head", []),
            "it delivered and goes on": ("head", [self.deliver]),
            "it wrote a checkpoint and goes on": ("head", [lambda: self.deliver("[checkpoint] half.")]),
            "it waits for another Member": ("coordinator", [lambda: self.start("solo", by="head")]),
            "it delivered and waits": ("coordinator", [self.deliver, lambda: self.start("solo", by="head")]),
            "a Member ended below it": (
                "head",
                [
                    self.deliver,
                    lambda: self.start("solo", by="head"),
                    self.be_silent,
                    lambda: self.stop("solo", by="head"),
                ],
            ),
            "silent": ("coordinator", [self.be_silent]),
            "delivered, then silent": ("coordinator", [self.deliver, self.be_silent]),
            "cut by a restart": ("coordinator", [self.restart]),
            "delivered, then cut by a restart": ("coordinator", [self.deliver, self.restart]),
            "failed": ("coordinator", [lambda: self.stop("head", status="failed")]),
            "over": ("coordinator", [lambda: self.stop("head")]),
            "delivered and over": ("coordinator", [self.deliver, lambda: self.stop("head")]),
            "retired": ("coordinator", [lambda: self.core().kill_member(self.sid, "head")]),
            "delivered and retired": (
                "coordinator",
                [self.deliver, lambda: self.core().kill_member(self.sid, "head")],
            ),
        }
        for case, (expected, moves) in steps.items():
            with self.subTest(case=case):
                self.tearDown()
                self.doCleanups()
                self.setUp()
                for move in moves:
                    move()
                self.assertEqual(self.readers(), dict.fromkeys(self.readers(), expected))

    def test_the_time_of_a_silence_follows_the_setting_in_all_of_them(self) -> None:
        self.ctx.set_setting("stall_minutes", 30)
        self.deliver()
        self.ctx.clock.advance(40 * MINUTE)
        self.assertEqual(set(self.readers().values()), {"head"})
        self.ctx.clock.advance(5 * MINUTE + 1)
        self.assertEqual(set(self.readers().values()), {"coordinator"})

    def test_the_lead_reads_nothing_while_a_delivered_manager_works(self) -> None:
        self.deliver()
        self.stop("free")
        self.core().post_message(self.sid, MessageDraft(author="free", text="[done] ready."))
        self.core().post_message(self.sid, MessageDraft(author="solo", text="@coder look here."))
        for _ in range(40):
            self.ctx.clock.advance(MINUTE)
            self.core().record_tool_activity(self.sid, "sa-head", "cs-head")
            self.assertEqual(self.summary(), "")
        self.ctx.clock.advance(15 * MINUTE + 1)
        self.assertIn("resume with @coder", self.summary())


class TestSummaryOfTheLead(ActingHookCase):
    def test_a_free_manager_continues_its_own_member(self) -> None:
        self.stop_coder_with_a_call()
        self.assertEqual(self.summary(), "")
        self.start("solo", by="head")
        self.assertIn("Stopped with unread mentions; resume with @coder", self.summary())

    def test_when_the_manager_ends_the_lead_gets_it(self) -> None:
        self.stop_coder_with_a_call()
        self.stop("head")
        self.assertIn("resume with @coder", self.summary())

    def test_the_same_for_a_failure_and_for_a_call_after_a_delivery(self) -> None:
        self.start("head")
        self.start("coder", by="head")
        self.stop("coder", by="head", status="failed")
        self.start("solo", by="head")
        self.call("solo", "swarm_post", {"text": "[done] ready."})
        self.stop("solo", by="head")
        self.start("free")
        self.call("free", "swarm_post", {"text": "@solo one more thing."})
        self.assertEqual(self.summary(), "")
        self.stop("head")
        text = self.summary()
        self.assertIn("@coder", text)
        self.assertIn("Called again after its delivery: @solo", text)

    def test_after_a_restart_only_the_manager_is_named_and_not_who_was_cut_with_it(self) -> None:
        self.start("head")
        self.start("coder", by="head")
        self.start("check", by="coder")
        self.start("free")
        self.ctx.clock.advance(60)
        write_lock(self.root, self.ctx.clock())
        self.ctx.clock.advance(60)
        text = self.summary()
        self.assertIn("No sign of life since Hermes started again: @free, @head;", text)
        self.assertNotIn("@coder", text)
        self.start("head")
        self.assertNotIn("@coder", self.summary())


if __name__ == "__main__":
    unittest.main()
