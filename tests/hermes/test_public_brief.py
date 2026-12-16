"""Adapter-seam tests for public Member briefs on start/enlist and the detail route."""

from __future__ import annotations

import unittest
from pathlib import Path

from swarm_board.api.handlers import ApiContext, dispatch
from tests.hermes.fake_ctx import subagent_start_payload
from tests.hermes.test_tools import LEAD, LEAD_CONV, AdminTestCase, SwarmTestCase

SKILL = Path(__file__).resolve().parents[2] / "skills" / "coordinator" / "SKILL.md"


class TestPublicBriefStart(AdminTestCase):
    def spawn(self, goal: str) -> None:
        payload = subagent_start_payload(
            parent_session_id=LEAD, child_subagent_id="sa-0-impl", child_session_id="c-1", child_goal=goal
        )
        self.ctx.fire("subagent_start", **payload)

    def test_start_returns_brief_seq_and_cites_it(self) -> None:
        brief = "Own parser.py; run unittest."
        started = self.start([{"name": "impl-1", "brief": brief}])
        env = started["brief_envelopes"][0]
        self.assertEqual(env.get("brief_seq"), 1)
        self.assertTrue(env["header"].startswith(f"[swarm:{started['swarm_id']} member:impl-1]"))
        self.assertIn("Your assignment is public on the Board as brief #1.", env["header"])
        self.spawn(env["header"])
        read = self.ctx.call_as_child(
            "swarm_read", {}, session_id="c-1", conversation_id=LEAD_CONV, task_id="sa-0-impl"
        )
        got = [(m["seq"], m["kind"], m["author"], m["text"]) for m in read["messages"]]
        self.assertEqual(got, [(1, "brief", "coordinator", brief)])

    def test_brief_follows_the_post_text_rule(self) -> None:
        for label, bad in (("over_4096", "é" * 2048 + "a"), ("blank", "   "), ("non_str", 123)):
            with self.subTest(case=label):
                args = {"action": "start", "title": "t", "members": [{"name": "impl-1", "brief": bad}]}
                res = self.admin(args, session_id=f"lead-{label}")
                self.assertEqual(res.get("error"), "validation_error", res)
                self.assertIn("impl-1", res.get("message", ""))
        ok = self.start([{"name": "impl-1", "brief": "é" * 2048}])
        self.assertEqual((ok["ok"], ok["brief_envelopes"][0].get("brief_seq")), (True, 1))

    def test_invalid_brief_on_start_writes_nothing(self) -> None:
        bad = self.start([{"name": "impl-1", "brief": "Own."}, {"name": "impl-2", "brief": "a" * 4097}])
        self.assertEqual(bad.get("error"), "validation_error", bad)
        self.assertEqual(self.admin({"action": "status"}).get("error"), "not_found")
        listed = dispatch(ApiContext(db_path=self.ctx.db_path), "GET", "/swarms", {})
        self.assertEqual((listed.status, listed.body["swarms"]), (200, []))
        good = self.start([{"name": "impl-1", "brief": "Own."}])
        self.assertEqual((good["ok"], good["brief_envelopes"][0].get("brief_seq")), (True, 1))

    def test_member_without_brief_gets_the_warning(self) -> None:
        w1 = [
            {"name": "scout-1", "role": "scout", "brief": None},
            {"name": "rev-1", "role": "verifier", "brief": "Review impl-1."},
            {"name": "impl-1", "role": "worker"},
        ]
        started = self.admin({"action": "start", "title": "Ship #6", "members": w1})
        self.ctx.set_delegation(independent_completions=True)
        w2 = [
            {"name": "impl-2", "role": "worker"},
            {"name": "scout-2", "role": "scout", "brief": "Check edge cases."},
            {"name": "rev-2", "role": "verifier"},
        ]
        enlisted = self.admin({"action": "enlist", "members": w2})
        for res, wave_key, unbriefed in (
            (started, "independent_completions", ("scout-1", "impl-1")),
            (enlisted, "worktree_isolation", ("impl-2", "rev-2")),
        ):
            self.assertIn(wave_key, res["warnings"][0])
            want = [f"@{n} has no public brief; the Board will not show its assignment" for n in unbriefed]
            self.assertEqual(res["warnings"][1:], want)
            envs = {e["member"]: e for e in res["brief_envelopes"]}
            for n in unbriefed:
                self.assertEqual(("brief_seq" in envs[n], envs[n].get("brief_seq")), (True, None))
                self.assertNotIn("brief #", envs[n]["header"])

    def test_detail_route_serves_the_brief_post(self) -> None:
        brief = "Own parser.py and its tests."
        sid = self.start([{"name": "impl-1", "brief": brief}])["swarm_id"]
        res = dispatch(ApiContext(db_path=self.ctx.db_path), "GET", f"/swarms/{sid}", {})
        self.assertEqual((res.status, len(res.body["messages"])), (200, 1))
        m = res.body["messages"][0]
        self.assertEqual((m["seq"], m["kind"], m["author"], m["text"]), (1, "brief", "coordinator", brief))
        self.assertIn("impl-1", m["mentions"])
        self.assertEqual({r["name"]: r["brief_seq"] for r in res.body["members"]}["impl-1"], 1)

    def test_plugin_writes_no_brief_on_its_own(self) -> None:
        started = self.start(
            [{"name": "impl-1"}], goal="Top goal", plan={"goal": "Top goal", "threads": [{"title": "core"}]}
        )
        self.spawn(f"{started['brief_envelopes'][0]['header']}\nPrivate extra instructions.")
        read = self.ctx.call_as_lead("swarm_read", {}, session_id=LEAD, conversation_id=LEAD_CONV)
        self.assertEqual(read["messages"], [])


class TestPublicBriefEnlist(SwarmTestCase):
    def test_enlist_with_brief_continues_the_sequence(self) -> None:
        self.ctx.call_as_lead("swarm_post", {"text": "one"}, session_id=LEAD, conversation_id=LEAD_CONV)
        p2 = self.ctx.call_as_lead("swarm_post", {"text": "two"}, session_id=LEAD, conversation_id=LEAD_CONV)
        brief = "Verify parser from @impl-1."
        member = {"name": "rev-2", "role": "verifier", "brief": brief}
        res = self.admin({"action": "enlist", "members": [member]})
        env = res["brief_envelopes"][0]
        self.assertEqual((env.get("brief_seq"), res["rev"]), (3, p2["rev"] + 1))
        self.assertIn("Your assignment is public on the Board as brief #3.", env["header"])
        read = self.ctx.call_as_lead("swarm_read", {"seqs": [3]}, session_id=LEAD, conversation_id=LEAD_CONV)
        got = [(m["seq"], m["kind"], m["author"], m["mentions"], m["text"]) for m in read["messages"]]
        self.assertEqual(got, [(3, "brief", "coordinator", ["rev-2", "impl-1"], brief)])


class TestCoordinatorBriefSkill(unittest.TestCase):
    def test_start_section_explains_the_brief(self) -> None:
        raw = SKILL.read_text("utf-8").split("## Start: one call, then one dispatch\n", 1)[1]
        section = raw.split("\n## ", 1)[0]
        step1 = section.split("\n2. ", 1)[0]
        low = step1.lower()
        self.assertRegex(step1, r"\{[^{}]*\bname\b[^{}]*\bbrief\b[^{}]*\}")
        self.assertRegex(low, r"step\s+4")
        self.assertIn("contract", low)
        self.assertRegex(low, r"plugin[^.\n]*post|post[^.\n]*board|board[^.\n]*post")
        self.assertRegex(low, r"header[^.\n]*(?:cit|brief #)|cit\w*[^.\n]*header")
        later = next((line for line in section.splitlines() if line.startswith("Later Waves:")), "")
        self.assertIn("brief", later.lower())
