"""Requests that are still open are shown before and after a delivery."""

from __future__ import annotations

import json
import logging
from dataclasses import asdict
from typing import Any
from unittest import mock

from swarm_board import register
from swarm_board.core.projection import detect_stall, read_snapshot
from swarm_board.hermes.hooks import lead_summary
from swarm_board.hermes.open_request_notice import LaterRequest, later_texts, told_in_answer
from tests.hermes.fake_ctx import FakePluginContext, pre_llm_call_payload, subagent_stop_payload
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase


class _SwallowedErrors(logging.Handler):
    """The errors that a hook or an answer hid from the host, which then only misses a line."""

    def __init__(self) -> None:
        super().__init__(logging.DEBUG)
        self.found: list[str] = []

    def emit(self, record: logging.LogRecord) -> None:
        if record.exc_info:
            self.found.append(f"{record.getMessage()}: {record.exc_info[1]!r}")


class OpenRequestCase(HookTestCase):
    """One Swarm with a worker and a verifier, both at work. The helpers act as the host does.

    A test fails on each error that the plugin swallowed, unless it expects it with `assert_swallowed`.
    """

    def setUp(self) -> None:
        super().setUp()
        self.swallowed, plugin_log = _SwallowedErrors(), logging.getLogger("swarm_board")
        level = plugin_log.level
        plugin_log.addHandler(self.swallowed)
        plugin_log.setLevel(logging.DEBUG)
        self.addCleanup(lambda: self.assertEqual(self.swallowed.found, []))
        self.addCleanup(plugin_log.setLevel, level)
        self.addCleanup(plugin_log.removeHandler, self.swallowed)
        self.sid = self.start_swarm()
        for name in ("impl-1", "rev-1"):
            self.run_again(name)

    def assert_swallowed(self, error: str) -> None:
        """The plugin swallowed this one error and no other."""
        self.assertEqual([error in text for text in self.swallowed.found], [True], self.swallowed.found)
        self.swallowed.found.clear()

    def run_again(self, name: str) -> None:
        """The first Run, or a continue: the same subagent, session and goal."""
        self.ctx.clock.advance(5)
        self.spawn(f"sa-{name}", f"child-{name}", goal=f"[swarm:{self.sid} member:{name}] Work.")
        self.ctx.clock.advance(5)

    def stop(self, name: str = "impl-1") -> None:
        self.ctx.clock.advance(5)
        payload = subagent_stop_payload(parent_session_id=LEAD, child_session_id=f"child-{name}")
        self.ctx.fire("subagent_stop", **{**payload, "duration_ms": 1000})
        self.ctx.clock.advance(5)

    def lead(self, tool: str, args: Any) -> dict[str, Any]:
        answer = self.ctx.call_as_lead(tool, args, session_id=LEAD, conversation_id=LEAD_CONV)
        self.assertTrue(answer["ok"], answer)
        return answer

    def ask(self, text: str) -> int:
        seq: int = self.lead("swarm_post", {"text": text})["seq"]
        return seq

    def say(self, text: str, name: str = "impl-1") -> dict[str, Any]:
        answer = self.post(text, f"sa-{name}", f"child-{name}")
        self.assertTrue(answer["ok"], answer)
        return answer

    def member_reads(self, args: dict[str, Any] | None = None, name: str = "impl-1") -> dict[str, Any]:
        return self.ctx.call_as_child(
            "swarm_read",
            args or {},
            session_id=f"child-{name}",
            conversation_id=LEAD_CONV,
            task_id=f"sa-{name}",
        )


class TestAnswerOfADelivery(OpenRequestCase):
    def test_a_delivery_names_the_unread_requests_and_is_stored(self) -> None:
        first = self.ask("@impl-1 also cover the empty file")
        second = self.ask("@impl-1 and the file with one line")
        for marker in ("[checkpoint]", "[done]"):
            answer = self.say(f"{marker} parser ready")
            self.assertEqual(
                answer["warnings"],
                [
                    f"2 posts that call you are unread: #{first}, #{second}. Your post is stored. Read them "
                    f"with swarm_read(seqs=[{first}, {second}]), and post again if they change your result."
                ],
            )
            stored = self.lead("swarm_read", {"seqs": [answer["seq"]]})["messages"]
            self.assertEqual([m["text"] for m in stored], [f"{marker} parser ready"])

    def test_one_request(self) -> None:
        seq = self.ask("@impl-1 also cover the empty file")
        self.assertEqual(
            self.say("[done] parser ready")["warnings"],
            [
                f"1 post that calls you is unread: #{seq}. Your post is stored. Read it "
                f"with swarm_read(seqs=[{seq}]), and post again if it changes your result."
            ],
        )

    def test_the_call_that_is_named_ends_the_warning(self) -> None:
        seq = self.ask("@impl-1 also cover the empty file")
        self.assertEqual(len(self.say("[checkpoint] half")["warnings"]), 1)
        self.member_reads({"seqs": [seq]})
        self.assertEqual(self.say("[done] all")["warnings"], [])

    def test_at_most_five_numbers_and_calls_by_name_before_calls_to_everyone(self) -> None:
        everyone = self.ask("@all the freeze starts at noon")
        named = [self.ask(f"@impl-1 case {n}") for n in range(6)]
        (warning,) = self.say("[done] parser ready")["warnings"]
        shown = named[:5]
        self.assertIn(
            f"7 posts that call you are unread: {', '.join(f'#{s}' for s in shown)} (+2 more).", warning
        )
        self.assertIn(f"swarm_read(seqs={shown})", warning)
        self.member_reads({"seqs": named[1:]})
        (warning,) = self.say("[done] parser ready, five cases read")["warnings"]
        self.assertIn(f"2 posts that call you are unread: #{named[0]}, #{everyone}.", warning)

    def test_only_a_marked_post_of_a_member_gets_it(self) -> None:
        self.ask("@impl-1 also cover the empty file")
        self.assertEqual(self.say("still at work")["warnings"], [])
        self.say("@coordinator which encoding?")
        self.assertEqual(self.lead("swarm_post", {"text": "[done] phase one"})["warnings"], [])

    def test_briefs_and_verdict_lines_are_no_requests(self) -> None:
        brief = {"name": "impl-2", "role": "worker", "brief": "Take over from @impl-1."}
        self.lead("swarm_admin", {"action": "enlist", "members": [brief]})
        self.say("[done] looked at it\nACCEPT @impl-1\nREJECT @impl-1 ac-2 (the empty file)", "rev-1")
        self.say("[done] and the rest\nACCEPT @rev-1 (cc @impl-1)", "rev-1")
        self.assertEqual(self.say("[done] parser ready")["warnings"], [])
        beside = self.say("[done] once more\nREJECT @impl-1 ac-2\n@impl-1 please add a test", "rev-1")["seq"]
        (warning,) = self.say("[done] parser ready again")["warnings"]
        self.assertIn(f"1 post that calls you is unread: #{beside}.", warning)

    def test_a_request_that_the_member_answered_by_its_number_is_not_open(self) -> None:
        first = self.ask("@impl-1 also cover the empty file")
        second = self.ask("@impl-1 and the file with one line")
        (warning,) = self.say(f"[checkpoint] the empty file is covered, answers #{first}")["warnings"]
        self.assertIn(f"1 post that calls you is unread: #{second}.", warning)
        self.assertEqual(self.say(f"[done] both cases, answers #{second}")["warnings"], [])
        self.stop()
        self.run_again("impl-1")
        ids = {"session_id": "child-impl-1", "task_id": "sa-impl-1"}
        self.assertEqual(
            self.ctx.fire("pre_llm_call", **pre_llm_call_payload(platform="subagent", **ids)), [None]
        )

    def test_a_verifier_on_its_first_pass_is_not_sent_to_the_words_of_the_producer(self) -> None:
        seq = self.say("[done] parser ready for @rev-1")["seq"]
        self.assertEqual(self.say("[checkpoint] comparison pending", "rev-1")["warnings"], [])
        self.stop("rev-1")
        self.run_again("rev-1")
        (warning,) = self.say("[checkpoint] compared", "rev-1")["warnings"]
        self.assertIn(f"#{seq}", warning)

    def test_a_verifier_that_delivers_at_once_is_told(self) -> None:
        seq = self.say("[done] parser ready for @rev-1")["seq"]
        (warning,) = self.say("[done] looked at it\nACCEPT @impl-1", "rev-1")["warnings"]
        self.assertIn(f"#{seq}", warning)

    def test_a_fault_costs_the_warning_and_never_the_post(self) -> None:
        self.ask("@impl-1 also cover the empty file")
        target = "swarm_board.hermes.open_request_notice.open_requests"
        with mock.patch(target, side_effect=RuntimeError("broken")):
            answer = self.say("[done] parser ready")
        self.assertEqual(answer["warnings"], [])
        self.assert_swallowed("broken")


class TestStartOfAContinuedTurn(OpenRequestCase):
    def turn(self, name: str = "impl-1", **changed: Any) -> str | None:
        """What the host adds to the message that starts a turn of a subagent."""
        ids = {"session_id": f"child-{name}", "task_id": f"sa-{name}", "parent_session_id": LEAD, **changed}
        (result,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(platform="subagent", **ids))
        if result is None:
            return None
        self.assertEqual(set(result), {"context"})
        line: str = result["context"]
        return line

    def test_a_continued_member_gets_the_numbers_and_the_call(self) -> None:
        self.say("[done] parser ready")
        self.stop()
        first, second = self.ask("@impl-1 also the secret file"), self.ask("@impl-1 and the empty one")
        self.run_again("impl-1")
        self.turn()  # the first turn of a Run also records its model
        before = self.dump()
        line = self.turn()
        self.assertEqual(
            line,
            f"[swarm-board] 2 posts that call you are unread: #{first}, #{second}. Read them with "
            f"swarm_read(seqs=[{first}, {second}]) before you deliver. This is an automatic line of the "
            "plugin, not a message from the operator.",
        )
        self.assertEqual(self.dump(), before)
        self.member_reads({"seqs": [first, second]})
        self.assertIsNone(self.turn())

    def test_the_first_run_gets_none(self) -> None:
        self.ask("@all the freeze starts at noon")
        self.assertIsNone(self.turn())

    def test_a_post_from_during_the_run_belongs_to_the_line_in_the_middle_of_a_turn(self) -> None:
        self.stop()
        early = self.ask("@impl-1 also the empty file")
        self.run_again("impl-1")
        late = self.ask("@impl-1 and the file with one line")
        line = self.turn()
        assert line is not None
        self.assertIn(f"unread: #{early}. Read it", line)
        self.assertNotIn(f"#{late}", line)

    def test_a_verifier_on_its_first_pass_gets_none(self) -> None:
        self.stop("rev-1")  # cut off before it delivered
        seq = self.say("[done] parser ready for @rev-1")["seq"]
        self.run_again("rev-1")
        self.assertIsNone(self.turn("rev-1"))
        self.say("[checkpoint] comparison pending", "rev-1")
        self.stop("rev-1")
        self.run_again("rev-1")
        self.assertIn(f"#{seq}", self.turn("rev-1") or "")

    def test_silence_when_the_member_is_not_certain(self) -> None:
        self.stop()
        self.ask("@impl-1 also the empty file")
        self.assertIsNone(self.turn(), "no open Run")
        self.run_again("impl-1")
        self.assertIsNotNone(self.turn())
        for changed in (
            {"session_id": "child-other"},
            {"task_id": "sa-other"},
            {"task_id": ""},
            {"session_id": "child-rev-1"},
        ):
            self.assertIsNone(self.turn(**changed), changed)
        self.lead("swarm_admin", {"action": "kill", "member": "impl-1"})
        self.assertIsNone(self.turn(), "retired")

    def test_a_closed_swarm_gets_none(self) -> None:
        self.stop()
        self.ask("@impl-1 also the empty file")
        self.run_again("impl-1")
        self.lead("swarm_admin", {"action": "close"})
        self.assertIsNone(self.turn())

    def test_another_subagent_costs_no_read_of_the_store(self) -> None:
        self.assertIsNone(self.turn(session_id="child-first", task_id="sa-first"))
        with mock.patch("swarm_board.core.db.sqlite3.connect", side_effect=AssertionError("opened")):
            self.assertIsNone(self.turn(session_id="child-elsewhere", task_id="sa-elsewhere"))

    def test_the_turn_of_a_member_leaves_the_turn_of_the_lead_alone(self) -> None:
        self.say("@coordinator a question")
        self.stop()
        (before,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
        self.ask("@impl-1 also the empty file")
        self.run_again("impl-1")
        self.assertIsNotNone(self.turn())
        (after,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
        self.assertIn("1 unread @coordinator mention(s)", before["context"])
        self.assertIn("1 unread @coordinator mention(s)", after["context"])


class TestOnePostIsNamedOnce(OpenRequestCase):
    """What the line in the middle of a turn needs, to leave out what an answer has just said."""

    def told(self, name: str = "impl-1") -> int:
        board = self.core()
        run = board.list_member_runs(self.sid, member=name)[-1]
        return board.db.read(lambda conn: told_in_answer(conn, self.sid, name, run.started_at))

    def test_the_answer_of_the_last_marked_post_of_the_run(self) -> None:
        self.assertEqual(self.told(), 0)
        self.say("still at work")
        self.assertEqual(self.told(), 0)
        seq = self.say("[checkpoint] half")["seq"]
        self.say("still at work")
        self.assertEqual(self.told(), seq)
        self.stop()
        self.run_again("impl-1")
        self.assertEqual(self.told(), 0)

    def test_an_answer_that_was_silent_told_nothing(self) -> None:
        self.say("[checkpoint] comparison pending", "rev-1")
        self.assertEqual(self.told("rev-1"), 0)


class TestCallsThatArriveInATurnOfTheLead(OpenRequestCase):
    def lead_turn(self) -> str:
        """The start of a turn of the Lead, and what the host adds to its message."""
        (result,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
        return result["context"] if result else ""

    def note(self) -> str | None:
        note: str | None = self.lead("swarm_post", {"text": "Noted."}).get("new_calls")
        return note

    def test_a_board_call_says_what_arrived_since_the_turn_began_once(self) -> None:
        self.say("@coordinator an old question")
        self.assertIn("1 unread @coordinator", self.lead_turn())
        self.assertIsNone(self.note())
        first = self.say("@coordinator which encoding?")["seq"]
        second = self.say("[done] @coordinator parser ready")["seq"]
        self.assertEqual(
            self.note(),
            f"2 posts that call you arrived since this turn began: #{first}, #{second}. "
            f"Read them with swarm_read(seqs=[{first}, {second}]).",
        )
        self.assertIsNone(self.note())
        third = self.say("@coordinator one more")["seq"]
        self.assertEqual(
            self.note(),
            f"1 post that calls you arrived since this turn began: #{third}. "
            f"Read it with swarm_read(seqs=[{third}]).",
        )

    def test_a_post_that_does_not_call_the_lead_is_no_news(self) -> None:
        self.lead_turn()
        self.say("@rev-1 have a look")
        self.assertIsNone(self.note())

    def test_a_post_that_the_lead_has_read_is_no_news(self) -> None:
        self.lead_turn()
        seq = self.say("@coordinator which encoding?")["seq"]
        self.lead("swarm_read", {"seqs": [seq]})
        self.assertIsNone(self.note())

    def test_status_and_the_other_actions_say_it(self) -> None:
        calls: list[tuple[str, dict[str, Any]]] = [
            ("swarm_admin", {"action": "status"}),
            ("swarm_admin", {"action": "status", "detail": "full"}),
            ("swarm_admin", {"action": "enlist", "members": [{"name": "impl-2", "role": "worker"}]}),
            ("swarm_read", {"action": "status"}),
        ]
        self.lead_turn()
        for tool, args in calls:
            seq = self.say("@coordinator which encoding?")["seq"]
            self.assertIn(f"swarm_read(seqs=[{seq}])", self.lead(tool, args)["new_calls"], args)
            self.assertEqual(list(json.loads(self.ctx.last_raw))[-1], "new_calls")

    def test_a_page_of_posts_names_the_next_call_already(self) -> None:
        self.lead_turn()
        first = self.say("@coordinator which encoding?")["seq"]
        second = self.say("@coordinator and which line end?")["seq"]
        page = self.lead("swarm_read", {"seqs": [first]})
        self.assertNotIn("new_calls", page)
        self.assertEqual(page["calls_you"]["seq"], second)
        self.assertNotIn("new_calls", self.lead("swarm_admin", {"action": "status"}), "the page named it")
        self.assertIsNone(self.note())

    def test_an_older_unread_call_does_not_hide_a_new_one_in_a_page(self) -> None:
        old = self.say("@coordinator which encoding?")["seq"]
        other = self.say("I go on with the tests")["seq"]
        self.lead_turn()
        self.assertNotIn("new_calls", self.lead("swarm_read", {"seqs": [other]}))
        new = self.say("@coordinator and which line end?")["seq"]
        page = self.lead("swarm_read", {"seqs": [other]})
        self.assertEqual(page["calls_you"], {"seq": old, "read": {"seqs": [old]}})
        self.assertEqual(
            page["new_calls"],
            f"1 post that calls you arrived since this turn began: #{new}. "
            f"Read it with swarm_read(seqs=[{new}]).",
        )
        self.assertEqual(list(json.loads(self.ctx.last_raw))[-1], "new_calls")
        self.assertNotIn("new_calls", self.lead("swarm_read", {"seqs": [other]}))
        self.assertIsNone(self.note())

    def test_a_page_that_names_one_new_call_names_the_others_too(self) -> None:
        self.lead_turn()
        first, second, third = (self.say(f"@coordinator question {n}")["seq"] for n in range(3))
        page = self.lead("swarm_read", {"limit": 1})
        self.assertEqual([m["seq"] for m in page["messages"]], [first])
        self.assertEqual(page["calls_you"]["seq"], second)
        self.assertIn(f"1 post that calls you arrived since this turn began: #{third}.", page["new_calls"])
        self.assertIsNone(self.note())

    def test_a_page_never_grows_past_its_limit(self) -> None:
        self.say("@coordinator which encoding?")
        long = self.say('"' * 4000)["seq"]
        self.lead_turn()
        new = self.say("@coordinator and which line end?")["seq"]
        page = self.lead("swarm_read", {"seqs": [long]})
        self.assertIn("partial", page)
        self.assertNotIn("new_calls", page)
        self.assertLessEqual(len(self.ctx.last_raw), 8_000)
        self.assertIn(f"#{new}", self.note() or "", "what was left out is said in the next call")

    def test_the_limit_of_a_page_counts_characters(self) -> None:
        self.say("@coordinator which encoding?")
        texts = [self.say("\u00e3" * 2000)["seq"] for _ in range(3)]
        self.lead_turn()
        new = self.say("@coordinator and which line end?")["seq"]
        page = self.lead("swarm_read", {"seqs": texts})
        self.assertEqual(len(page["messages"]), 3)
        self.assertIn(f"#{new}", page.get("new_calls", ""))

    def test_a_call_that_was_returned_in_part_is_not_said_again(self) -> None:
        self.lead_turn()
        seq = self.say("@coordinator " + '"' * 4000)["seq"]
        page = self.lead("swarm_read", {"seqs": [seq]})
        self.assertEqual((page["partial"]["seq"], "new_calls" in page), (seq, False))
        self.assertIsNone(self.note())

    def test_each_of_many_new_calls_is_named_once(self) -> None:
        self.lead_turn()
        seqs = [self.say(f"@coordinator question {n}")["seq"] for n in range(7)]
        first, second = self.note() or "", self.note() or ""
        self.assertIn(f"swarm_read(seqs={seqs[:5]})", first)
        self.assertIn(f"swarm_read(seqs={seqs[5:]})", second)
        self.assertIsNone(self.note())

    def test_a_name_only_in_a_verdict_line_is_no_news(self) -> None:
        self.lead_turn()
        self.say("[done] looked at it\nACCEPT @impl-1 (cc @coordinator)", "rev-1")
        self.assertIsNone(self.note())
        beside = self.say("[done] again\nACCEPT @impl-1 (cc @coordinator)\n@coordinator go on", "rev-1")[
            "seq"
        ]
        self.assertIn(f"1 post that calls you arrived since this turn began: #{beside}.", self.note() or "")

    def test_a_status_never_grows_past_its_limit(self) -> None:
        self.lead_turn()
        self.say("@coordinator which encoding?")
        with mock.patch("swarm_board.hermes.tools.ADMIN_STATUS_LIMIT_BYTES", 300):
            self.assertNotIn("new_calls", self.lead("swarm_admin", {"action": "status"}))
        self.assertIsNotNone(self.note(), "what was left out is said in the next call")

    def test_only_the_lead_and_only_after_a_known_start(self) -> None:
        self.say("@coordinator before the plugin was loaded again")
        self.ctx = FakePluginContext(db_path=self.db_path, clock=self.ctx.clock)
        register(self.ctx)
        self.assertIsNone(self.note(), "the first call of a turn whose start was not seen")
        seq = self.say("@coordinator after it")["seq"]
        self.assertNotIn("new_calls", self.say("@coordinator again", "rev-1"))
        self.assertIn(f"#{seq}", self.note() or "")

    def test_a_refused_call_says_nothing(self) -> None:
        self.lead_turn()
        self.say("@coordinator which encoding?")
        refused = self.ctx.call_as_lead(
            "swarm_post", {"text": ""}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertFalse(refused["ok"])
        self.assertNotIn("new_calls", refused)
        self.assertIsNotNone(self.note())

    def test_a_fault_costs_the_note_and_never_the_answer(self) -> None:
        self.lead_turn()
        self.say("@coordinator which encoding?")
        target = "swarm_board.hermes.open_request_notice.unread_seqs"
        with mock.patch(target, side_effect=RuntimeError("broken")):
            self.assertIsNone(self.note())
        self.assert_swallowed("broken")

    def test_no_read_moves_the_cursor(self) -> None:
        self.lead_turn()
        self.say("@coordinator which encoding?")
        self.assertIsNotNone(self.note())
        cursor = self.core().get_cursor(self.sid, "coordinator")
        assert cursor is not None
        self.assertEqual(cursor.last_read_seq, 0)


class TestBeforeTheFirstDelivery(OpenRequestCase):
    def test_the_requests_of_the_reviewer_and_of_the_lead_are_named(self) -> None:
        early = self.say("@impl-1 which file do you change?", "rev-1")["seq"]
        asked = self.ask("@impl-1 also cover the empty file")
        both = f"2 posts that call you are unread: #{early}, #{asked}."
        self.assertIn(both, " ".join(self.say("[checkpoint] half")["warnings"]))
        self.stop()
        self.run_again("impl-1")
        ids = {"session_id": "child-impl-1", "task_id": "sa-impl-1", "parent_session_id": LEAD}
        (line,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(platform="subagent", **ids))
        self.assertIn(both, line["context"] if line else "")
        self.assertIn(both, " ".join(self.say("[done] parser ready")["warnings"]))


class DeliveredCase(OpenRequestCase):
    """The worker delivered and stopped."""

    def setUp(self) -> None:
        super().setUp()
        self.say("[done] parser ready")
        self.stop()

    def row(self, detail: str = "short") -> dict[str, Any]:
        status = self.lead("swarm_admin", {"action": "status", "detail": detail})
        row: dict[str, Any] = next(m for m in status["roster"] if m["name"] == "impl-1")
        return row

    def summary(self) -> str:
        (result,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
        return result["context"] if result else ""

    def continue_call(self, numbers: str, cited: str, asks: str) -> str:
        return (
            'delegate_task(action="continue", subagent_id="sa-impl-1", '
            f'message="swarm_read(seqs=[{numbers}]); do what {asks} and cite {cited} in your next [done].")'
        )


class TestARequestAfterADelivery(DeliveredCase):
    def test_status_keeps_the_delivery_and_shows_the_request_with_the_call(self) -> None:
        before = self.row()
        self.assertNotIn("open_requests", before)
        self.assertIn("<next instruction>", before["continue"])
        first, second = self.ask("@impl-1 also the empty file"), self.ask("@impl-1 and one line")
        after = self.row()
        self.assertEqual((after["state"], after["open_requests"]), (before["state"], [first, second]))
        self.assertEqual(
            after["continue"], self.continue_call(f"{first}, {second}", f"#{first}, #{second}", "they ask")
        )
        full = self.row("full")
        self.assertEqual((full["rule"], full["open_requests"]), ("latest_post_done", [first, second]))

    def test_a_member_sees_the_numbers_and_no_call(self) -> None:
        seq = self.ask("@impl-1 also the empty file")
        status = self.member_reads({"action": "status"}, "rev-1")["status"]
        row = next(m for m in status["roster"] if m["name"] == "impl-1")
        self.assertEqual(row["open_requests"], [seq])
        self.assertNotIn("continue", row)

    def test_the_summary_of_the_lead_names_it_once(self) -> None:
        self.assertEqual(self.summary(), "")
        seq = self.ask("@impl-1 also the empty file")
        call = self.continue_call(str(seq), f"#{seq}", "it asks")
        self.assertEqual(
            self.summary(),
            f"[swarm-board] Swarm {self.sid} needs attention:\n"
            f"- Called again after its delivery; if the post asks for work: @impl-1 #{seq}: {call}",
        )
        self.assertEqual(self.summary(), "", "said once; status keeps it")
        self.assertEqual(self.row()["open_requests"], [seq])
        second = self.ask("@impl-1 and one line")
        self.assertIn(f"@impl-1 #{seq}, #{second}: ", self.summary())

    def test_a_new_run_ends_it(self) -> None:
        self.ask("@impl-1 also the empty file")
        self.run_again("impl-1")
        self.assertEqual(self.summary(), "")
        self.assertNotIn("open_requests", self.row())

    def test_a_read_ends_it(self) -> None:
        seq = self.ask("@impl-1 also the empty file")
        self.member_reads({"seqs": [seq]})
        self.assertEqual(self.summary(), "")
        self.assertNotIn("open_requests", self.row())

    def test_a_call_to_everyone_is_never_the_first_number(self) -> None:
        everyone = self.ask("@all the freeze starts at noon")
        self.assertNotIn("open_requests", self.row())
        self.assertNotIn(f"#{everyone}", self.summary())
        seq = self.ask("@impl-1 also the empty file")
        self.assertEqual(self.row()["open_requests"], [seq, everyone])
        self.assertIn(f"swarm_read(seqs=[{seq}, {everyone}])", self.row()["continue"])

    def test_what_came_before_the_delivery_or_is_no_request_does_not_count(self) -> None:
        self.run_again("impl-1")
        self.ask("@impl-1 one from before the delivery")
        self.say("[done] parser ready again")
        self.stop()
        brief = {"name": "impl-2", "role": "worker", "brief": "Take over from @impl-1."}
        self.lead("swarm_admin", {"action": "enlist", "members": [brief]})
        self.say("[done] looked at it\nACCEPT @impl-1", "rev-1")
        self.assertNotIn("open_requests", self.row())
        self.assertNotIn("Called again", self.summary())

    def test_an_unread_reject_keeps_its_own_line(self) -> None:
        self.run_again("rev-1")
        self.say("[done] looked at it\nREJECT @impl-1 ac-1\n@impl-1 add a test", "rev-1")
        summary = self.summary()
        self.assertIn("- Delivery rejected; resume with @impl-1", summary)
        self.assertNotIn("Called again", summary)

    def test_many_members_fit_and_the_rest_is_in_status(self) -> None:
        extra = [{"name": f"impl-{n}", "role": "worker"} for n in range(2, 8)]
        self.lead("swarm_admin", {"action": "enlist", "members": extra})
        names = ["impl-1", *(m["name"] for m in extra)]
        for name in names[1:]:
            self.run_again(name)
            self.say("[done] ready", name)
            self.stop(name)
        for name in names:
            self.ask(f"@{name} also the empty file")
        summary = self.summary()
        self.assertLessEqual(len(summary), 800)
        self.assertIn("- Called again after its delivery; if the post asks for work: @impl-1 #", summary)
        self.assertRegex(summary, r'; \(\+\d more, with their calls in swarm_admin\(action="status"\)\)$')
        self.assertEqual(summary.count("delegate_task("), summary.count('[done].")'), "no call is cut")

    def test_no_wording_is_cut_at_the_limit_of_the_summary(self) -> None:
        snapshot = read_snapshot(self.core().db, self.sid)
        assert snapshot is not None
        for length in range(400, 800):
            later = [LaterRequest(name, "s" * length, (7,)) for name in ("one", "two", "three")]
            with mock.patch("swarm_board.hermes.hooks.later_requests", return_value=later):
                text = lead_summary(snapshot, now=0, stall_minutes=10) or ""
            self.assertLessEqual(len(text), 800)
            self.assertIn(text.split("\n")[1], later_texts(later), length)


class TestAnAdvisoryOnAcceptedWork(DeliveredCase):
    """What a verifier writes to the producer asks for nothing once the verdicts accept the delivery."""

    ACCEPT = "[done] looked at it\nACCEPT @impl-1"

    def setUp(self) -> None:
        super().setUp()
        self.run_again("rev-1")

    def review(self, text: str, name: str = "rev-1") -> int:
        seq: int = self.say(text, name)["seq"]
        return seq

    def named(self) -> list[int]:
        """The open requests of the worker, which every form of the status gives alike."""
        found: list[int] = self.row().get("open_requests", [])
        self.assertEqual(self.row("full").get("open_requests", []), found)
        roster = self.member_reads({"action": "status"}, "rev-1")["status"]["roster"]
        self.assertEqual(next(m for m in roster if m["name"] == "impl-1").get("open_requests", []), found)
        return found

    def second_reviewer(self) -> None:
        brief = {"name": "rev-2", "role": "verifier", "brief": "Review the parser of @impl-1."}
        self.lead("swarm_admin", {"action": "enlist", "members": [brief]})
        self.run_again("rev-2")

    def warnings_of_the_next_run(self, text: str = "[checkpoint] next slice") -> str:
        """What the worker is told, first when its turn starts and then in the answer to its post."""
        self.run_again("impl-1")
        ids = {"session_id": "child-impl-1", "task_id": "sa-impl-1", "parent_session_id": LEAD}
        (line,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(platform="subagent", **ids))
        answer = " ".join(self.say(text)["warnings"])
        told = f"{line['context'] if line else ''} {answer}"
        return told.strip()

    def test_an_accept_ends_it_in_the_status_and_in_the_summary(self) -> None:
        early = self.review("@impl-1 Warning: the name is long. No fix requested.")
        self.assertEqual(self.named(), [early])
        self.review(f"{self.ACCEPT}\n@impl-1 Warning: a comment is stale.")
        self.assertEqual(self.named(), [])
        self.assertIn("<next instruction>", self.row()["continue"])
        self.assertNotIn("Called again", self.summary())

    def test_an_accept_ends_it_in_the_answers_to_the_worker(self) -> None:
        self.review("@impl-1 Warning: the name is long. No fix requested.")
        self.review(self.ACCEPT)
        self.assertEqual(self.warnings_of_the_next_run(), "")
        self.assertEqual(self.say("[done] next slice")["warnings"], [])

    def test_a_post_after_the_last_verdict_is_named(self) -> None:
        self.review("@impl-1 Warning: the name is long.")
        self.review(self.ACCEPT)
        late = self.review("@impl-1 I was wrong: the empty file fails, please fix it.")
        self.assertEqual(self.named(), [late])
        self.assertIn(f"@impl-1 #{late}: ", self.summary())
        told = self.warnings_of_the_next_run()
        self.assertEqual(told.count(f"1 post that calls you is unread: #{late}."), 2, told)

    def test_a_post_of_anyone_else_is_named(self) -> None:
        scout = {"name": "scout-1", "role": "scout"}
        self.lead("swarm_admin", {"action": "enlist", "members": [scout]})
        self.run_again("scout-1")
        asked = [self.ask("@impl-1 also the empty file"), self.review("@impl-1 which encoding?", "scout-1")]
        self.review(self.ACCEPT)
        self.assertEqual(self.named(), asked)
        self.assertIn(f"#{asked[0]}, #{asked[1]}", self.warnings_of_the_next_run())

    def test_a_rejected_delivery_keeps_it(self) -> None:
        advisory = self.review("@impl-1 Warning: the name is long.")
        reject = self.review("[done] looked at it\nREJECT @impl-1 ac-1")
        self.member_reads({"seqs": [reject]})
        self.assertEqual(self.named(), [advisory])
        self.assertIn(f"#{advisory}.", self.warnings_of_the_next_run())

    def test_a_delivery_without_a_verdict_keeps_it(self) -> None:
        advisory = self.review("@impl-1 Warning: the name is long.")
        self.assertEqual(self.named(), [advisory])
        self.assertIn(f"#{advisory}.", self.warnings_of_the_next_run())

    def test_a_missing_verdict_of_a_second_reviewer_keeps_it(self) -> None:
        self.second_reviewer()
        advisory = self.review("@impl-1 Warning: the name is long.")
        self.review(self.ACCEPT)
        self.assertEqual(self.named(), [advisory])
        self.review(self.ACCEPT, "rev-2")
        self.assertEqual(self.named(), [])

    def test_a_missing_verdict_keeps_it_in_the_answers_to_the_worker(self) -> None:
        self.second_reviewer()
        advisory = self.review("@impl-1 Warning: the name is long.")
        self.review(self.ACCEPT)
        self.assertIn(f"#{advisory}.", self.warnings_of_the_next_run())

    def test_each_delivery_has_its_own_verdicts(self) -> None:
        advisory = self.review("@impl-1 Warning: the name is long.")
        self.member_reads({"seqs": [self.review("[done] looked at it\nREJECT @impl-1 ac-1")]})
        self.run_again("impl-1")
        self.say("[done] parser ready again")
        self.stop()
        self.run_again("rev-1")
        self.review("@impl-1 Warning: a comment is stale.")
        self.review(self.ACCEPT)
        self.assertEqual(self.named(), [])
        told = self.warnings_of_the_next_run()
        self.assertEqual(told.count(f"1 post that calls you is unread: #{advisory}."), 2, told)

    def test_the_post_stays_unread_and_a_status_stores_nothing(self) -> None:
        advisory = self.review("@impl-1 Warning: the name is long.")
        self.review(self.ACCEPT)
        self.lead("swarm_read", {})
        before = self.dump()
        self.assertEqual((self.named(), self.row()["unread_mentions"]), ([], 1))
        self.assertEqual(self.dump(), before)
        self.run_again("impl-1")
        self.assertIn(advisory, [m["seq"] for m in self.member_reads()["messages"]])


class TestTheCandidateOfAStall(OpenRequestCase):
    UNPROVED = "cause not proven; read the Board and each Member's delegate_task result"

    def stall(self) -> tuple[dict[str, Any], str]:
        """The Stall in status, and the line that says why in the summary of the Lead."""
        self.ctx.clock.advance(11 * 60)
        stall = self.lead("swarm_admin", {"action": "status"})["stall"]
        read = self.member_reads({"action": "status"})
        if read["ok"]:
            self.assertEqual(read["status"]["stall"], stall)
        (result,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
        why = next(line for line in result["context"].split("\n") if line.startswith("- Why: "))
        return stall, why

    def stop_both(self) -> None:
        self.stop("impl-1")
        self.stop("rev-1")

    def test_a_delivery_that_the_lead_has_not_read(self) -> None:
        self.say("[checkpoint] first half")
        seq = self.say("[checkpoint] second half")["seq"]
        self.say("I stop here")
        self.stop_both()
        stall, why = self.stall()
        self.assertEqual(stall["reason"], "unknown")
        self.assertEqual(stall["candidate"], {"kind": "unread_delivery", "seq": seq, "member": "impl-1"})
        self.assertEqual(
            why,
            f"- Why: unknown; next: cause not proven; a candidate: the delivery #{seq} of @impl-1, "
            "which you have not read.",
        )
        self.lead("swarm_read", {})
        stall, why = self.stall()
        self.assertNotIn("candidate", stall)
        self.assertEqual(why, f"- Why: unknown; next: {self.UNPROVED}.")

    def test_a_question_that_was_read_and_not_answered(self) -> None:
        seq = self.ask("@rev-1 does the parser keep the order?")
        self.member_reads(name="rev-1")
        self.stop_both()
        stall, why = self.stall()
        self.assertEqual(stall["candidate"], {"kind": "unanswered_question", "seq": seq, "member": "rev-1"})
        self.assertEqual(
            why,
            f"- Why: unknown; next: cause not proven; a candidate: the question #{seq}, "
            "which @rev-1 has read and not answered.",
        )

    def test_a_question_to_the_lead(self) -> None:
        seq = self.say("@coordinator which encoding?")["seq"]
        self.say("I wait")
        self.lead("swarm_read", {})
        self.stop_both()
        stall, why = self.stall()
        self.assertEqual(stall["candidate"]["seq"], seq)
        self.assertTrue(why.endswith(f"the question #{seq}, which you have read and not answered."), why)
        self.ask("UTF-8")
        self.assertNotIn("candidate", self.stall()[0])

    def test_a_question_with_a_later_post_of_the_one_it_asks_is_none(self) -> None:
        self.ask("@rev-1 does the parser keep the order?")
        self.member_reads(name="rev-1")
        self.say("It does", "rev-1")
        self.lead("swarm_read", {})
        self.stop_both()
        self.assertNotIn("candidate", self.stall()[0])

    def test_a_verdict_line_asks_nobody_the_question_beside_it(self) -> None:
        for verdict in ("ACCEPT @impl-1", "ACCEPT @rev-1 (cc @impl-1)", "REJECT @impl-1 ac-1"):
            with self.subTest(verdict):
                seq = self.say(f"[done] review\n{verdict}\n@coordinator ship it?", "rev-1")["seq"]
                self.member_reads({"seqs": [seq]})
                self.lead("swarm_read", {})
                self.ask("Yes, ship it.")
                self.stop_both()
                self.assertNotIn("candidate", self.stall()[0])
                self.run_again("impl-1")
                self.run_again("rev-1")

    def test_a_name_in_a_verdict_line_and_in_the_question_is_asked(self) -> None:
        seq = self.say("[done] review\nREJECT @impl-1 ac-1\n@impl-1 where is the test?", "rev-1")["seq"]
        self.member_reads({"seqs": [seq]})
        self.lead("swarm_read", {})
        self.stop_both()
        candidate = {"kind": "unanswered_question", "seq": seq, "member": "impl-1"}
        self.assertEqual(self.stall()[0]["candidate"], candidate)

    def test_a_proved_cause_has_no_candidate(self) -> None:
        self.say("[checkpoint] half")
        self.ask("@rev-1 does the parser keep the order?")
        self.stop_both()
        stall, why = self.stall()
        self.assertEqual(stall["reason"], "ended_with_unread")
        self.assertNotIn("candidate", stall)
        self.assertNotIn("candidate", why)

    def test_the_pane_gets_the_stall_as_before(self) -> None:
        self.say("[checkpoint] half")
        self.stop_both()
        self.ctx.clock.advance(11 * 60)
        snapshot = read_snapshot(self.core().db, self.sid)
        assert snapshot is not None
        self.assertNotIn("candidate", asdict(detect_stall(snapshot, now=int(self.ctx.clock()))))
