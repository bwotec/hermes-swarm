"""Which producer leads a new verifier or scout, read from the brief of the checker."""

from __future__ import annotations

import unittest
from collections.abc import Callable, Mapping
from dataclasses import replace

from swarm_board.core.division import Alone, Division, divide
from swarm_board.core.member_groups import SLICE_LABEL, member_groups
from swarm_board.core.models import MemberRecord, MemberRole, MemberSpec, RunState, WorkspacePolicy


def spec(name: str, brief: str = "", role: MemberRole = "verifier", **more: str) -> MemberSpec:
    return MemberSpec(name, role, brief=brief or f"Slice of {name}.", option_hint=more.get("option"))


def worker(name: str, brief: str = "", **more: str) -> MemberSpec:
    return spec(name, brief, "worker", **more)


def on_paths(member: MemberSpec) -> MemberSpec:
    return replace(member, workspace_policy="paths", owned_paths=(member.name,))


def record(
    name: str, role: MemberRole = "worker", state: RunState = "running", policy: WorkspacePolicy = "inherit"
) -> MemberRecord:
    return MemberRecord(
        swarm_id="sw_1",
        name=name,
        role=role,
        option_hint=None,
        workspace_policy=policy,
        owned_paths=(),
        brief_seq=None,
        run_state=state,
        subagent_id=None,
        child_session_id=None,
        killed_at=9 if state == "killed" else None,
        created_at=1,
        updated_at=1,
    )


def division_of(
    *new: MemberSpec,
    roster: tuple[MemberRecord, ...] = (),
    briefs: Mapping[str, str] | None = None,
    can_lead: Callable[[str | None], bool] = lambda _hint: True,
) -> Division:
    return divide(new, roster, briefs or {}, can_lead)


class TestWhoLeads(unittest.TestCase):
    def test_each_checker_of_one_shared_brief_is_led_by_whom_its_own_part_names(self) -> None:
        cases: dict[tuple[str, str, str], tuple[dict[str, str], dict[str, Alone]]] = {
            ("Check the code.", "All of @coder-2.", "The tests."): (
                {"rev-1": "coder-2"},
                {"rev-2": "no_name"},
            ),
            ("Check the code.", "All of @coder-1.", "All of @coder-2."): (
                {"rev-1": "coder-1", "rev-2": "coder-2"},
                {},
            ),
            ("Check @coder-1.", "The code.", "The tests."): ({"rev-1": "coder-1", "rev-2": "coder-1"}, {}),
            ("Check @coder-1.", "The code.", "Beside @coder-2."): (
                {"rev-1": "coder-1"},
                {"rev-2": "two_names"},
            ),
        }
        for (shared, *parts), (managers, alone) in cases.items():
            with self.subTest(shared=shared, parts=parts):
                checkers = [
                    spec(f"rev-{n}", f"{shared}\n\n{SLICE_LABEL.format(n, 2, f'rev-{n}')}\n{part}")
                    for n, part in enumerate(parts, 1)
                ]
                found = division_of(worker("coder-1"), worker("coder-2"), *checkers)
                self.assertEqual((dict(found.managers), dict(found.alone)), (managers, alone))

    def test_a_checker_that_names_one_producer_is_led_by_it(self) -> None:
        found = division_of(
            worker("coder"),
            worker("docs", "Write the guide of @coder."),
            spec("rev-1", "Check @coder: the tests."),
            spec("rev-2", "Check @coder: the texts."),
            spec("scout-1", "Look up the prices for @docs.", "scout"),
            spec("scout-2", "List the open questions.", "scout"),
        )
        self.assertEqual(found.managers, {"rev-1": "coder", "rev-2": "coder", "scout-1": "docs"})
        self.assertEqual(found.groups, (("coder", "rev-1", "rev-2"), ("docs", "scout-1")))
        self.assertEqual((found.resume, found.alone), ((), {}))

    def test_a_worker_is_led_by_nobody_also_when_its_brief_names_another(self) -> None:
        self.assertEqual(division_of(worker("coder"), worker("docs", "Help @coder.")), Division())

    def test_a_later_checker_joins_and_a_stopped_producer_is_named_to_go_on(self) -> None:
        cases: tuple[tuple[RunState, tuple[str, ...]], ...] = (
            ("running", ()),
            ("planned", ()),
            ("stopped", ("coder",)),
        )
        for state, resume in cases:
            with self.subTest(state=state):
                found = division_of(spec("rev-1", "Check @coder."), roster=(record("coder", state=state),))
                self.assertEqual(found.managers, {"rev-1": "coder"})
                self.assertEqual(found.resume, resume)

    def test_a_brief_of_the_roster_places_nobody_again(self) -> None:
        roster = (record("coder"), record("rev-1", "verifier"))
        found = division_of(spec("rev-2", "Check @coder."), roster=roster, briefs={"rev-1": "Check @coder."})
        self.assertEqual(found.groups, (("coder", "rev-2"),))


class TestWhoStaysWithTheLead(unittest.TestCase):
    def test_each_reason(self) -> None:
        two = (worker("coder"), worker("docs"))
        cases: dict[Alone, Division] = {
            "no_name": division_of(*two, spec("rev", "Check the tests.")),
            "two_names": division_of(*two, spec("rev", "Check @coder against @docs.")),
            "retired": division_of(spec("rev", "Check @coder."), roster=(record("coder", state="killed"),)),
            "no_nesting": division_of(*two, spec("rev", "Check @coder."), can_lead=lambda _hint: False),
            "shared_checkout": division_of(
                on_paths(worker("coder")), on_paths(worker("docs")), spec("rev", "Check @coder.")
            ),
        }
        for why, found in cases.items():
            with self.subTest(why=why):
                self.assertEqual(found, Division(alone={"rev": why}))

    def test_a_scout_and_a_verifier_without_any_producer_need_no_reason(self) -> None:
        self.assertEqual(division_of(worker("coder"), spec("scout-1", "Look around.", "scout")), Division())
        self.assertEqual(division_of(spec("rev", "Check the site.")), Division())

    def test_only_a_producer_that_shares_its_checkout_leads_nobody(self) -> None:
        found = division_of(
            on_paths(worker("coder")),
            worker("docs"),
            spec("rev-1", "Check @coder."),
            spec("rev-2", "Check @docs."),
            roster=(record("ui", state="stopped", policy="paths"),),
        )
        self.assertEqual(found.managers, {"rev-2": "docs"})
        self.assertEqual(found.alone, {"rev-1": "shared_checkout"})
        alone_there = division_of(
            on_paths(worker("coder")),
            spec("rev-1", "Check @coder."),
            roster=(record("ui", state="killed", policy="paths"),),
        )
        self.assertEqual(alone_there.managers, {"rev-1": "coder"})

    def test_the_route_of_the_producer_decides_whether_it_can_lead(self) -> None:
        found = division_of(
            worker("coder", option="flat"),
            worker("docs", option="deep"),
            spec("rev-1", "Check @coder."),
            spec("rev-2", "Check @docs."),
            can_lead=lambda hint: hint == "deep",
        )
        self.assertEqual((found.managers, found.alone), ({"rev-2": "docs"}, {"rev-1": "no_nesting"}))


class TestTheSameAsThePane(unittest.TestCase):
    def test_a_checker_is_led_by_the_producer_of_its_group(self) -> None:
        """Whatever a brief says, the pane shows a checker under the producer that leads it."""
        producers = (worker("coder-1"), worker("coder-2"), worker("docs"))
        for brief in (
            "Check @coder-1.",
            "Check coder-2, its notes are in out/coder-2.md",
            "Check @coder.",
            "Check @coder-1 against coder-2.",
            "Check @docs.",
            "Check the docs of the project.",
            "Check @CODER-1 with @rev-2 and @coordinator.",
            "Check everything.",
        ):
            with self.subTest(brief=brief):
                new = (*producers, spec("rev-1", brief))
                roster = [replace(record(m.name, m.role)) for m in new]
                groups = member_groups(roster, {m.name: m.brief or "" for m in new}, {})
                shown = {g.members[0] for g in groups if "rev-1" in g.members}
                led = division_of(*new).managers.get("rev-1")
                self.assertEqual({led} - {None}, shown)


if __name__ == "__main__":
    unittest.main()
