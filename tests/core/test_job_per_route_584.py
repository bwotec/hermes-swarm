"""Every route of the job table names its own job: words, slugs, generated names and stored rosters."""

from __future__ import annotations

import json
import re
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

from swarm_board.core.board import JobNamedMember, SwarmBoard
from swarm_board.core.jobs import _ROUTE_LABELS, job_of_route, job_slug, member_job, next_member_name
from swarm_board.core.models import MemberSpec, SwarmSpec, validate_member_name

FIXTURE = Path(__file__).resolve().parents[1] / "fixtures" / "member-jobs.json"
PANE = Path(__file__).resolve().parents[2] / "desktop" / "plugin.js"
ROUTES = (
    *("code", "frontend", "review", "adversary", "judge", "security", "qa", "design", "debug", "research"),
    *("audit", "plan", "writing", "translate", "summarize", "extract", "classify", "convert", "data"),
    *("inventory", "ops", "reverse", "media", "browser", "chore", "swarm", "orchestrate", "simplify"),
    *("advisor", "observer", "general"),
)
REVIEW_ROUTES = {"review", "security", "judge", "adversary", "qa"}
ROLE_WORDS = {"coordinator": "Coordinator", "worker": "Worker", "verifier": "Verifier", "scout": "Scout"}


def _jobs() -> dict[str, str]:
    """Route -> job word, from the worker rows of the fixture both sides read."""
    cases = json.loads(FIXTURE.read_text(encoding="utf-8"))["cases"]
    return {c["route"]: c["expected_label"] for c in cases if c["role"] == "worker" and c["route"] in ROUTES}


class TestOneJobPerRoute(unittest.TestCase):
    def test_the_31_routes_have_31_jobs_and_none_is_a_role_word(self) -> None:
        self.assertEqual(len(set(ROUTES)), 31)
        words = [job_of_route(route) for route in ROUTES]
        self.assertEqual(len(set(words)), 31, words)
        self.assertEqual(set(words) & set(ROLE_WORDS.values()), set())
        self.assertEqual(dict(zip(ROUTES, words, strict=True)), _jobs())

    def test_the_engine_table_holds_exactly_the_routes_of_the_fixture(self) -> None:
        # An unknown route keeps its own name, so a worker row with another word is a row of the table.
        cases = json.loads(FIXTURE.read_text(encoding="utf-8"))["cases"]
        known = {
            c["route"].strip(): c["expected_label"]
            for c in cases
            if c["role"] == "worker" and c["route"] is not None and c["expected_label"] != c["route"]
        }
        self.assertEqual(_ROUTE_LABELS, known)
        self.assertEqual(set(_ROUTE_LABELS), set(ROUTES))

    def test_the_engine_table_and_the_pane_table_hold_the_same_routes_and_words(self) -> None:
        table = PANE.read_text(encoding="utf-8").split("const JOB_BY_ROUTE = new Map([\n")[1].split("\n])")[0]
        rows = re.findall(r"^  \['([^']+)', '([^']+)'\],$", table, re.MULTILINE)
        self.assertEqual(len(rows), len(table.splitlines()), "every line of the pane table is one route")
        self.assertEqual(dict(rows), _ROUTE_LABELS)

    def test_every_route_and_role_pair(self) -> None:
        jobs = _jobs()
        for route in ROUTES:
            for role, role_word in ROLE_WORDS.items():
                with self.subTest(route=route, role=role):
                    self.assertEqual(
                        member_job(role, option=route), role_word if role == "coordinator" else jobs[route]
                    )

    def test_slugs_are_distinct_valid_names_that_leave_room_for_a_number(self) -> None:
        slugs = [job_slug(member_job("worker", option=route)) for route in ROUTES]
        self.assertEqual(len(set(slugs)), 31, slugs)
        for slug in slugs:
            with self.subTest(slug=slug):
                self.assertEqual(next_member_name(slug, set()), f"{slug}-1")
                self.assertEqual(
                    validate_member_name(f"{slug}-99999", allow_coordinator=False), f"{slug}-99999"
                )


class TestNamesOnTheBoard(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory(prefix="swarm-board-584-", dir="/var/tmp")
        self.addCleanup(tmp.cleanup)
        self.db_path = Path(tmp.name) / "swarm.db"
        self.board = SwarmBoard(self.db_path, max_live_members=len(ROUTES))

    def start(self, members: list[MemberSpec]) -> str:
        return self.board.create_swarm(
            SwarmSpec(
                title="Ship", lead_session_id="lead", lead_conversation_id="lead", members=tuple(members)
            )
        ).id

    def names(self, swarm_id: str) -> set[str]:
        return {m.name for m in self.board.list_members(swarm_id) if m.role != "coordinator"}

    def rows(self) -> list[tuple[object, ...]]:
        with closing(sqlite3.connect(self.db_path)) as conn:
            return conn.execute("SELECT * FROM members ORDER BY swarm_id, name").fetchall()

    def test_an_unnamed_member_gets_the_slug_of_its_own_job(self) -> None:
        sid = self.start([JobNamedMember(name="", option_hint=route) for route in ROUTES])
        names = self.names(sid)
        self.assertLessEqual({"frontend-1", "adversary-1", "planner-1"}, names)
        self.assertEqual(names, {f"{word.lower()}-1" for word in _jobs().values()})

    def test_the_next_unnamed_advisor_or_observer_gets_the_next_number(self) -> None:
        pair: list[MemberSpec] = [JobNamedMember(name="", option_hint=r) for r in ("advisor", "observer")]
        sid = self.start(pair)
        self.assertEqual(self.names(sid), {"advisor-1", "observer-1"})
        self.board.enlist_members(sid, pair)
        self.assertEqual(self.names(sid), {"advisor-1", "observer-1", "advisor-2", "observer-2"})

    def test_a_stored_name_of_the_old_rule_stays_and_is_not_given_again(self) -> None:
        sid = self.start(
            [
                MemberSpec(name="coder-1", option_hint="frontend"),
                MemberSpec(name="reviewer-1", role="verifier", option_hint="adversary"),
            ]
        )
        before = self.rows()
        roster = self.board.list_members(sid)
        jobs = {m.name: member_job(m.role, option=m.option_hint) for m in roster}
        self.assertEqual(jobs["coder-1"], "Frontend")
        self.assertEqual(jobs["reviewer-1"], "Adversary")
        self.assertEqual(self.rows(), before)

        self.board.enlist_members(
            sid,
            [
                JobNamedMember(name="", option_hint="code"),
                JobNamedMember(name="", option_hint="frontend"),
                JobNamedMember(name="", role="verifier", option_hint="review"),
                JobNamedMember(name="", role="verifier", option_hint="adversary"),
            ],
        )
        self.assertEqual(
            self.names(sid),
            {"coder-1", "reviewer-1", "coder-2", "frontend-1", "reviewer-2", "adversary-1"},
        )


if __name__ == "__main__":
    unittest.main()
