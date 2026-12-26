"""A verdict counts for the delivery that was checked, and the Lead can settle a REJECT."""

from __future__ import annotations

import sqlite3
from contextlib import closing
from typing import Any

from swarm_board.core.projection import derive_overview, read_snapshot
from swarm_board.hermes.hooks import lead_summary
from tests.hermes.test_continued_delivery_785 import ContinuedCase

AWAITING = ("awaiting_verdict", None)
ACCEPTED = ("accepted", None)
REJECTED = ("must_act", "rejected")
ACCEPT, REJECT = "[done] looked\nACCEPT @impl-1", "[done] looked\nREJECT @impl-1 ac-1"
LEAD_ACCEPT = "ACCEPT @impl-1"


class CheckedCase(ContinuedCase):
    """impl-1 produces and rev-1 checks. impl-1 has the one Plan task."""

    def setUp(self) -> None:
        super().setUp()
        self.zero = int(self.ctx.clock())
        tasks = [{"title": "Build", "owner": "impl-1"}]
        self.core().update_plan(self.sid, {"threads": [{"title": "Parser", "tasks": tasks}]})

    def enlist(self, name: str, role: str = "verifier") -> None:
        member = {"name": name, "role": role, "option": "review"}
        if role == "worker":
            member["thread"] = "Parser"
        self.lead("swarm_admin", {"action": "enlist", "members": [member]})

    def verdict(self, text: str, name: str = "rev-1") -> int:
        """The verdict of a Run that is open, which then ends."""
        seq = int(self.say(text, name)["seq"])
        self.end(name=name)
        return seq

    def review(self, text: str, name: str = "rev-1") -> int:
        self.run_again(name)
        return self.verdict(text, name)

    def redeliver(self, text: str = "[done] repaired") -> None:
        self.run_again("impl-1")
        self.deliver(text)

    def task_kinds(self) -> list[str]:
        with closing(sqlite3.connect(self.db_path)) as conn:
            found = conn.execute("SELECT kind FROM thread_events WHERE task_key != '' ORDER BY id")
            return [str(row[0]) for row in found]

    def summary(self) -> str:
        snapshot = read_snapshot(self.core().db, self.sid, include_requests=True)
        assert snapshot is not None
        return lead_summary(snapshot, now=int(self.ctx.clock()), stall_minutes=10) or ""

    def shows(
        self,
        shown: tuple[str, str | None],
        *,
        seq: int | None = None,
        waits: tuple[str, ...] = (),
        calls: bool = False,
    ) -> dict[str, Any]:
        """Twenty minutes later the pane, the status, the Plan and the summary of the Lead say the same.

        `calls` is whether the unread REJECT `seq` calls the Lead back to impl-1.
        """
        is_done = shown != REJECTED or not calls
        self.assertEqual(self.task_kinds()[-1] == "end", is_done, self.task_kinds())
        self.ctx.clock.advance(20 * 60)
        body = self.api(f"/swarms/{self.sid}")
        row: dict[str, Any] = next(r for r in body["overview"]["members"] if r["name"] == "impl-1")
        self.assertEqual((row["state"], row["state_reason"]), shown, row)
        self.assertEqual((row["verdict"]["seq"], tuple(row["waiting_on"])), (seq, waits), row)
        self.assertEqual(
            (body["stall"]["stalled"], body["stall"]["needs_you"]), (calls, calls), body["stall"]
        )
        roster = self.lead("swarm_admin", {"action": "status"})["roster"]
        (told,) = [r for r in roster if r["name"] == "impl-1"]
        self.assertEqual(told["state"], shown[0])
        summary = self.summary()
        self.assertEqual("resume with @impl-1" in summary, calls, summary)
        if calls:
            self.assertIn(f"- Delivery rejected; resume with @impl-1 #{seq}", summary)
            self.assertIn(f"delivery rejected #{seq}", summary)
            self.assertNotIn("Stopped with unread mentions", summary)
        return row


class TestTheDeliveryThatWasChecked(CheckedCase):
    def test_a_verdict_on_the_delivery_before(self) -> None:
        """The probe of the issue: A, the verifier starts, B, and then the verdict."""
        for i, text in enumerate((ACCEPT, REJECT)):
            with self.subTest(text=text):
                if i:
                    self.again()
                self.deliver("[done] A")
                self.run_again("rev-1")
                self.redeliver("[done] B")
                self.verdict(text)
                self.shows(AWAITING, waits=("rev-1",))
                seq = self.review(ACCEPT)
                self.shows(ACCEPTED, seq=seq)

    def test_a_verdict_on_the_latest_delivery(self) -> None:
        for i, (text, shown) in enumerate(((ACCEPT, ACCEPTED), (REJECT, REJECTED))):
            with self.subTest(text=text):
                if i:
                    self.again()
                self.deliver()
                self.shows(shown, seq=self.review(text), calls=shown == REJECTED)

    def test_two_verifiers_of_two_deliveries(self) -> None:
        self.enlist("rev-2")
        self.deliver("[done] A")
        self.run_again("rev-1")
        self.redeliver("[done] B")
        self.run_again("rev-2")
        self.verdict(ACCEPT, "rev-2")
        self.verdict(ACCEPT)
        row = self.shows(AWAITING, waits=("rev-1",))
        self.assertEqual(row["verdict"]["by"], ["rev-2"])
        self.shows(ACCEPTED, seq=self.review(ACCEPT))

    def test_a_verifier_that_was_retired_after_a_verdict_on_the_one_before(self) -> None:
        self.deliver("[done] A")
        self.run_again("rev-1")
        self.redeliver("[done] B")
        self.verdict(ACCEPT)
        self.core().kill_member(self.sid, "rev-1")
        self.shows(AWAITING, waits=("coordinator",))

    def test_a_verdict_in_a_run_that_is_still_open(self) -> None:
        self.deliver("[done] A")
        self.run_again("rev-1")
        self.redeliver("[done] B")
        self.say(ACCEPT, "rev-1")
        snapshot = read_snapshot(self.core().db, self.sid)
        assert snapshot is not None
        rows = {row.name: row.state for row in derive_overview(snapshot, now=int(self.ctx.clock()))}
        self.assertEqual(rows["impl-1"], "awaiting_verdict")

    def test_the_second_of_the_start(self) -> None:
        """The order is not known: a REJECT calls, and an ACCEPT accepts nothing."""
        cases = ((ACCEPT, 0, AWAITING), (ACCEPT, 1, ACCEPTED), (REJECT, 0, REJECTED), (REJECT, 1, REJECTED))
        for i, (text, gap, shown) in enumerate(cases):
            with self.subTest(text=text, gap=gap):
                if i:
                    self.again()
                self.say("[done] ready")
                self.ctx.clock.advance(gap)
                self.start_again("rev-1")
                self.end()
                self.ctx.clock.advance(5)
                seq = self.verdict(text)
                waits = ("rev-1",) if shown == AWAITING else ()
                self.shows(shown, seq=None if waits else seq, waits=waits, calls=shown == REJECTED)

    def test_two_runs_in_the_second_of_the_verdict(self) -> None:
        """The verdict can be from the older Run, which did not check B."""
        self.deliver("[done] A")
        self.run_again("rev-1")
        self.redeliver("[done] B")
        self.say(ACCEPT, "rev-1")
        self.core().finish_member_run("child-rev-1")
        self.start_again("rev-1")
        self.end(name="rev-1")
        self.shows(AWAITING, waits=("rev-1",))

    def start_again(self, name: str) -> None:
        """A new Run in this very second."""
        self.spawn(f"sa-{name}", f"child-{name}", goal=f"[swarm:{self.sid} member:{name}] Work.")


class TestASilentContinuedRun(CheckedCase):
    """The end of the Run renews the `[done]` that is there."""

    def test_when_the_check_began(self) -> None:
        for i, (began, text, shown) in enumerate(
            (
                ("before", ACCEPT, AWAITING),
                ("during", ACCEPT, AWAITING),
                ("after", ACCEPT, ACCEPTED),
                ("before", REJECT, REJECTED),
                ("during", REJECT, REJECTED),
                ("after", REJECT, REJECTED),
            )
        ):
            with self.subTest(began=began, text=text):
                if i:
                    self.again()
                self.deliver()
                if began == "before":
                    self.run_again("rev-1")
                self.run_again("impl-1")
                if began == "during":
                    self.run_again("rev-1")
                self.end()
                if began == "after":
                    self.run_again("rev-1")
                seq = self.verdict(text)
                waits = ("rev-1",) if shown == AWAITING else ()
                self.shows(shown, seq=None if waits else seq, waits=waits, calls=shown == REJECTED)

    def test_the_lead_settles_a_fix_round_that_ended_without_a_post(self) -> None:
        self.deliver()
        self.ask("REJECT @impl-1 ac-1")
        self.continued()
        self.assertEqual(self.task_kinds()[-1], "reopen")
        self.shows(ACCEPTED, seq=self.ask(LEAD_ACCEPT))

    def test_the_verdict_on_an_older_delivery_does_not_stop_the_result(self) -> None:
        self.deliver("[done] A")
        self.run_again("rev-1")
        self.redeliver("[done] B")
        self.verdict(REJECT)
        self.continued()
        self.shows(AWAITING, waits=("rev-1",))


class TestTheLeadSettles(CheckedCase):
    def test_every_older_reject(self) -> None:
        """The probe of the owner's report: two REJECTs, and then the ACCEPT of the Lead."""
        for i, by_lead in enumerate((False, True)):
            with self.subTest(by_lead=by_lead):
                if i:
                    self.again()
                self.deliver()
                self.review(REJECT)
                if by_lead:
                    self.ask("REJECT @impl-1 ac-2")
                else:
                    self.enlist("rev-2")
                    self.review(REJECT, "rev-2")
                self.shows(ACCEPTED, seq=self.ask(LEAD_ACCEPT))

    def test_also_one_that_the_member_has_read(self) -> None:
        self.say("[done] ready")
        seq = self.review(REJECT)
        self.member_reads()
        self.end()
        self.shows(REJECTED, seq=seq)
        self.shows(ACCEPTED, seq=self.ask(LEAD_ACCEPT))

    def test_a_reject_after_it_calls_again(self) -> None:
        self.deliver()
        self.review(REJECT)
        self.ask(LEAD_ACCEPT)
        seq = self.review(REJECT)
        self.shows(REJECTED, seq=seq, calls=True)
        self.shows(ACCEPTED, seq=self.ask(LEAD_ACCEPT))
        self.assertEqual(self.task_kinds(), ["start", "end", "reopen", "end", "reopen", "end"])

    def test_a_post_with_both_lines_is_a_reject(self) -> None:
        self.deliver()
        seq = self.ask("ACCEPT @impl-1\nREJECT @impl-1 ac-2")
        self.shows(REJECTED, seq=seq, calls=True)

    def test_an_accept_of_a_verifier_does_not(self) -> None:
        self.enlist("rev-2")
        self.deliver()
        seq = self.review(REJECT)
        self.review(ACCEPT, "rev-2")
        self.review(ACCEPT)
        self.shows(REJECTED, seq=seq, calls=True)

    def test_an_accept_of_a_verifier_beside_a_reject_of_another_member_does_not(self) -> None:
        self.enlist("rev-2")
        self.enlist("impl-2", "worker")
        self.deliver()
        seq = self.review(REJECT)
        self.review("[done] looked\nACCEPT @impl-1\nREJECT @impl-2 ac-1", "rev-2")
        self.assertEqual(self.task_kinds()[-1], "reopen")
        self.assertIn(f"- Delivery rejected; resume with @impl-1 #{seq}", self.summary())

    def test_the_reject_line_of_a_scout_calls_as_before(self) -> None:
        """It is no verdict, but the Member has not read it. The ACCEPT of the Lead settles it too."""
        self.enlist("look-1", "scout")
        self.deliver()
        seq = self.review("REJECT @impl-1 the file is empty", "look-1")
        self.assertIn(f"resume with @impl-1 #{seq}", self.summary())
        self.ask(LEAD_ACCEPT)
        self.assertNotIn("resume with @impl-1", self.summary())

    def test_another_linked_verifier_is_still_awaited(self) -> None:
        self.enlist("rev-2")
        self.deliver()
        self.review("[done] @impl-1 only the tests so far", "rev-2")
        self.review(REJECT)
        self.ask(LEAD_ACCEPT)
        self.shows(AWAITING, waits=("rev-2",))

    def test_a_retired_member_counts_as_delivered(self) -> None:
        for i, text in enumerate(("The rest is fine.", LEAD_ACCEPT)):
            with self.subTest(text=text):
                if i:
                    self.again()
                tasks = [{"title": "Build", "owner": ["impl-1", "rev-1"]}]
                self.core().update_plan(self.sid, {"threads": [{"title": "Parser", "tasks": tasks}]})
                self.deliver()
                self.review(REJECT)
                self.ask(text)
                self.core().kill_member(self.sid, "impl-1")
                self.assertEqual(self.task_kinds()[-1] == "end", text == LEAD_ACCEPT)

    def test_the_reject_cap_still_counts_it(self) -> None:
        for text in ("[done] A", "[done] B", "[done] C"):
            self.redeliver(text)
            self.review(REJECT)
            self.ask(LEAD_ACCEPT)
        (found,) = self.core().reject_rounds(self.sid)
        self.assertEqual((found.count, found.capped), (3, True))


class TestTheSummary(CheckedCase):
    def test_a_rejected_delivery_beside_an_unread_request(self) -> None:
        self.enlist("impl-2", "worker")
        self.run_again("impl-2")
        self.end(name="impl-2")
        other = self.ask("@impl-2 and the writer")
        self.deliver()
        seq = self.review(REJECT)
        summary = self.summary()
        self.assertIn("- Stopped with unread mentions or a rejected delivery; resume with ", summary)
        self.assertIn(f"@impl-1 #{seq} (rejected)", summary)
        self.assertIn(f"@impl-2 #{other}: ", summary)


del ContinuedCase  # its own tests run in its own file
