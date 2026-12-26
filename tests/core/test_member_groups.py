"""Which Members belong to one piece of work, read from their roles, briefs and the calls that made them."""

from __future__ import annotations

import time
import unittest
from collections.abc import Mapping, Sequence
from dataclasses import replace
from typing import Any

from swarm_board.core.member_groups import MemberGroup, member_groups
from swarm_board.core.models import COORDINATOR_NAME, MemberRecord, MemberRole

ROLES: dict[str, MemberRole] = {"coder": "worker", "docs": "worker", "rev": "verifier", "scout": "scout"}
Row = tuple[str, str] | tuple[str, str, int]


def record(name: str, *, wave: int = 1, retired: bool = False) -> MemberRecord:
    role = ROLES.get(name.partition("-")[0], "coordinator")
    return MemberRecord(
        swarm_id="sw_1",
        name=name,
        role=role,
        option_hint=None,
        workspace_policy="inherit",
        owned_paths=(),
        brief_seq=None,
        run_state="killed" if retired else "running",
        subagent_id=None,
        child_session_id=None,
        killed_at=9 if retired else None,
        created_at=wave,
        updated_at=wave,
    )


def groups_of(
    *rows: Row, plan: Mapping[str, Any] | None = None, retired: Sequence[str] = ()
) -> tuple[MemberGroup, ...]:
    """The Groups of a roster of `(name, brief)` or `(name, brief, wave)`, with the Lead in it."""
    members = [
        record(COORDINATOR_NAME),
        *(record(row[0], wave=row[2] if len(row) == 3 else 1, retired=row[0] in retired) for row in rows),
    ]
    return member_groups(members, {row[0]: row[1] for row in rows}, plan or {})


def names_of(*rows: Row, retired: Sequence[str] = ()) -> list[tuple[str, ...]]:
    return [group.members for group in groups_of(*rows, retired=retired)]


class TestWhoJoins(unittest.TestCase):
    def test_a_worker_begins_a_group_and_a_checker_that_names_it_joins(self) -> None:
        self.assertEqual(
            names_of(
                ("coder-1", "Write the parser. Tell @rev-1 when it is ready."),
                ("coder-2", "Write the guide of @coder-1."),
                ("rev-1", "Check the parser of @coder-1."),
                ("scout-1", "Describe the format for @coder-2."),
                ("scout-2", "List the open questions."),
            ),
            [("coder-1", "rev-1"), ("coder-2", "scout-1")],
        )

    def test_a_brief_joins_only_when_it_names_exactly_one_worker(self) -> None:
        workers: tuple[Row, ...] = (("coder-1", "a"), ("coder-2", "b"), ("docs", "c"), ("rev-1", "d"))
        joins = {
            "Check @coder-1. @rev-1 checks the guide, @coordinator decides.": "coder-1",
            "Check @coder-1, then @coder-1 again.": "coder-1",
            "Check @CODER-1.": "coder-1",
            "Check `@coder-1`.": "coder-1",
            "Check coder-1, its notes are in out/coder-1.md": "coder-1",
            "x" * 3900 + " @coder-1": "coder-1",
            "Check @docs.": "docs",
            "Check the docs of the project.": None,  # a word, not a call
            "Check @coder-1 and @coder-2.": None,
            "Check @coder-1 against coder-2.": None,
            "Check @coder.": None,  # stands for both
            "Check coder-11, @coder-1x and my-coder-1.": None,
            "Check everything.": None,
            "": None,
        }
        for brief, producer in joins.items():
            with self.subTest(brief=brief[-60:]):
                found = [group[0] for group in names_of(*workers, ("rev-2", brief)) if "rev-2" in group]
                self.assertEqual(found, [producer] if producer else [])

    def test_the_exact_name_of_a_member_that_is_no_worker_calls_no_worker(self) -> None:
        def record_of(name: str, role: MemberRole, wave: int) -> MemberRecord:
            return replace(record(name, wave=wave), role=role)

        def groups(checker_wave: int, call: str) -> list[tuple[str, ...]]:
            members = [
                record_of("coder-1", "worker", 1),
                record_of("coordinator-1", "worker", 1),
                record_of("coder", "verifier", checker_wave),
                record_of("rev", "verifier", 1),
            ]
            return [group.members for group in member_groups(members, {"rev": f"Consult {call}."}, {})]

        alone = [("coder-1",), ("coordinator-1",)]
        self.assertEqual(groups(1, "@coder"), alone)
        self.assertEqual(groups(1, "@coordinator"), alone)
        self.assertEqual(groups(1, "@coder and @coder-1"), [("coder-1", "rev"), ("coordinator-1",)])
        # Nobody had that exact name yet when the brief was written, so it stood for every coder.
        self.assertEqual(groups(2, "@coder"), [("coder-1", "rev"), ("coordinator-1",)])

    def test_a_retired_worker_keeps_its_checkers(self) -> None:
        rows: tuple[Row, ...] = (("coder-1", "a"), ("coder-2", "b", 2), ("rev-1", "Check @coder-1.", 3))
        self.assertEqual(names_of(*rows, retired=["coder-1"]), [("coder-1", "rev-1"), ("coder-2",)])

    def test_a_name_counts_only_when_it_was_on_the_roster_by_then(self) -> None:
        self.assertEqual(
            names_of(
                ("coder-1", "a", 1),
                ("rev-1", "Check @coder-1. The fix goes to coder-2.", 1),
                ("rev-2", "Check coder-2.", 1),
                ("coder-2", "b", 2),
                ("rev-3", "Check @coder-1. The fix went to coder-2.", 2),
            ),
            [("coder-1", "rev-1"), ("coder-2",)],
        )


class TestTitle(unittest.TestCase):
    def titles(self, plan: Mapping[str, Any]) -> list[str | None]:
        return [group.title for group in groups_of(("coder-1", "a"), ("coder-2", "b"), plan=plan)]

    def test_a_group_has_the_title_of_the_first_task_of_its_producer(self) -> None:
        tasks = [
            {"title": "Leitor de arquivos", "owner": "coder-1"},
            {"title": "Second", "owner": "coder-1"},
            {"title": "Nobody has it"},
        ]
        first = ["Leitor de arquivos", None]
        self.assertEqual(self.titles({"threads": ["Free", {"title": "T", "tasks": tasks}]}), first)
        self.assertEqual(self.titles({"tasks": tasks}), first)
        self.assertEqual(self.titles({"tasks": {"coder-2": "Guide"}}), [None, "Guide"])

    def test_a_task_of_several_owners_is_the_title_of_each_that_has_no_earlier_one(self) -> None:
        tasks = [
            {"title": "Guide", "owner": "coder-2"},
            {"title": "@coder-1", "owner": ["coder-1", "coder-2"]},
            {"title": "Report", "owner": ["ghost", "coder-2", "coder-1"]},
        ]
        self.assertEqual(self.titles({"threads": [{"title": "T", "tasks": tasks}]}), ["Report", "Guide"])

    def test_a_plan_of_another_form_gives_no_title(self) -> None:
        plans = ({"threads": 3}, {"threads": {"a": 1}}, {"threads": [{"tasks": 3}]}, {"tasks": [1, None]})
        for plan in plans:
            with self.subTest(plan=plan):
                self.assertEqual(self.titles(plan), [None, None])

    def test_a_task_that_only_repeats_the_name_is_no_title(self) -> None:
        tasks = [{"title": "coder-1", "owner": "coder-1"}, {"title": "@coder-2", "owner": "coder-2"}]
        self.assertEqual(self.titles({"threads": [{"title": "T", "tasks": tasks}]}), [None, None])


class TestExplicitGroup(unittest.TestCase):
    def test_the_slices_of_one_call_are_one_group_with_the_name_of_the_call(self) -> None:
        def slice_of(place: int, text: str, label: str = "Slice {} of 2, for {} only:") -> str:
            return f"Move the tests.\n\n{label.format(place, f'coder-{place}')}\n{text}"

        checker: Row = ("rev-1", "Check @coder-2.", 2)
        for label in ("Slice {} of 2, for {} only:", "Parte {} de 2, só para {}:"):
            with self.subTest(label=label):
                rows: tuple[Row, ...] = (
                    ("coder-1", slice_of(1, "core", label)),
                    ("coder-2", slice_of(2, "api", label)),
                    ("coder-3", "Move the tests."),
                )
                plan = {"threads": [{"title": "T", "tasks": [{"title": "Core", "owner": "coder-1"}]}]}
                self.assertEqual(
                    groups_of(*rows, checker, plan=plan),
                    (MemberGroup("coder", ("coder-1", "coder-2", "rev-1")), MemberGroup(None, ("coder-3",))),
                )

    def test_an_explicit_group_of_checkers_stays_together(self) -> None:
        def slices(first: str, second: str) -> tuple[Row, ...]:
            return (
                ("coder-1", "a"),
                ("coder-2", "b"),
                ("rev-1", f"Check.\n\nSlice 1 of 2, for rev-1 only:\n{first}"),
                ("rev-2", f"Check.\n\nSlice 2 of 2, for rev-2 only:\n{second}"),
            )

        # Each brief alone would send its Member to another producer.
        self.assertEqual(
            names_of(*slices("The work of @coder-1.", "The work of @coder-2.")),
            [("coder-1",), ("coder-2",), ("rev-1", "rev-2")],
        )
        self.assertEqual(
            names_of(*slices("The code of @coder-2.", "The tests.")),
            [("coder-1",), ("coder-2", "rev-1", "rev-2")],
        )

    def test_equal_checkers_of_one_call_are_one_group(self) -> None:
        self.assertEqual(
            groups_of(
                ("scout-1", "Read the issues."),
                ("scout-2", "Read the issues."),
                ("rev-1", "Read the issues."),
                ("scout-3", "Read the issues.", 2),
            ),
            (MemberGroup("scout", ("scout-1", "scout-2")),),
        )


class TestCost(unittest.TestCase):
    def test_a_brief_of_any_shape_is_read_in_linear_time(self) -> None:
        workers: tuple[Row, ...] = (("coder-1", "a"),)
        shapes = ("-" * 40_000, "@" * 40_000, "a1-" * 13_000, "\n\nSlice 1 of 2, for " * 2_000)
        for text in shapes:
            with self.subTest(text=text[:12]):
                start = time.process_time()
                names_of(*workers, ("rev-1", text))
                self.assertLess(time.process_time() - start, 0.5)


if __name__ == "__main__":
    unittest.main()
