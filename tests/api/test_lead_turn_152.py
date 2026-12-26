"""#152: HTTP API exposes stall.lead_turn_at, clears needs_you, and the list token follows needs_you."""

from __future__ import annotations

import unittest
from typing import Any

from swarm_board.core.models import COORDINATOR_NAME
from tests.api.test_http_api import _ApiCase

STALL_SECONDS = 10 * 60


class TestLeadTurnApi(_ApiCase):
    def summary(self, swarm_id: str) -> dict[str, Any]:
        return next(s for s in self.get_ok("/swarms")["swarms"] if s["id"] == swarm_id)

    def detail(self, swarm_id: str, **query: str) -> dict[str, Any]:
        return self.get_ok(f"/swarms/{swarm_id}", **query)

    def test_stall_lead_turn_at_clears_needs_you_and_the_list_token_follows_needs_you(self) -> None:
        swarm_id = self.seed_swarm()
        fresh = self.detail(swarm_id)
        self.assertEqual((fresh["stall"]["stalled"], fresh["stall"]["lead_turn_at"]), (False, None))

        self.clock.advance(STALL_SECONDS)
        initial = self.detail(swarm_id)
        self.assertEqual(
            (initial["stall"]["stalled"], initial["stall"]["needs_you"], initial["stall"]["lead_turn_at"]),
            (True, True, None),
        )
        listed = self.get_ok("/swarms")
        token_true = listed["rev"]
        self.assertEqual(self.summary(swarm_id)["needs_you"], True)
        observed = int(initial["stall"]["last_activity_at"])
        turned_at = int(self.clock())
        self.assertTrue(
            self.board().record_lead_turn(
                swarm_id,
                lead_session_id="lead-1",
                observed_activity_at=observed,
                threshold_seconds=STALL_SECONDS,
            )
        )

        after = self.detail(swarm_id)
        self.assertEqual(
            (after["stall"]["stalled"], after["stall"]["needs_you"], after["stall"]["lead_turn_at"]),
            (True, False, turned_at),
        )
        self.assertEqual(
            (after["stall"]["reason"], after["stall"]["next_actor"]), ("no_activity", COORDINATOR_NAME)
        )
        changed = self.get_ok("/swarms", rev=token_true)
        self.assertEqual(changed["unchanged"], False)
        self.assertNotEqual(changed["rev"], token_true)
        token_false = changed["rev"]
        self.assertEqual(changed["swarms"][0]["needs_you"], False)

        unchanged = self.detail(swarm_id, rev=str(after["rev"]))
        self.assertEqual(
            (unchanged["unchanged"], unchanged["stall"]["needs_you"], unchanged["stall"]["lead_turn_at"]),
            (True, False, turned_at),
        )

        before_rearm = self.board().get_swarm(swarm_id)
        assert before_rearm is not None
        self.clock.advance(STALL_SECONDS)
        returned = self.detail(swarm_id)
        self.assertEqual(
            (returned["stall"]["stalled"], returned["stall"]["needs_you"], returned["stall"]["lead_turn_at"]),
            (True, True, turned_at),
        )
        relisted = self.get_ok("/swarms", rev=token_false)
        self.assertEqual(relisted["unchanged"], False)
        self.assertNotEqual(relisted["rev"], token_false)
        self.assertEqual(relisted["swarms"][0]["needs_you"], True)
        after_rearm = self.board().get_swarm(swarm_id)
        assert after_rearm is not None
        self.assertEqual(after_rearm.rev, before_rearm.rev)


if __name__ == "__main__":
    unittest.main()
