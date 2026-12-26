"""Shared job vocabulary for Members: fixture parity, route rules, role rules and slugs."""

from __future__ import annotations

import json
import unittest
from pathlib import Path
from typing import Any

from swarm_board.core.jobs import job_of_route, job_slug, member_job
from swarm_board.core.models import MEMBER_NAME_RE

FIXTURE = Path(__file__).resolve().parents[1] / "fixtures" / "member-jobs.json"
MAPPED_ROUTES = {
    "code",
    "frontend",
    "review",
    "security",
    "judge",
    "adversary",
    "qa",
    "design",
    "debug",
    "research",
    "audit",
}
ROLES = {"worker", "verifier", "scout", "coordinator"}


def _fixture() -> dict[str, Any]:
    data: dict[str, Any] = json.loads(FIXTURE.read_text(encoding="utf-8"))
    return data


class TestJobVocabularyFixture(unittest.TestCase):
    def test_fixture_covers_every_mapped_route_and_role(self) -> None:
        cases = _fixture()["cases"]
        routes = {case["route"] for case in cases}
        self.assertTrue(MAPPED_ROUTES.issubset(routes))
        self.assertIn(None, routes)
        self.assertEqual({case["role"] for case in cases}, ROLES)
        self.assertGreaterEqual(len(cases), 30)

    def test_every_fixture_row_matches_member_job_and_slug(self) -> None:
        for case in _fixture()["cases"]:
            with self.subTest(case=case["name"]):
                self.assertEqual(
                    member_job(case["role"], None, None, case["route"]),
                    case["expected_label"],
                )
                self.assertEqual(job_slug(case["expected_label"]), case["expected_slug"])
                if case["role"] == "worker" and case["route"] is not None:
                    self.assertEqual(job_of_route(case["route"]), case["expected_label"])

    def test_a_member_keeps_the_job_that_it_was_enlisted_for(self) -> None:
        for case in _fixture()["kept_jobs"]:
            with self.subTest(case=case["name"]):
                routes = (case["dispatch_option"], case["option"], case["option_hint"])
                self.assertEqual(member_job(case["role"], *routes), case["expected_label"])


class TestJobRouteRules(unittest.TestCase):
    def test_known_routes_map_to_the_shared_job_words(self) -> None:
        self.assertEqual(job_of_route("code"), "Coder")
        self.assertEqual(job_of_route("frontend"), "Frontend")
        self.assertEqual(job_of_route("review"), "Reviewer")
        self.assertEqual(job_of_route("security"), "Security")
        self.assertEqual(job_of_route("judge"), "Judge")
        self.assertEqual(job_of_route("adversary"), "Adversary")
        self.assertEqual(job_of_route("qa"), "QA")
        self.assertEqual(job_of_route("design"), "Designer")
        self.assertEqual(job_of_route("debug"), "Debugger")
        self.assertEqual(job_of_route("research"), "Researcher")
        self.assertEqual(job_of_route("audit"), "Auditor")

    def test_other_routes_keep_the_route_name_as_is(self) -> None:
        for route in ("gardening", "night-watch", "custom-route", "CamelCase"):
            self.assertEqual(job_of_route(route), route)

    def test_no_route_returns_none(self) -> None:
        self.assertIsNone(job_of_route(None))
        self.assertIsNone(job_of_route(""))
        self.assertIsNone(job_of_route("   "))


class TestMemberJobRules(unittest.TestCase):
    def test_the_job_of_the_enlist_comes_first_then_dispatch_option_then_option(self) -> None:
        self.assertEqual(member_job("worker", "code", "design", "research"), "Researcher")
        self.assertEqual(member_job("worker", "  ", "review", "code"), "Coder")
        self.assertEqual(member_job("worker", "code", "design", None), "Coder")
        self.assertEqual(member_job("worker", "  ", "review", None), "Reviewer")
        self.assertEqual(member_job("worker", None, "", "qa"), "QA")
        self.assertEqual(member_job("worker", None, None, "debug"), "Debugger")
        self.assertEqual(member_job("worker", None, None, None), "Worker")

    def test_verifier_and_scout_keep_their_role_label_only_without_a_route(self) -> None:
        for role, word in (("verifier", "Verifier"), ("scout", "Scout")):
            self.assertEqual(member_job(role, None, None, "audit"), "Auditor")
            self.assertEqual(member_job(role, None, None, "code"), "Coder")
            self.assertEqual(member_job(role, None, None, "writing"), "Writer")
            self.assertEqual(member_job(role, None, None, "gardening"), "gardening")
            for empty in (None, "", "   "):
                self.assertEqual(member_job(role, None, None, empty), word)

    def test_review_routes_name_verifier_and_scout_jobs(self) -> None:
        jobs = {"review": "Reviewer", "security": "Security", "judge": "Judge", "adversary": "Adversary"}
        for route, job in jobs.items():
            self.assertEqual(member_job("verifier", None, None, route), job)
            self.assertEqual(member_job("scout", None, None, route), job)
        self.assertEqual(member_job("verifier", None, None, "qa"), "QA")
        self.assertEqual(member_job("scout", None, None, "qa"), "QA")
        self.assertEqual(member_job("verifier", "review", "code", None), "Reviewer")

    def test_coordinator_is_always_coordinator(self) -> None:
        self.assertEqual(member_job("coordinator", "code", None, None), "Coordinator")
        self.assertEqual(member_job("coordinator", None, None, "review"), "Coordinator")
        self.assertEqual(member_job("coordinator", None, None, None), "Coordinator")

    def test_member_route_takes_the_shared_job_word_or_route_name(self) -> None:
        self.assertEqual(member_job("worker", None, None, "research"), "Researcher")
        self.assertEqual(member_job("worker", None, None, "gardening"), "gardening")
        self.assertEqual(member_job("worker", None, None, "night-watch"), "night-watch")


class TestJobSlug(unittest.TestCase):
    def test_slugs_are_lowercase_ascii_member_names(self) -> None:
        cases = [
            ("Coder", "coder"),
            ("Reviewer", "reviewer"),
            ("QA", "qa"),
            ("Designer", "designer"),
            ("Debugger", "debugger"),
            ("Researcher", "researcher"),
            ("Auditor", "auditor"),
            ("Coordinator", "coordinator"),
            ("Worker", "worker"),
            ("Verifier", "verifier"),
            ("Scout", "scout"),
            ("writing", "writing"),
        ]
        for job, expected in cases:
            with self.subTest(job=job):
                slug = job_slug(job)
                self.assertEqual(slug, expected)
                self.assertIsNotNone(MEMBER_NAME_RE.fullmatch(slug))

    def test_slug_normalizes_spacing_case_and_accents(self) -> None:
        self.assertEqual(job_slug("  QA  "), "qa")
        self.assertEqual(job_slug("Data analyst"), "data-analyst")
        self.assertEqual(job_slug("Código"), "codigo")
        self.assertIsNotNone(MEMBER_NAME_RE.fullmatch(job_slug("Código")))


if __name__ == "__main__":
    unittest.main()
