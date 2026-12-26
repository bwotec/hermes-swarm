"""A verifier or scout is named by its route, and every rule still reads the role alone."""

from __future__ import annotations

import unittest
from typing import Any

from swarm_board.api.handlers import ApiContext, dispatch
from tests.core.test_job_per_route_584 import _jobs
from tests.hermes.test_enlist_thread import THREADED_PLAN, EnlistThreadCase
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase

ROUTES = ("review", "audit", "data", "code", "gardening", None)


def _member(role: str, route: str | None, **extra: Any) -> dict[str, Any]:
    return {"role": role, "brief": "Work.", **({"option": route} if route else {}), **extra}


class TestNamesOfVerifiersAndScouts(EnlistThreadCase):
    def start_and_close(self, member: dict[str, Any]) -> list[str]:
        result = self.start([member])
        self.assertTrue(self.admin({"action": "close"})["ok"])
        return self.names(result)

    def names(self, result: dict[str, Any]) -> list[str]:
        self.assertTrue(result["ok"], result)
        return [m["name"] for m in result["members"]]

    def test_an_unnamed_verifier_or_scout_gets_the_slug_of_its_route(self) -> None:
        for role in ("verifier", "scout"):
            for route, job in _jobs().items():
                with self.subTest(role=role, route=route):
                    self.assertEqual(self.start_and_close(_member(role, route)), [f"{job.lower()}-1"])
            self.assertEqual(self.start_and_close(_member(role, None)), [f"{role}-1"])

    def test_the_roles_of_one_job_share_one_counter_that_never_reuses_a_name(self) -> None:
        first = self.start([_member(role, "audit") for role in ("worker", "verifier", "scout")])
        self.assertEqual(self.names(first), ["auditor-1", "auditor-2", "auditor-3"])
        self.assertTrue(self.admin({"action": "kill", "member": "auditor-2"})["ok"])
        more = [_member("verifier", "audit"), _member("worker", "audit", name="auditor-5")]
        self.assertEqual(self.names(self.enlist(more)), ["auditor-4", "auditor-5"])


class TestRulesReadTheRole(HookTestCase):
    """The same Swarm with its verifier and scout on each route: only their names may differ."""

    def swarm(self, route: str | None) -> tuple[str, dict[str, Any]]:
        started = self.ctx.call_as_lead(
            "swarm_admin",
            {
                "action": "start",
                "title": "Roles",
                "members": [
                    {"name": "maker", "option": route or "code", "brief": "Build."},
                    _member("verifier", route, name="checker", brief="Review @maker"),
                    _member("scout", route, name="finder", brief="Look at @maker"),
                ],
            },
            session_id=LEAD,
            conversation_id=LEAD_CONV,
        )
        self.assertTrue(started["ok"], started)
        for name in ("maker", "checker", "finder"):
            self.go(started["swarm_id"], route, name)
        return str(started["swarm_id"]), started

    def go(self, swarm_id: str, route: str | None, name: str) -> None:
        goal = f"[swarm:{swarm_id} member:{name}] Go."
        self.spawn(f"sa-{route}-{name}", f"child-{route}-{name}", goal=goal)

    def say(self, route: str | None, name: str, text: str) -> dict[str, Any]:
        posted = self.post(text, f"sa-{route}-{name}", f"child-{route}-{name}")
        self.assertTrue(posted["ok"], posted)
        return posted

    def state(self, swarm_id: str, name: str) -> tuple[str, list[str]]:
        body = dispatch(ApiContext(db_path=self.db_path), "GET", f"/swarms/{swarm_id}", {}).body
        row = next(r for r in body["overview"]["members"] if r["name"] == name)
        return row["state"], row["waiting_on"]

    def close(self) -> None:
        closed = self.ctx.call_as_lead(
            "swarm_admin", {"action": "close"}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertTrue(closed["ok"], closed)

    def test_the_verifier_is_linked_to_its_producer_and_its_own_done_is_final(self) -> None:
        for route in ROUTES:
            with self.subTest(route=route):
                sid, _ = self.swarm(route)
                for name in ("maker", "checker", "finder"):
                    self.say(route, name, "[done] ready")
                # The brief of the scout names the producer too, and does not make it a judge.
                self.assertEqual(self.state(sid, "maker"), ("awaiting_verdict", ["checker"]))
                self.assertEqual(self.state(sid, "checker"), ("done", []))
                self.assertEqual(self.state(sid, "finder"), ("done", []))
                self.close()

    def test_only_the_verdict_of_the_verifier_counts(self) -> None:
        for route in ROUTES:
            with self.subTest(route=route):
                sid, _ = self.swarm(route)
                self.say(route, "maker", "[done] ready")
                reject = "[done]\nREJECT @maker ac-1."
                self.assertNotIn("reject_rounds", self.say(route, "finder", reject))
                rounds = self.say(route, "checker", reject)["reject_rounds"]
                self.assertEqual(
                    [(r["producer"], r["key"], r["count"]) for r in rounds], [("maker", "ac-1", 1)]
                )
                self.assertEqual(self.state(sid, "maker")[0], "must_act")
                self.say(route, "maker", "[done] fixed")
                self.say(route, "finder", "[done]\nACCEPT @maker")
                self.assertEqual(self.state(sid, "maker")[0], "awaiting_verdict")
                self.ctx.clock.advance(5)
                self.go(sid, route, "checker")
                self.ctx.clock.advance(5)
                self.say(route, "checker", "[done]\nACCEPT @maker")
                self.assertEqual(self.state(sid, "maker")[0], "accepted")
                self.close()

    def test_the_wave_warnings_name_producers_and_writers_by_role(self) -> None:
        for route in ROUTES:
            with self.subTest(route=route):
                _, started = self.swarm(route)
                warnings = " ".join(started["warnings"])
                self.assertIn("If you dispatch checker, maker in one delegate_task call", warnings)
                # A verifier and a scout write no code, on whatever route: one writer, no collision.
                self.assertNotIn("writer Members", warnings)
                self.close()


class TestThreadsReadTheRole(EnlistThreadCase):
    def test_a_verifier_or_scout_needs_no_thread_on_any_route(self) -> None:
        self.begin(THREADED_PLAN)
        for route in ROUTES:
            for role in ("verifier", "scout"):
                with self.subTest(route=route, role=role):
                    result = self.enlist([_member(role, route)])
                    self.assertTrue(result["ok"], result)
                    name = result["members"][0]["name"]
                    self.assertTrue(self.admin({"action": "kill", "member": name})["ok"])
        self.assertFalse(self.enlist([_member("worker", "audit")])["ok"])


if __name__ == "__main__":
    unittest.main()
