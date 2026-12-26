"""A Member that delivered, was continued and ended without a new post raises no false alarm."""

from __future__ import annotations

import sqlite3
from contextlib import closing
from typing import Any

from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core.projection import derive_overview, read_snapshot
from swarm_board.hermes.hooks import lead_summary
from tests.hermes.fake_ctx import subagent_stop_payload
from tests.hermes.test_end_of_run_738 import EndCase
from tests.hermes.test_hooks import LEAD
from tests.hermes.test_open_requests_640 import OpenRequestCase

ACCEPT = "Decision recorded.\nACCEPT @impl-1\nOne small test is still to add."
REQUEST = "@impl-1 one small test is still to add"
DELIVERED = ("awaiting_verdict", "latest_post_done")
LEFT_UNREAD = ("must_act", "ended_with_unread")
STOPPED = ("must_act", "run_ended")


class ContinuedCase(OpenRequestCase):
    """impl-1 works; rev-1 has delivered and stopped, so that only impl-1 can hold the Swarm."""

    def setUp(self) -> None:
        super().setUp()
        self.say("[done] nothing to review yet", "rev-1")
        self.stop("rev-1")

    def again(self) -> None:
        self.tearDown()
        self.setUp()

    def end(self, status: str = "completed", name: str = "impl-1") -> None:
        self.ctx.clock.advance(5)
        payload = subagent_stop_payload(
            parent_session_id=LEAD, child_session_id=f"child-{name}", child_status=status
        )
        self.ctx.fire("subagent_stop", **{**payload, "duration_ms": 1000})
        self.ctx.clock.advance(5)

    def deliver(self, text: str = "[done] parser ready") -> None:
        self.say(text)
        self.end()

    def continued(self, *during: str, status: str = "completed") -> list[int]:
        """A Run of impl-1 without a post of its own; the numbers of what the Lead posted while it worked."""
        self.run_again("impl-1")
        seqs = [self.ask(text) for text in during]
        self.end(status)
        return seqs

    def api(self, path: str) -> dict[str, Any]:
        context = ApiContext(db_path=self.db_path, clock=self.ctx.clock)
        return dict(dispatch(context, "GET", path, {}).body)

    def check(
        self,
        shown: tuple[str, str],
        *,
        unread: int = 0,
        calls: int | None = None,
        stalled: bool | None = None,
    ) -> dict[str, Any]:
        """Twenty minutes later the pane, the status and the summary of the Lead say the same.

        `calls` is the number of the post that calls the Lead back to impl-1. None when nothing does.
        """
        self.ctx.clock.advance(20 * 60)
        body = self.api(f"/swarms/{self.sid}")
        row: dict[str, Any] = next(r for r in body["overview"]["members"] if r["name"] == "impl-1")
        self.assertEqual((row["state"], row["rule"], row["unread_mentions"]), (*shown, unread))
        self.assertEqual(row["evidence_seq"], calls)
        (listed,) = self.api("/swarms")["swarms"]
        is_stalled = calls is not None if stalled is None else stalled
        for view in (body["stall"], listed):
            self.assertEqual((view["stalled"], view["needs_you"]), (is_stalled, calls is not None), view)
        status = self.lead("swarm_admin", {"action": "status", "detail": "full"})
        (told,) = [r for r in status["roster"] if r["name"] == "impl-1"]
        self.assertEqual((told["rule"], told["unread_mentions"]), (shown[1], unread))
        self.assertEqual((status["stalled"], told.get("evidence_seq")), (is_stalled, calls))
        snapshot = read_snapshot(self.core().db, self.sid, include_requests=True)
        assert snapshot is not None
        summary = lead_summary(snapshot, now=int(self.ctx.clock()), stall_minutes=10) or ""
        self.assertEqual("Stall" in summary, is_stalled, summary)
        self.assertEqual("resume with @impl-1" in summary, calls is not None, summary)
        if calls is not None:
            self.assertIn(f"resume with @impl-1 #{calls}", summary)
        return row


class TestTheFourCases(ContinuedCase):
    def test_each_case_of_the_issue(self) -> None:
        cases = (
            # The post of the Lead, whether it continues, what the second Run posts, and what is shown.
            ("A", ACCEPT, False, None, "accepted", 0),
            ("B", ACCEPT, True, None, "awaiting_verdict", 0),
            ("C", ACCEPT, True, "[done] test added", "awaiting_verdict", 0),
            ("D", REQUEST, True, None, "awaiting_verdict", 1),
        )
        for i, (case, text, is_continued, post, state, unread) in enumerate(cases):
            with self.subTest(case=case):
                if i:
                    self.again()
                self.deliver()
                self.ask(text)
                if is_continued:
                    self.run_again("impl-1")
                    if post is not None:
                        self.say(post)
                    self.end()
                self.check((state, "latest_post_done"), unread=unread)

    def test_the_stored_run_keeps_its_flag(self) -> None:
        """So a Run that an earlier version stored reads the same."""
        self.deliver()
        self.ask(ACCEPT)
        self.continued()
        with closing(sqlite3.connect(self.db_path)) as conn:
            found = conn.execute(
                "SELECT ended_with_unread, end_status FROM member_runs WHERE member = 'impl-1' ORDER BY id"
            )
            self.assertEqual(found.fetchall(), [(0, "completed"), (1, "completed")])
        self.check(DELIVERED)


class TestWhatStillCalls(ContinuedCase):
    def test_a_post_that_came_while_the_run_worked(self) -> None:
        """An ACCEPT counts too: it may ask for more, and the Member did not read it."""
        for i, text in enumerate((REQUEST, ACCEPT, "@all the freeze starts at noon")):
            with self.subTest(text=text):
                if i:
                    self.again()
                self.deliver()
                self.ask(ACCEPT)
                (seq,) = self.continued(text)
                self.check(LEFT_UNREAD, unread=2, calls=seq)

    def test_an_unread_reject(self) -> None:
        for i, is_late in enumerate((False, True)):
            with self.subTest(is_late=is_late):
                if i:
                    self.again()
                self.deliver()
                old = self.ask(ACCEPT)
                reject = "REJECT @impl-1 ac-1"
                self.continued(*([] if is_late else [reject]))
                if is_late:
                    seq = self.ask(reject)
                    row = self.check(LEFT_UNREAD, unread=1, calls=seq)
                    self.assertEqual((row["state_reason"], row["verdict"]["seq"]), ("rejected", seq))
                else:
                    self.check(LEFT_UNREAD, unread=2, calls=old)

    def test_a_reject_after_the_run_while_another_member_still_works(self) -> None:
        """Each Member is judged by the end of its own Run."""
        self.lead(
            "swarm_admin",
            {"action": "enlist", "members": [{"name": "impl-2", "role": "worker", "option": "code"}]},
        )
        self.run_again("impl-2")
        self.say("[done] writer ready", "impl-2")
        self.end(name="impl-2")
        self.deliver()
        self.run_again("impl-2")
        self.continued()
        seq = self.ask("REJECT @impl-1 ac-1")
        self.end(name="impl-2")
        row = self.check(LEFT_UNREAD, unread=1, calls=seq)
        self.assertEqual(row["state_reason"], "rejected")

    def test_a_fix_round_without_a_new_delivery(self) -> None:
        self.deliver()
        seq = self.ask("REJECT @impl-1 ac-1")
        self.continued()
        self.check(LEFT_UNREAD, unread=1, calls=seq)
        self.run_again("impl-1")
        self.member_reads()
        self.end()
        self.check(STOPPED, stalled=True)

    def test_a_run_that_did_not_complete(self) -> None:
        for i, status in enumerate(("failed", "interrupted", "timeout", "something new")):
            with self.subTest(status=status):
                if i:
                    self.again()
                self.deliver()
                self.ask(REQUEST)
                self.continued(status=status)
                self.ctx.clock.advance(20 * 60)
                stall = self.api(f"/swarms/{self.sid}")["stall"]
                self.assertEqual((stall["reason"], stall["needs_you"]), ("ended_with_unread", True))

    def test_a_member_that_never_delivered(self) -> None:
        for i, text in enumerate((ACCEPT, REQUEST)):
            with self.subTest(text=text):
                if i:
                    self.again()
                self.say("[checkpoint] half")
                self.end()
                seq = self.ask(text)
                self.continued()
                self.check(LEFT_UNREAD, unread=1, calls=seq)

    def test_the_second_of_the_start(self) -> None:
        """Whole seconds do not tell which of the two came first, so the post counts as later."""
        for i, (gap, shown) in enumerate(((0, LEFT_UNREAD), (1, DELIVERED))):
            with self.subTest(gap=gap):
                if i:
                    self.again()
                self.deliver()
                seq = self.ask(REQUEST)
                self.ctx.clock.advance(gap)
                self.spawn("sa-impl-1", "child-impl-1", goal=f"[swarm:{self.sid} member:impl-1] Work.")
                self.end()
                self.check(shown, unread=1, calls=None if gap else seq)


class TestTheNewRound(ContinuedCase):
    def test_a_verdict_after_the_run_is_about_its_result(self) -> None:
        self.deliver()
        self.ask(ACCEPT)
        self.continued()
        row = self.check(DELIVERED)
        self.assertEqual((row["waiting_on"], row["verdict"]["by"]), (["coordinator"], []))
        seq = self.ask("ACCEPT @impl-1")
        row = self.check(("accepted", "latest_post_done"))
        self.assertEqual(row["verdict"]["seq"], seq)

    def test_a_request_after_the_run_is_open_and_calls_nobody(self) -> None:
        self.deliver()
        old = self.ask(REQUEST)
        self.continued()
        new = self.ask("@impl-1 and the file with one line")
        self.check(DELIVERED, unread=2)
        (row,) = [
            r for r in self.lead("swarm_admin", {"action": "status"})["roster"] if r["name"] == "impl-1"
        ]
        self.assertEqual(row["open_requests"], [new])
        self.assertLess(old, new)

    def test_continued_twice(self) -> None:
        self.deliver()
        self.ask(ACCEPT)
        self.continued()
        self.ask(REQUEST)
        self.continued()
        self.check(DELIVERED, unread=1)
        (seq,) = self.continued(REQUEST)
        self.check(LEFT_UNREAD, unread=3, calls=seq)
        self.continued()
        self.check(DELIVERED, unread=2)

    def test_a_member_that_wrote_something_else_did_not_deliver(self) -> None:
        """The older post calls nobody, and the Member stopped without a delivery, as with nothing unread."""
        self.deliver()
        self.ask(ACCEPT)
        self.run_again("impl-1")
        self.say("the test needs a fixture")
        self.end()
        self.check(STOPPED, unread=1, stalled=True)
        seq = self.ask(REQUEST)
        self.check(("must_act", "stopped_with_unread_mentions"), unread=2, calls=seq)

    def test_a_verifier_and_a_scout(self) -> None:
        self.lead(
            "swarm_admin",
            {"action": "enlist", "members": [{"name": "look-1", "role": "scout", "option": "research"}]},
        )
        self.run_again("look-1")
        self.say("[done] three sources", "look-1")
        self.end(name="look-1")
        self.deliver()
        for name in ("rev-1", "look-1"):
            self.ask(f"@{name} look at the last file too")
            self.run_again(name)
            self.end(name=name)
        self.ctx.clock.advance(20 * 60)
        body = self.api(f"/swarms/{self.sid}")
        rows = {r["name"]: (r["state"], r["rule"], r["unread_mentions"]) for r in body["overview"]["members"]}
        for name in ("rev-1", "look-1"):
            self.assertEqual(rows[name], ("done", "latest_post_done", 1))
        self.assertFalse(body["stall"]["stalled"])

    def test_a_closed_swarm(self) -> None:
        self.deliver()
        self.ask(ACCEPT)
        self.continued()
        self.core().close_swarm(self.sid)
        body = self.api(f"/swarms/{self.sid}")
        (row,) = [r for r in body["overview"]["members"] if r["name"] == "impl-1"]
        self.assertEqual((row["state"], row["rule"], body["stall"]["stalled"]), (*DELIVERED, False))


class TestThePlan(ContinuedCase):
    """The states of a task and of its thread, and their times, in seconds from the start of each test."""

    def plan(self, *owners: str) -> None:
        self.zero = int(self.ctx.clock())
        task = {"title": "Build", "owner": list(owners) if len(owners) > 1 else owners[0]}
        self.core().update_plan(self.sid, {"threads": [{"title": "Parser", "tasks": [task]}]})

    def events(self) -> list[tuple[str, int]]:
        """The same for the task and for its thread."""
        with closing(sqlite3.connect(self.db_path)) as conn:
            task, thread = (
                conn.execute(f"SELECT kind, at FROM thread_events WHERE task_key {sign} '' ORDER BY id")
                for sign in ("!=", "=")
            )
            found = [(str(kind), int(at) - self.zero) for kind, at in task]
            self.assertEqual([(str(kind), int(at) - self.zero) for kind, at in thread], found)
        return found

    def owner_states(self) -> dict[str, str]:
        snapshot = read_snapshot(self.core().db, self.sid)
        assert snapshot is not None
        return {row.name: row.status for row in derive_overview(snapshot, now=int(self.ctx.clock()))}

    def test_the_end_of_the_run_ends_the_task(self) -> None:
        for i, owners in enumerate((("impl-1",), ("impl-1", "rev-1"))):
            with self.subTest(owners=owners):
                if i:
                    self.again()
                self.plan(*owners)
                self.deliver()  # its post at 0, the end of its Run at 5
                self.ask(ACCEPT)
                self.continued()  # from 15 to 25
                self.assertEqual(self.events(), [("start", 0), ("end", 0), ("reopen", 15), ("end", 25)])
                self.assertEqual(self.owner_states()["impl-1"], "done")

    def test_a_retired_member_keeps_what_it_delivered(self) -> None:
        for i, (during, status) in enumerate((((), []), ((REQUEST,), [("reopen", 15)]))):
            with self.subTest(during=during):
                if i:
                    self.again()
                self.plan("impl-1", "rev-1")
                self.deliver()
                self.ask(ACCEPT)
                self.continued(*during)
                before = self.events()
                self.core().kill_member(self.sid, "impl-1")
                self.assertEqual(self.events(), before)
                self.assertEqual(before[2:], status or [("reopen", 15), ("end", 25)])
                snapshot = read_snapshot(self.core().db, self.sid)
                assert snapshot is not None
                (row,) = [
                    r for r in derive_overview(snapshot, now=int(self.ctx.clock())) if r.name == "impl-1"
                ]
                self.assertEqual((row.state, row.verdict is not None), ("retired", not during))

    def test_a_member_that_is_retired_at_work_did_not_deliver(self) -> None:
        """Also when the Run that is open began in the second in which the one before it began and ended."""
        self.plan("impl-1", "rev-1")
        self.deliver()
        for _ in range(2):
            self.core().finish_member_run("child-impl-1")
            self.spawn("sa-impl-1", "child-impl-1", goal=f"[swarm:{self.sid} member:impl-1] Work.")
        self.core().kill_member(self.sid, "impl-1")
        snapshot = read_snapshot(self.core().db, self.sid)
        assert snapshot is not None
        self.assertIsNone(snapshot.facts["impl-1"].delivered_seq)
        ends = [("end", 0), ("reopen", 10), ("end", 10), ("reopen", 10)]
        self.assertEqual(self.events(), [("start", 0), *ends])


class TestTheEndThatTheHostConfirms(EndCase):
    """A Run ends by itself, goes on or not, and the stop of the host has the last word."""

    def setUp(self) -> None:
        super().setUp()
        tasks = [{"title": "Build", "owner": "impl-1"}]
        self.core().update_plan(self.sid, {"threads": [{"title": "Parser", "tasks": tasks}]})
        self.at(10)
        self.assertTrue(self.post("[done] parser ready", "impl", "build")["ok"])
        self.stop(20, 20)
        self.start(30)

    def look(self) -> tuple[str, str, list[tuple[str, int]]]:
        """The state and the rule of impl-1, and the times of its task from the continue on."""
        context = ApiContext(db_path=self.db_path, clock=self.ctx.clock)
        body = dispatch(context, "GET", f"/swarms/{self.sid}", {}).body
        (row,) = [r for r in body["overview"]["members"] if r["name"] == "impl-1"]
        with closing(sqlite3.connect(self.db_path)) as conn:
            found = conn.execute("SELECT kind, at FROM thread_events WHERE task_key != '' ORDER BY id")
            times = [(str(kind), int(at) - self.zero) for kind, at in found]
        self.assertEqual(times[:3], [("start", 0), ("end", 10), ("reopen", 30)])
        return row["state"], row["rule"], times[3:]

    def test_an_end_that_is_taken_back(self) -> None:
        self.end(40)
        self.assertEqual(self.look(), (*DELIVERED, [("end", 40)]))
        self.turn(41)
        self.assertEqual(self.look(), ("working", "run_active", []))
        self.end(50)
        self.stop(400, 20)
        self.assertEqual(self.look(), (*DELIVERED, [("end", 50)]))

    def test_the_host_changes_the_outcome(self) -> None:
        self.end(40)
        self.stop(400, 10, "failed")
        self.assertEqual(self.look(), (*STOPPED, [("end", 40), ("reopen", 400)]))

    def test_the_host_completes_a_run_that_looked_interrupted(self) -> None:
        self.end(40, "interrupted")
        self.assertEqual(self.look(), (*STOPPED, []))
        self.stop(400, 10)
        self.assertEqual(self.look(), (*DELIVERED, [("end", 400)]))
