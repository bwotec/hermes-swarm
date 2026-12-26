"""The warnings about unfinished work beside the short status, its calls and the seats (#639, #643)."""

from __future__ import annotations

import json
import unittest
from typing import Any

from tests.hermes.fake_ctx import post_tool_call_payload
from tests.hermes.test_hooks import LEAD, LEAD_CONV
from tests.hermes.test_unfinished_work_643 import UnfinishedCase, host_worktree, one, stop_call


class TestStatusWithUnfinishedWork(UnfinishedCase):
    def row(self, name: str) -> dict[str, Any] | None:
        roster = self.admin("status")["roster"]
        return next((row for row in roster if row["name"] == name), None)

    def seats(self) -> dict[str, int]:
        return dict(self.admin("status")["seats"])

    def test_start_and_enlist_give_the_seats_and_say_that_a_worktree_is_declared(self) -> None:
        started = self.start_team(run=False)
        added = self.admin("enlist", members=[{"name": "dev-2", "workspace_policy": "worktree"}])
        for answer, name, used in ((started, "dev-1", 2), (added, "dev-2", 3)):
            with self.subTest(name=name):
                self.assertEqual(answer["seats"], {"limit": 200, "used": used, "free": 200 - used})
                notes = [note for note in answer["notes"] if note.startswith(f"Declared worktree: @{name}.")]
                self.assertEqual(len(notes), 1)

    def test_who_can_be_retired_for_a_seat_still_gets_the_warning(self) -> None:
        self.start_team()
        self.admin("enlist", members=[{"name": "scout-1", "role": "scout", "workspace_policy": "worktree"}])
        self.deliver()
        self.stop()
        self.lead_post("ACCEPT @dev-1")
        self.run_member(2, "scout-1")
        seq = self.deliver(2)
        self.stop(2)
        self.ctx.call_as_lead("swarm_read", {}, session_id=LEAD, conversation_id=LEAD_CONV)
        self.ctx.set_setting("max_live_members", 3)
        wave = {"action": "enlist", "members": [{"name": "new-1"}, {"name": "new-2"}]}
        refused = self.ctx.call_as_lead("swarm_admin", wave, session_id=LEAD, conversation_id=LEAD_CONV)
        self.assertEqual((refused["missing"], refused["can_retire"]), (2, ["dev-1", "scout-1"]))
        self.assertEqual(self.kill("dev-1"), [], "its work was accepted")
        self.assertEqual(
            self.kill("scout-1"), [one(f"Integration is unknown: @scout-1 (last delivery #{seq}).")]
        )
        self.assertEqual(self.seats(), {"limit": 3, "used": 1, "free": 2})
        self.assertEqual(self.admin("enlist", members=wave["members"])["seats"]["free"], 0)

    def test_a_retired_member_that_still_runs_has_the_same_stop_call_in_both(self) -> None:
        self.start_team()
        killed = self.admin("kill", member="dev-1")
        self.assertEqual(killed["warnings"], [one("Integration is unknown: @dev-1 (no delivery post).")])
        row = self.row("dev-1")
        assert row is not None
        self.assertEqual((row["reason"], row["stop"]), ("run_open", stop_call("sa-1")))
        self.assertEqual(killed["guidance"], row["stop"])

    def test_a_failed_member_keeps_its_continue_until_it_is_retired(self) -> None:
        self.start_team()
        self.fail_run("rate_limit")
        row = self.row("dev-1")
        assert row is not None
        self.assertIn('subagent_id="sa-1"', row["continue"])
        killed = self.admin("kill", member="dev-1")
        self.assertEqual(killed["guidance"], stop_call("sa-1"))
        self.assertEqual(len(killed["warnings"]), 2, "the resume that the host owes, then the work")
        self.assertIn(f"Stop that resume first: {stop_call('sa-1')}.", killed["warnings"][0])

    def test_one_result_of_the_host_gives_the_model_and_the_tree(self) -> None:
        self.start_team()
        seq = self.deliver()
        self.stop()
        entry = {
            "task_index": 0,
            "subagent_id": "sa-1",
            "status": "completed",
            "model": "example/model-large-1",
            "worktree": host_worktree(dirty=True, commits=2),
        }
        payload = post_tool_call_payload(
            session_id=LEAD,
            tool_name="delegate_task",
            args={"tasks": [{"goal": f"[swarm:{self.sid} member:dev-1] Work."}]},
            result=json.dumps({"results": [entry]}),
        )
        self.ctx.fire("post_tool_call", **payload)
        row = self.row("dev-1")
        assert row is not None
        self.assertEqual(row["models"], {"reported_by_host": "example/model-large-1"})
        said = f"@dev-1 (last delivery #{seq}): uncommitted files, 2 commits, a kept branch"
        self.assertEqual(self.kill(), [one(f"Hermes reported at the end of the last Run: {said}.")])

    def test_the_slash_command_has_its_status_and_the_warning_of_the_close(self) -> None:
        self.start_team()
        self.stop()
        status = self.ctx.run_command("swarm-board", "status", session_id=LEAD)
        self.assertIn("@dev-1", status)
        closed = self.ctx.run_command("swarm-board", "close", session_id=LEAD).splitlines()
        self.assertEqual(closed[-1], one("Integration is unknown: @dev-1 (no delivery post)."))


if __name__ == "__main__":
    unittest.main()
