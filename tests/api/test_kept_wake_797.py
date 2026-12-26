"""The note of a wake is in the record of the Lead: no answer has it, and no kept Swarm is derived for it."""

from __future__ import annotations

import json
import unittest

from swarm_board.core.lead_wake import claim_wake, release_wake

from .test_changed_only_786 import _ManySwarms, derived


class TestTheNoteOfAWake(_ManySwarms):
    def setUp(self) -> None:
        super().setUp()
        self.story.start("impl-1")
        self.story.lead("working")
        self.story.wait(5)
        self.story.lead("idle")
        self.story.post("impl-1", "[blocked] No key.")

    def claim(self) -> int:
        db, sid = self.story.board.db, self.story.sid
        seq: int = self.get(self.detail)["head_seq"]
        self.assertTrue(db.write_transaction(lambda conn: claim_wake(conn, sid, seq, "lead-1", None)))
        return seq

    def stored(self) -> str:
        sql = "SELECT detail_redacted_json FROM audit_events WHERE swarm_id = ? AND action = 'lead_activity'"
        return str(self.story.board.db.read(lambda conn: conn.execute(sql, (self.story.sid,)).fetchone()[0]))

    def test_no_kept_swarm_is_derived_for_it(self) -> None:
        self.poll_both()
        db, sid = self.story.board.db, self.story.sid
        with derived() as swarm_ids:
            seq = self.claim()
            self.poll_both()
            db.write_transaction(lambda conn: release_wake(conn, sid, seq))
            self.poll_both()
        self.assertIn("woken_to", self.stored())
        self.assertEqual(swarm_ids, [])
        self.assert_true_answers()

    def test_the_next_turn_of_the_lead_is_still_seen(self) -> None:
        self.claim()
        self.poll_both()
        self.story.wait(5)
        with derived() as swarm_ids:
            self.story.lead("working")
            self.poll_both()
        self.assertEqual(swarm_ids, [self.story.sid])
        self.assertEqual(self.assert_true_answers()[self.detail]["lead_activity"]["state"], "working")

    def test_no_answer_of_the_pane_has_it(self) -> None:
        def answers() -> list[object]:
            history = self.story.board.list_audit_events(swarm_id=self.story.sid)
            polls = ("/swarms", self.detail, f"{self.detail}/decisions")
            return [[event.action for event in history], *(self.fresh(path) for path in polls)]

        before = answers()
        self.claim()
        self.assertIn("woken", self.stored())
        after = answers()
        self.assertEqual(after, before)
        self.assertNotIn("woken", json.dumps(after))
        self.assertNotIn("lead_activity", json.dumps(after[0]))


if __name__ == "__main__":
    unittest.main()
