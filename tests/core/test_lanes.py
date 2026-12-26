"""Which producers of one call get a sub-coordinator, as one table."""

from __future__ import annotations

import unittest
from collections.abc import Mapping
from dataclasses import replace

from swarm_board.core.division import at_work, divide, form_lanes
from swarm_board.core.member_groups import SLICE_LABEL
from swarm_board.core.models import MemberRecord, MemberRole, MemberSpec, RunState
from tests.core.test_division import on_paths, record, spec, worker

Call = list[MemberSpec]


def lanes(
    call: Call,
    before: Call | None = None,
    stopped: tuple[str, ...] = (),
    retired: tuple[str, ...] = (),
    *,
    size: int = 8,
    busy: int | None = None,
) -> list[tuple[str, ...]]:
    """The Lanes of a call, after the producers got their checkers as in the engine. As many subagents are at
    work as a Lane needs, unless `busy` says how many."""
    roster = [
        record(
            m.name, m.role, "killed" if m.name in retired else "stopped" if m.name in stopped else "running"
        )
        for m in before or []
    ]
    briefs: Mapping[str, str] = {m.name: m.brief or "" for m in before or []}
    managers = divide(call, roster, briefs, lambda _hint: True).managers
    return list(form_lanes(call, roster, briefs, managers, size=size, busy=size if busy is None else busy))


def work(count: int, first: int = 1, checkers: int = 1) -> Call:
    """`count` producers coder-<n>, then the checkers of each."""
    numbers = range(first, first + count)
    return [
        *(worker(f"coder-{n}", f"Build part {n}.") for n in numbers),
        *(spec(f"rev-{n}-{c}", f"Review @coder-{n}.") for n in numbers for c in range(1, checkers + 1)),
    ]


def coders(*numbers: int) -> tuple[str, ...]:
    return tuple(f"coder-{n}" for n in numbers)


def sliced(name: str, count: int) -> Call:
    """One entry with `tasks`: the Members that the engine makes of it."""
    return [
        worker(f"{name}-{n}", f"Build it.\n\n{SLICE_LABEL.format(n, count, f'{name}-{n}')}\nPart {n}.")
        for n in range(1, count + 1)
    ]


def with_briefs(call: Call, **briefs: str) -> Call:
    """The same call, with another brief for `coder_1` and so on."""
    changed = {name.replace("_", "-"): brief for name, brief in briefs.items()}
    return [spec(m.name, changed.get(m.name, m.brief or ""), m.role) for m in call]


class TestTheOrderOfTheRule(unittest.TestCase):
    def test_the_table(self) -> None:
        only_writer = "Build it. @coder-3 writes routes.py."
        cases: dict[str, tuple[list[tuple[str, ...]], list[tuple[str, ...]]]] = {
            "one Group": (lanes(work(1, checkers=2)), []),
            "two Groups": (lanes(work(2)), [coders(1, 2)]),
            "four producers": (lanes(work(4)), [coders(1, 2, 3, 4)]),
            "five producers": (lanes(work(5)), [coders(1, 2, 3), coders(4, 5)]),
            "six producers": (lanes(work(6)), [coders(1, 2, 3, 4), coders(5, 6)]),
            "eleven producers": (
                lanes(work(11)),
                [coders(1, 2, 3, 4), coders(5, 6, 7, 8), coders(9, 10, 11)],
            ),
            "checkers count": (lanes(work(4, checkers=2)), [coders(1, 2), coders(3, 4)]),
            "a last piece that the Lane before cannot join": (lanes(work(3, checkers=3)), [coders(1, 2)]),
            "two pieces are a Lane, also above the size": (lanes(work(2, checkers=6)), [coders(1, 2)]),
            "another size": (lanes(work(6), size=5), [coders(1, 2), coders(3, 4), coders(5, 6)]),
            "a lone scout beside two Groups": (
                lanes([*work(2), spec("scout-1", "Look at the logs.", "scout")]),
                [coders(1, 2)],
            ),
            "a lone worker beside two Groups": (
                lanes([worker("writer-1", "Write the guide."), *work(2)]),
                [coders(1, 2)],
            ),
            "three workers without checkers": (lanes([worker(f"coder-{n}") for n in (1, 2, 3)]), []),
            "one Group while a Lane runs": (lanes(work(1, first=8), before=work(3)), []),
            "two Groups while a Lane runs": (lanes(work(2, first=8), before=work(3)), [coders(8, 9)]),
            "a checker for a stopped producer of a Lane": (
                lanes([spec("rev-99", "Review @coder-2.")], before=work(3), stopped=("coder-2",)),
                [],
            ),
            "the only writer of a shared file has no checker": (
                lanes([*with_briefs(work(2), coder_1=only_writer, coder_2=only_writer), worker("coder-3")]),
                [coders(1, 2, 3)],
            ),
            "the fifth and the sixth of six name each other": (
                lanes(with_briefs(work(6), coder_6="Build part 6 after @coder-5.")),
                [coders(1, 2, 3, 4), coders(5, 6)],
            ),
            "a checker names two producers": (
                lanes([*work(2), spec("rev-99", "Review @coder-1 and @coder-2 together.")]),
                [coders(1, 2)],
            ),
            "one Group of six slices": (lanes([*sliced("coder", 6), spec("rev-1", "Review @coder-1.")]), []),
            "a Group of five slices and a Group of one": (
                lanes(
                    [
                        *sliced("coder", 5),
                        spec("rev-1", "Review @coder-1."),
                        worker("docs-1"),
                        spec("rev-2", "Review @docs-1."),
                    ]
                ),
                [(*coders(1, 2, 3, 4, 5), "docs-1")],
            ),
            "two Groups, all writers with paths": (
                lanes([on_paths(m) if m.role == "worker" else m for m in work(2)]),
                [],
            ),
            "four Groups, two of them share a checkout": (
                lanes([on_paths(m) if m.name in coders(1, 2) else m for m in work(4)]),
                [coders(3, 4)],
            ),
            "one Group, and a checker that names two others": (
                lanes(
                    [*work(1), worker("coder-2"), worker("coder-3"), spec("rev", "@coder-2 and @coder-3.")]
                ),
                [],
            ),
        }
        for name, (found, expected) in cases.items():
            with self.subTest(name=name):
                self.assertEqual(found, expected)

    def test_any_number_of_producers_has_a_place_and_no_lane_has_one(self) -> None:
        """The size is one to aim at and never a refusal."""
        for count in range(61):
            found = lanes(work(count))
            with self.subTest(count=count):
                everybody = [name for lane in found for name in lane]
                self.assertEqual(everybody, list(coders(*range(1, count + 1))) if count > 1 else [])
                self.assertTrue(all(2 <= len(lane) <= 4 for lane in found), found)

    def test_with_the_smallest_size_a_lane_still_has_two_pieces(self) -> None:
        """One piece alone needs nobody above its producer, so a smaller Lane would be none."""
        for size in (2, 3):
            with self.subTest(size=size):
                self.assertEqual(lanes(work(5), size=size), [coders(1, 2), coders(3, 4)])


class TestFromHowManyOn(unittest.TestCase):
    """Below the size a producer starts its own checkers and the Lead has the producers."""

    def test_each_side_of_the_limit(self) -> None:
        for size in (2, 8, 11):
            with self.subTest(size=size):
                self.assertEqual(lanes(work(2), size=size, busy=size - 1), [])
                self.assertEqual(lanes(work(2), size=size, busy=size), [coders(1, 2)])

    def test_enough_at_work_but_one_piece(self) -> None:
        self.assertEqual(lanes([*work(1), *(worker(f"docs-{n}") for n in range(9))], busy=11), [])

    def test_who_is_at_work(self) -> None:
        cases: tuple[tuple[MemberRole, RunState, int], ...] = (
            ("worker", "planned", 1),
            ("worker", "starting", 1),
            ("verifier", "running", 1),
            ("scout", "running", 1),
            ("worker", "stopped", 0),
            ("verifier", "killed", 0),
            ("coordinator", "running", 0),
        )
        for role, state, more in cases:
            with self.subTest(role=role, state=state):
                name = "coordinator" if role == "coordinator" else "other"
                self.assertEqual(at_work(work(2), [record(name, role, state)]), 4 + more)

    def test_a_sub_coordinator_is_not_counted_and_its_producers_are(self) -> None:
        led: list[MemberRecord] = [replace(record(name), manager="lead-1") for name in coders(1, 2)]
        self.assertEqual(at_work([], [record("lead-1", "scout"), *led]), 2)


class TestWhoStaysTogether(unittest.TestCase):
    """Between two Lanes there is only the Lead, so producers that need each other are in one."""

    def test_through_a_producer_that_nobody_checks(self) -> None:
        call = with_briefs(work(6), coder_1="Build it with @docs.")
        found = lanes([worker("notes", "Write what @docs says."), worker("docs", "Ask @coder-6."), *call])
        self.assertEqual(found, [("notes", "docs", "coder-1", "coder-2", "coder-6"), coders(3, 4, 5)])

    def test_more_than_the_size_that_all_name_one_are_one_lane(self) -> None:
        names = {f"coder_{n}": f"Build part {n} on @coder-1." for n in range(2, 8)}
        self.assertEqual(lanes(with_briefs(work(7), **names)), [coders(1, 2, 3, 4, 5, 6, 7)])

    def test_a_lane_with_two_groups_gives_none_to_the_next(self) -> None:
        parts = [worker(f"coder-{n}", "Go on from @coder-1.") for n in (2, 3, 4)]
        self.assertEqual(lanes([*work(1), *parts, *work(2, first=5)]), [coders(1, 2, 3, 4, 5)])

    def test_a_name_from_an_earlier_call_joins_nobody(self) -> None:
        call = with_briefs(work(2, first=8), coder_8="Go on from @coder-1.")
        self.assertEqual(lanes(call, before=work(1), retired=("coder-1",)), [coders(8, 9)])


if __name__ == "__main__":
    unittest.main()
