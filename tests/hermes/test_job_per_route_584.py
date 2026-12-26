"""A job word never decides a role: dispatch suggestions and verdicts under one job per route."""

from __future__ import annotations

import json
import unittest
from pathlib import Path
from typing import Any

from tests.core.test_job_per_route_584 import REVIEW_ROUTES, ROUTES
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase

REPO = Path(__file__).resolve().parents[2]


def _section(path: str, heading: str, level: str) -> str:
    """The body of one heading, up to the next heading of the same level or above."""
    body = (REPO / path).read_text(encoding="utf-8").split(f"\n{level} {heading}\n")[1]
    return body.split(f"\n{level} ")[0].split("\n## ")[0]


class TestJobTexts(unittest.TestCase):
    def test_the_coordinator_skill_names_the_job_of_a_route(self) -> None:
        self.assertIn(
            "Automatic names follow the job even for verifiers and scouts: `frontend-1` on `frontend`, "
            "`auditor-1` on `audit`. Only `role` determines who gives a verdict.",
            _section("skills/coordinator/SKILL.md", "Start: one call, then one dispatch", "##"),
        )

    def test_the_glossary_and_the_operations_guide_state_the_rule(self) -> None:
        job = _section("GLOSSARY.md", "Job", "###")
        guide = _section("docs/operations.md", "Jobs and Member names", "##")
        for text in (job, guide):
            self.assertRegex(text, rf"(?i)each of the {len(ROUTES)} routes in the plugin's table has a Job")
            self.assertRegex(text, r"(?i)\ba `verifier` or `scout` gets its Job like a `worker`[:,]")
        self.assertIn("`advisor` is Advisor, `observer` is Observer", guide)
        self.assertIn("From the 19th Job on, the last cell groups the rest.", guide)
        self.assertIn("one cell per Job around the Lead", _section("GLOSSARY.md", "Graph", "###"))


class TestRolesDoNotFollowJobWords(HookTestCase):
    def suggested(self, tasks: list[dict[str, str]]) -> list[dict[str, Any]]:
        payload = {"session_id": LEAD, "tool_name": "delegate_task", "args": {"tasks": tasks}}
        (result,) = self.ctx.fire("pre_tool_call", **payload)
        line = result["message"].split('swarm_admin(action="enlist", members=')[1].splitlines()[0]
        members: list[dict[str, Any]] = json.loads(line[:-1])
        return members

    def test_only_a_review_route_is_suggested_as_a_verifier(self) -> None:
        self.start_swarm()
        members = self.suggested([{"goal": "Work.", "option": route} for route in ROUTES])
        self.assertEqual({m["option"] for m in members if m["role"] == "verifier"}, REVIEW_ROUTES)
        self.assertEqual({m["role"] for m in members}, {"verifier", "worker"})
        self.assertEqual({m["role"] for m in members if m["option"] in ("advisor", "observer")}, {"worker"})
        names = {m["option"]: m["name"] for m in members}
        self.assertEqual(names["security"], "security-1")
        self.assertEqual(names["adversary"], "adversary-1")
        self.assertEqual(names["frontend"], "frontend-1")

    def test_a_reject_counts_by_role_whatever_the_job(self) -> None:
        started = self.ctx.call_as_lead(
            "swarm_admin",
            {
                "action": "start",
                "title": "Verdicts",
                "members": [
                    {"option": "frontend", "brief": "Build."},
                    {"role": "verifier", "option": "adversary", "brief": "Review @frontend-1"},
                    {"role": "worker", "option": "judge", "brief": "Compare."},
                    {"option": "advisor", "brief": "Advise."},
                    {"option": "observer", "brief": "Watch."},
                ],
            },
            session_id=LEAD,
            conversation_id=LEAD_CONV,
        )
        self.assertTrue(started["ok"], started)
        workers = ("judge-1", "advisor-1", "observer-1")
        self.assertEqual([m["name"] for m in started["members"]], ["frontend-1", "adversary-1", *workers])
        for name in ("adversary-1", *workers):
            goal = f"[swarm:{started['swarm_id']} member:{name}] Go."
            self.spawn(f"sa-{name}", f"child-{name}", goal=goal)
        reject = "[done] @coordinator\nREJECT @frontend-1 ac-1."
        for name in workers:
            by_worker = self.post(reject, f"sa-{name}", f"child-{name}")
            self.assertTrue(by_worker["ok"], by_worker)
            self.assertNotIn("reject_rounds", by_worker)
        by_verifier = self.post(reject, "sa-adversary-1", "child-adversary-1")
        self.assertEqual(
            [(r["producer"], r["key"], r["count"]) for r in by_verifier["reject_rounds"]],
            [("frontend-1", "ac-1", 1)],
        )


if __name__ == "__main__":
    unittest.main()
