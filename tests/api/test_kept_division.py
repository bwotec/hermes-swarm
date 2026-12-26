"""A kept Swarm follows a producer through the whole loop with its checkers, and all readers agree."""

from __future__ import annotations

import json
import unittest
from collections.abc import Callable
from typing import Any
from unittest import mock

from swarm_board.api import handlers
from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core.kept_reads import KeptReads
from tests.hermes.fake_ctx import on_tool_start_payload, write_live_actions
from tests.hermes.test_division import DividedCase, checker, member
from tests.hermes.test_pane_news import finish

ACCEPT, REJECT = "ACCEPT @coder", "REJECT @coder tests"


class KeptCase(DividedCase):
    def setUp(self) -> None:
        super().setUp()
        self.kept = KeptReads(limit=50, swarms=50)

    def answers(self, kept: KeptReads) -> dict[str, Any]:
        """The list and the open Swarm, as a pane reads them in one round."""
        ctx = ApiContext(db_path=self.db_path, config_reader=lambda: self.ctx.config, clock=self.ctx.clock)
        found = {}
        with mock.patch.object(handlers, "_KEPT", kept):
            for path in (f"/swarms/{self.sid}", "/swarms"):
                response = dispatch(ctx, "GET", path, {})
                self.assertEqual(response.status, 200, response.body)
                found[path] = json.loads(json.dumps(response.body))
        return found

    def poll(self) -> dict[str, Any]:
        """The open Swarm of a pane that polls. It is what a pane that never polled before reads."""
        kept = self.answers(self.kept)
        self.assertEqual(kept, self.answers(KeptReads(limit=0)))
        found: dict[str, Any] = kept[f"/swarms/{self.sid}"]
        return found


class TestAKeptDivision(KeptCase):
    def look(self) -> tuple[Any, ...]:
        """The producer, its checkers with who leads them, and who acts, equal in the pane and in `status`."""
        detail = self.poll()
        rows = {row["name"]: row for row in detail["overview"]["members"]}
        status = {row["name"]: row for row in self.admin("status")["roster"]}
        led = {m["name"]: m["manager"] for m in detail["members"] if m.get("manager")}
        self.assertEqual(led, self.managers())
        for name, row in rows.items():
            if name in status:
                self.assertEqual((name, status[name]["state"]), (name, row["state"]))
        states = {name: row["state"] for name, row in rows.items() if name.startswith("rev-")}
        return rows["coder"]["state"], rows["coder"].get("waiting_on", []), states, set(led)

    def end(self) -> None:
        self.ctx.clock.advance(10)
        self.lane()
        self.stop("coder")

    def go_on(self) -> None:
        self.ctx.clock.advance(10)
        self.start("coder")

    def test_each_step_of_the_loop_is_seen(self) -> None:
        paths = {"workspace_policy": "paths"}
        self.begin(member("coder", **paths, owned_paths=["src"]), checker("rev-1"), checker("rev-2"))
        both = {"rev-1", "rev-2"}
        all_three = {*both, "rev-3"}
        queued, done = {"rev-1": "queued", "rev-2": "queued"}, {"rev-1": "done", "rev-2": "done"}
        late = {**done, "rev-3": "queued"}
        fourth = {**done, "rev-3": "done", "rev-4": "queued"}
        steps: tuple[tuple[str, Callable[[], object], tuple[Any, ...]], ...] = (
            ("the start", lambda: self.start("coder"), ("working", [], queued, both)),
            (
                "a delivery",
                lambda: self.post("coder", "[done] revision 1a"),
                ("awaiting_verdict", ["rev-1", "rev-2"], queued, both),
            ),
            (
                "a rejection",
                lambda: self.check("rev-1", REJECT),
                ("must_act", [], {**done, "rev-2": "queued"}, both),
            ),
            ("the other verdict", lambda: self.check("rev-2", ACCEPT), ("must_act", [], done, both)),
            (
                "a repair",
                lambda: self.post("coder", "[done] revision 2b"),
                ("awaiting_verdict", ["rev-1", "rev-2"], done, both),
            ),
            (
                "a second check",
                lambda: self.check("rev-1", ACCEPT),
                ("awaiting_verdict", ["rev-2"], done, both),
            ),
            ("an early end", self.end, ("awaiting_verdict", ["rev-2"], done, both)),
            ("the Lead continues it", self.go_on, ("working", [], done, both)),
            ("the last check", lambda: self.check("rev-2", ACCEPT), ("working", [], done, both)),
            ("the end", self.end, ("accepted", [], done, both)),
            (
                "a later checker",
                lambda: self.enlist(checker("rev-3")),
                ("awaiting_verdict", ["rev-3"], late, all_three),
            ),
            ("another continue", self.go_on, ("working", [], late, all_three)),
            (
                "its check",
                lambda: self.check("rev-3", ACCEPT),
                ("working", [], {**done, "rev-3": "done"}, all_three),
            ),
            ("another end", self.end, ("accepted", [], {**done, "rev-3": "done"}, all_three)),
            (
                "one more checker",
                lambda: self.enlist(checker("rev-4")),
                ("awaiting_verdict", ["rev-4"], fourth, {*all_three, "rev-4"}),
            ),
            (
                "a second writer",
                lambda: self.enlist(member("docs", **paths, owned_paths=["docs"])),
                ("awaiting_verdict", ["rev-4"], fourth, all_three),
            ),
        )
        for step, act, expected in steps:
            with self.subTest(step):
                self.poll()
                self.ctx.clock.advance(5)
                act()
                self.assertEqual(self.look(), expected)

    def test_a_producer_that_waits_long_for_its_checker_is_not_silent(self) -> None:
        self.begin(member("coder"), checker("rev-1"))
        self.start("coder")
        self.poll()
        self.ctx.clock.advance(5)
        self.start("rev-1", by="coder", role="leaf")
        for _ in range(3):
            self.poll()
            self.ctx.clock.advance(14 * 60)
            self.post("rev-1", "[checkpoint] still at it")
        rows = {row["name"]: row["rule"] for row in self.poll()["overview"]["members"]}
        self.assertEqual((rows["coder"], rows["rev-1"]), ("run_active", "run_active"))

    def test_checkers_that_go_back_with_the_start_of_their_producer_are_seen(self) -> None:
        """Hermes built it without the tool that starts others."""
        self.begin(member("coder"), checker("rev-1"))
        self.poll()
        self.start("coder", role="leaf")
        self.assertEqual([m["name"] for m in self.poll()["members"] if m.get("manager")], [])


class TestTheLiveAction(KeptCase):
    def test_a_checker_that_its_producer_started_shows_what_it_does(self) -> None:
        write_live_actions(self)
        self.addCleanup(finish)
        self.begin(member("coder"), checker("rev-1"))
        self.start("coder")
        self.post("coder", "[done] revision 1a")
        self.start("rev-1", by="coder", role="leaf")
        self.poll()
        for name, tool in (("coder", "delegate_task"), ("rev-1", "terminal")):
            self.ctx.fire(
                "on_tool_start",
                **on_tool_start_payload(
                    session_id=f"cs-{name}", tool_name=tool, task_id=f"sa-{name}", tool_call_id=f"call-{name}"
                ),
            )
        self.assertEqual(
            self.live(), {"rev-1": "run"}, "one that has delivered shows none, as without checkers"
        )
        self.stop("rev-1", by="coder")
        self.assertEqual(self.live(), {})

    def live(self) -> dict[str, str]:
        finish()
        return {name: said["running"]["kind"] for name, said in self.poll().get("live_actions", {}).items()}


if __name__ == "__main__":
    unittest.main()
