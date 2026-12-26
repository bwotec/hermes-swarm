"""A silent Run carries its own reason, projected from stored facts, and changes nothing else."""

from __future__ import annotations

import unittest
from dataclasses import asdict, replace

from swarm_board.core.models import COORDINATOR_NAME
from swarm_board.core.projection import confirmed_running, derive_overview, detect_stall, read_snapshot
from tests.core.test_projection import _BoardCase

STALL_SECONDS = 10 * 60
CUTOFF = 15 * 60


class TestSilentRun(_BoardCase):
    member_names = ("impl-1", "impl-2")

    def state_of(self, name: str = "impl-1") -> tuple[str, str, str | None]:
        row = self.overview()[name]
        return row.rule, row.state, row.state_reason

    def tool_call(self, name: str = "impl-1") -> None:
        self.board.record_tool_activity(self.swarm.id, f"sa-{name}", f"cs-{name}")

    def test_a_run_silent_for_the_cutoff_must_act_as_a_silent_run(self) -> None:
        self.start("impl-1")
        self.clock.advance(CUTOFF - 1)
        self.assertEqual(self.state_of(), ("run_active", "working", None))
        self.clock.advance(1)
        self.assertEqual(self.state_of(), ("run_unconfirmed", "must_act", "silent_run"))

    def test_a_tool_call_one_minute_ago_is_working(self) -> None:
        self.start("impl-1")
        self.clock.advance(CUTOFF + 600)
        self.assertEqual(self.state_of()[2], "silent_run")
        self.tool_call()
        self.clock.advance(60)
        self.assertEqual(self.state_of(), ("run_active", "working", None))
        self.clock.advance(CUTOFF)
        self.assertEqual(self.state_of(), ("run_unconfirmed", "must_act", "silent_run"))

    def test_a_post_or_a_stop_ends_it(self) -> None:
        for name in ("impl-1", "impl-2"):
            self.start(name)
        self.clock.advance(CUTOFF)
        self.post("impl-1", "still here")
        self.finish("impl-2")
        self.assertEqual(self.state_of("impl-1"), ("run_active", "working", None))
        self.assertEqual(self.state_of("impl-2"), ("run_ended", "must_act", "stopped_without_done"))

    def test_status_reason_next_actor_stall_and_running_do_not_read_it(self) -> None:
        self.start("impl-1")
        self.clock.advance(CUTOFF)
        snapshot = read_snapshot(self.board.db, self.swarm.id)
        assert snapshot is not None
        now = int(self.clock())
        rows = derive_overview(snapshot, now=now)
        silent = next(r for r in rows if r.name == "impl-1")
        self.assertEqual(
            (silent.status, silent.rule, silent.reason, silent.evidence_seq, silent.next_actor),
            ("needs_attention", "run_unconfirmed", "run_unconfirmed", None, COORDINATOR_NAME),
        )
        self.assertFalse(confirmed_running(silent))
        stall = detect_stall(snapshot, now=now, overview=rows)
        self.assertEqual(
            (stall.stalled, stall.reason, stall.next_actor, stall.needs_you),
            (True, "run_unconfirmed", COORDINATOR_NAME, False),
        )
        blind = tuple(replace(r, state_reason=None) for r in rows)
        self.assertEqual(asdict(detect_stall(snapshot, now=now, overview=blind)), asdict(stall))


if __name__ == "__main__":
    unittest.main()
