"""`stall_episode`: one opaque key per Stall episode (last activity, newest Run, reason and evidence post)."""

from __future__ import annotations

import unittest
from typing import Any
from unittest import mock

from swarm_board.api import handlers
from swarm_board.core.models import COORDINATOR_NAME

from .test_http_api import _ApiCase

STALL_SECONDS = 10 * 60


class _EpisodeCase(_ApiCase):
    def summary(self, swarm_id: str) -> dict[str, Any]:
        return next(s for s in self.get_ok("/swarms")["swarms"] if s["id"] == swarm_id)

    def episode(self, swarm_id: str) -> Any:
        """The Swarm's `stall_episode`, after checking the list and the detail agree on it."""
        listed = self.summary(swarm_id)["stall_episode"]
        detail = self.get_ok(f"/swarms/{swarm_id}")["stall_episode"]
        self.assertEqual(listed, detail, "the list and the detail carry the same key")
        return listed

    def stall(self, swarm_id: str) -> dict[str, Any]:
        stall: dict[str, Any] = self.get_ok(f"/swarms/{swarm_id}")["stall"]
        return stall


class TestStallEpisodeKey(_EpisodeCase):
    def test_a_stalled_swarm_carries_a_short_opaque_key_in_list_and_detail(self) -> None:
        swarm_id = self.seed_swarm()
        self.clock.advance(STALL_SECONDS)
        key = self.episode(swarm_id)
        self.assertIsInstance(key, str)
        self.assertTrue(0 < len(key) <= 32, key)
        self.assertNotIn(str(self.stall(swarm_id)["last_activity_at"]), key, "opaque, not the raw fields")

    def test_the_key_is_null_when_the_swarm_is_not_stalled(self) -> None:
        swarm_id = self.seed_swarm()
        self.assertFalse(self.summary(swarm_id)["stalled"])
        self.assertIsNone(self.episode(swarm_id))
        closed = self.seed_swarm("lead-2")
        self.board().close_swarm(closed)
        self.clock.advance(STALL_SECONDS)
        self.assertIsNone(self.episode(closed))

    def test_time_passing_keeps_the_key(self) -> None:
        swarm_id = self.seed_swarm()
        self.clock.advance(STALL_SECONDS)
        key = self.episode(swarm_id)
        self.clock.advance(24 * 3600)
        self.assertGreater(self.stall(swarm_id)["idle_seconds"], STALL_SECONDS)
        self.assertEqual(self.episode(swarm_id), key)

    def test_a_cursor_move_or_a_plan_change_keeps_the_key(self) -> None:
        swarm_id = self.seed_swarm()
        self.post(swarm_id, COORDINATOR_NAME, "Plan posted, nobody dispatched yet")
        self.clock.advance(STALL_SECONDS)
        key = self.episode(swarm_id)
        self.board().read_messages(swarm_id, reader="impl-2")
        cursor = self.board().get_cursor(swarm_id, "impl-2")
        self.assertEqual(cursor.last_read_seq if cursor else None, 1, "the read moved impl-2's Cursor")
        self.board().update_plan(swarm_id, {"tasks": {"impl-1": "routes, then docs"}, "threads": ["api"]})
        self.assertEqual(self.episode(swarm_id), key)

    def test_a_new_post_starts_a_new_episode(self) -> None:
        swarm_id = self.seed_swarm()
        self.clock.advance(STALL_SECONDS)
        key = self.episode(swarm_id)
        self.post(swarm_id, COORDINATOR_NAME, "Still here")
        self.assertIsNone(self.episode(swarm_id), "a post ends the Stall")
        self.clock.advance(STALL_SECONDS)
        again = self.episode(swarm_id)
        self.assertIsNotNone(again)
        self.assertNotEqual(again, key)

    def test_a_run_end_starts_a_new_episode(self) -> None:
        swarm_id = self.seed_swarm()
        self.clock.advance(STALL_SECONDS)
        key = self.episode(swarm_id)
        self.start(swarm_id, "impl-1")
        self.clock.advance(60)
        self.board().finish_member_run("cs-impl-1", end_status="interrupted")
        self.clock.advance(STALL_SECONDS)
        again = self.episode(swarm_id)
        self.assertIsNotNone(again)
        self.assertNotEqual(again, key)

    def test_a_changed_reason_starts_a_new_episode(self) -> None:
        swarm_id = self.seed_swarm()
        self.clock.advance(STALL_SECONDS)
        before = self.stall(swarm_id)
        key = self.episode(swarm_id)
        # A Run start is no activity: silent for three thresholds, the Run reads unconfirmed.
        self.start(swarm_id, "impl-1")
        self.clock.advance(3 * STALL_SECONDS)
        after = self.stall(swarm_id)
        self.assertEqual(after["last_activity_at"], before["last_activity_at"], "same last activity")
        self.assertEqual((before["reason"], after["reason"]), ("no_activity", "run_unconfirmed"))
        self.assertNotEqual(self.episode(swarm_id), key)

    def test_a_recovery_by_another_run_then_a_later_stall_starts_a_new_episode(self) -> None:
        # A Run start ends a Stall without being activity. When that Run falls silent too, the
        # later Stall has the same last activity, reason and evidence, yet it is a new episode.
        swarm_id = self.seed_swarm()
        self.start(swarm_id, "impl-1")
        self.clock.advance(3 * STALL_SECONDS + 1)
        first = self.stall(swarm_id)
        key = self.episode(swarm_id)
        self.assertEqual(first["reason"], "run_unconfirmed")
        self.start(swarm_id, "impl-2")
        self.assertIsNone(self.episode(swarm_id), "the new Run ends the Stall")
        self.clock.advance(3 * STALL_SECONDS + 1)
        later = self.stall(swarm_id)
        fields = ("reason", "last_activity_at", "evidence_seq")
        self.assertEqual([later[f] for f in fields], [first[f] for f in fields], "same tuple as before")
        again = self.episode(swarm_id)
        self.assertIsNotNone(again)
        self.assertNotEqual(again, key)


class TestStallEpisodePolling(_EpisodeCase):
    def test_the_list_token_follows_the_episode(self) -> None:
        swarm_id = self.seed_swarm()
        self.clock.advance(STALL_SECONDS)
        token = self.get_ok("/swarms")["rev"]
        self.clock.advance(3600)
        self.assertEqual(self.get_ok("/swarms", rev=token), {"rev": token, "unchanged": True})
        self.start(swarm_id, "impl-1")
        self.clock.advance(3 * STALL_SECONDS)
        changed = self.get_ok("/swarms", rev=token)
        self.assertEqual(changed["unchanged"], False)
        self.assertEqual([s["stall_episode"] for s in changed["swarms"]], [self.episode(swarm_id)])

    def test_the_list_token_changes_when_only_the_episode_does(self) -> None:
        # The Run start above also moves the Swarm rev and Member attention; here nothing but the
        # key changes, so only the episode term of the token can report it.
        self.seed_swarm()
        self.clock.advance(STALL_SECONDS)
        listed = self.get_ok("/swarms")
        token = listed["rev"]
        with mock.patch.object(handlers, "_stall_episode", return_value="0123456789abcdef"):
            changed = self.get_ok("/swarms", rev=token)
        self.assertEqual(changed["unchanged"], False)

        def rest(swarms: list[dict[str, Any]]) -> list[dict[str, Any]]:
            return [{k: v for k, v in s.items() if k != "stall_episode"} for s in swarms]

        self.assertEqual(rest(changed["swarms"]), rest(listed["swarms"]), "every other field is the same")
        self.assertEqual([s["stall_episode"] for s in changed["swarms"]], ["0123456789abcdef"])
        self.assertEqual(
            self.get_ok("/swarms", rev=token), {"rev": token, "unchanged": True}, "real key again"
        )

    def test_the_unchanged_detail_answer_carries_the_key(self) -> None:
        swarm_id = self.seed_swarm()
        full = self.get_ok(f"/swarms/{swarm_id}")
        self.assertIsNone(full["stall_episode"])
        self.clock.advance(STALL_SECONDS)
        unchanged = self.get_ok(f"/swarms/{swarm_id}", rev=str(full["rev"]), since=str(full["head_seq"]))
        self.assertEqual(unchanged["unchanged"], True)
        self.assertIsNotNone(unchanged["stall_episode"])
        self.assertEqual(unchanged["stall_episode"], self.summary(swarm_id)["stall_episode"])


if __name__ == "__main__":
    unittest.main()
