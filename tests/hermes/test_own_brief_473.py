"""Unread Mentions exclude only the assignment delivered to the Member."""

from typing import Any

from swarm_board.core.db import SwarmDB
from swarm_board.core.projection import derive_overview, read_snapshot
from tests.hermes.fake_ctx import subagent_stop_payload
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase


class TestOwnBrief(HookTestCase):
    def lead(self, tool: str, **args: Any) -> dict[str, Any]:
        result = self.ctx.call_as_lead(tool, args, session_id=LEAD, conversation_id=LEAD_CONV)
        self.assertTrue(result["ok"], result)
        return result

    def test_done_without_read_has_no_unread_mentions(self) -> None:
        started = self.lead(
            "swarm_admin", action="start", title="Parse", members=[{"name": "ana", "brief": "Parse"}]
        )
        self.spawn("sa-0-a", "child-a", goal=started["brief_envelopes"][0]["header"])
        self.assertTrue(self.post("[done] Parsed", "sa-0-a", "child-a")["ok"])
        stop = subagent_stop_payload(
            parent_session_id=LEAD, child_session_id="child-a", child_status="completed"
        )
        self.ctx.fire("subagent_stop", **stop)
        (run,) = self.core().list_member_runs(started["swarm_id"], member="ana")
        self.assertEqual(run.end_status, "completed")
        roster = {m["name"]: m for m in self.lead("swarm_admin", action="status")["roster"]}
        self.assertEqual((run.ended_with_unread, roster["ana"]["unread_mentions"]), (False, 0))

    def test_done_with_own_brief_and_accept_needs_no_attention(self) -> None:
        started = self.lead(
            "swarm_admin", action="start", title="Parse", members=[{"name": "ana", "brief": "Parse"}]
        )
        self.spawn("sa-0-a", "child-a", goal=started["brief_envelopes"][0]["header"])
        self.assertTrue(self.post("[done] Parsed", "sa-0-a", "child-a")["ok"])
        self.ctx.fire(
            "subagent_stop", **subagent_stop_payload(parent_session_id=LEAD, child_session_id="child-a")
        )
        for text, count in (("ACCEPT", 0), ("ACCEPT @ana", 0)):
            with self.subTest(text=text):
                self.lead("swarm_post", text=text)
                snapshot = read_snapshot(self.core().db, started["swarm_id"])
                assert snapshot is not None
                rows = derive_overview(snapshot, now=int(self.ctx.clock()))
                row = next(item for item in rows if item.name == "ana")
                self.assertEqual(
                    (row.unread_mentions, row.status, row.rule), (count, "done", "latest_post_done")
                )

    def test_other_members_brief_and_later_posts_still_count(self) -> None:
        members = [{"name": "ana", "brief": "Ask @bob"}, {"name": "bob", "brief": "Review"}]
        sid = self.lead("swarm_admin", action="start", title="Review", members=members)["swarm_id"]
        self.lead("swarm_post", text="@ana handle empty input")
        self.lead("swarm_post", text="@all report back")
        snapshot = read_snapshot(SwarmDB(self.db_path), sid)
        assert snapshot is not None
        for name, first in (("bob", 1), ("ana", 3)):
            with self.subTest(member=name):
                facts = snapshot.facts[name]
                self.assertEqual((facts.unread_mentions, facts.first_unread_mention_seq), (2, first))
                self.assertEqual(self.core().count_unread_mentions(sid, name), 2)
