"""Without any setting, producers lead their checkers, and Lanes form from eight subagents at work on."""

from __future__ import annotations

import json
import re
import unittest
from typing import Any, cast
from unittest import mock

from swarm_board.hermes.config import read_division, read_division_settings
from tests.hermes.test_cli import CliCase
from tests.hermes.test_division import checker, member
from tests.hermes.test_hooks import LEAD, LEAD_CONV
from tests.hermes.test_lane_enlist import LEADER, LaneCase, pieces
from tests.hermes.test_route_middleware_modes import _mmap, _opt


class DefaultCase(LaneCase):
    """A Lead who set nothing, on a Hermes that starts Members three levels deep."""

    division = None
    lane_size = None

    def lanes(self, answer: dict[str, Any]) -> list[list[str]]:
        return [lane["members"] for lane in answer.get("lanes", [])]


class TestTheDefault(DefaultCase):
    def test_a_producer_starts_its_checkers_and_lanes_can_form(self) -> None:
        self.begin(*pieces(1))
        self.assertEqual(self.managers(), {"rev-1": "coder-1"})
        self.assertEqual(self.history("swarm_start")[0]["division"], "lanes")
        self.again()
        answer = self.begin(*pieces(4))
        self.assertEqual(self.lanes(answer), [["coder-1", "coder-2", "coder-3", "coder-4"]])
        self.assertEqual(self.managers()["coder-1"], LEADER)
        self.assertEqual(self.managers()["rev-1"], "coder-1")

    def test_an_explicit_value_wins(self) -> None:
        for division, managers in (
            ("off", {}),
            (False, {}),
            ("checkers", {f"rev-{n}": f"coder-{n}" for n in range(1, 5)}),
        ):
            with self.subTest(division=division):
                self.again()
                self.configure(division)
                self.assertEqual(self.lanes(self.begin(*pieces(4))), [])
                self.assertEqual(self.managers(), managers)

    def test_a_swarm_from_before_the_update_stays_as_it_began(self) -> None:
        for began in ("off", "checkers"):
            with self.subTest(began=began):
                self.again()
                self.configure(began)
                self.begin(member("docs"))
                as_before = self.enlist(*pieces(2))
                self.again()
                self.configure(began)
                self.begin(member("docs"))
                self.configure(None)
                self.assertEqual(self.enlist(*pieces(2))["next_step"], as_before["next_step"])
                self.assertEqual(self.lanes(self.enlist(*pieces(4, first=5))), [])


class TestFromHowManyOn(DefaultCase):
    def test_seven_and_eight_in_one_call(self) -> None:
        self.assertEqual(self.lanes(self.begin(*pieces(3), member("docs"))), [])
        self.assertEqual({f"rev-{n}": f"coder-{n}" for n in (1, 2, 3)}, self.managers())
        self.again()
        found = self.lanes(self.begin(*pieces(3), member("docs"), member("site")))
        self.assertEqual(found, [["coder-1", "coder-2", "coder-3"]])

    def test_seven_and_eight_over_several_calls(self) -> None:
        for before, lanes in ((3, []), (4, [["coder-1", "coder-2"]])):
            with self.subTest(before=before):
                self.again()
                self.begin(member("docs-1"))
                for n in range(2, before + 1):
                    self.enlist(member(f"docs-{n}"))
                self.assertEqual(self.lanes(self.enlist(*pieces(2))), lanes)

    def test_who_ended_or_was_retired_does_not_count(self) -> None:
        for how, lanes in (("runs", 1), ("stopped", 0), ("finished", 0), ("retired", 0)):
            with self.subTest(how=how):
                self.again()
                self.begin(*(member(f"docs-{n}") for n in range(1, 5)))
                self.start("docs-1")
                if how == "finished":
                    self.post("docs-1", "[done] all of it")
                if how != "runs":
                    self.ctx.clock.advance(10)
                    self.stop("docs-1", status="interrupted" if how == "stopped" else "completed")
                if how == "retired":
                    self.admin("kill", member="docs-1")
                self.assertEqual(len(self.lanes(self.enlist(*pieces(2)))), lanes)

    def test_a_sub_coordinator_does_not_count(self) -> None:
        self.begin(*pieces(4))
        for name in ("coder-1", "coder-2", "coder-3", "coder-4", "rev-1"):
            self.admin("kill", member=name)
        self.assertEqual(self.lanes(self.enlist(*pieces(2, first=8))), [], "three and four are seven")
        self.assertEqual(len(self.lanes(self.enlist(*pieces(2, first=18)))), 1)

    def test_enough_at_work_but_one_piece_with_a_checker(self) -> None:
        answer = self.begin(*(member(f"docs-{n}") for n in range(8)), *pieces(1))
        self.assertNotIn("lanes", answer)
        self.assertEqual(self.managers(), {"rev-1": "coder-1"})
        self.assertIn("Send no task for these: @coder-1 starts @rev-1.", answer["next_step"])
        self.assertIn("You get one result for each group, when all is checked.", answer["next_step"])
        self.assertFalse([note for note in answer["notes"] if "Lane" in note or "checkers" in note])


class TestTheSize(DefaultCase):
    def test_a_number_below_two_or_none_at_all_is_eight(self) -> None:
        for value in (None, 0, 1, -3, True, "6", 2.5, "many"):
            with self.subTest(value=value):
                self.ctx.set_setting("lane_size", value)
                self.assertEqual(read_division_settings(self.ctx).lane_size, 8)
        self.ctx.set_setting("lane_size", 2)
        self.assertEqual(read_division_settings(self.ctx).lane_size, 2)

    def test_it_is_read_at_each_call(self) -> None:
        self.ctx.set_setting("lane_size", 9)
        self.assertEqual(self.lanes(self.begin(*pieces(4))), [])
        self.ctx.set_setting("lane_size", 4)
        found = self.lanes(self.enlist(*pieces(4, first=11)))
        self.assertEqual(found, [["coder-11", "coder-12"], ["coder-13", "coder-14"]])


class TestAHostThatNestsLess(DefaultCase):
    """Hermes sets `max_spawn_depth` to 1 and nobody asked for a division: the Lead reads nothing of it."""

    def answers(self, division: str | None, **delegation: Any) -> list[dict[str, Any]]:
        self.again()
        self.configure(division, **delegation)
        found = [
            self.begin(*pieces(4)),
            self.enlist(member("api"), member("site")),
            self.enlist(checker("rev-99", "Check everything."), *pieces(2, first=8)),
        ]
        same_id: list[dict[str, Any]] = json.loads(json.dumps(found).replace(self.sid, "sw"))
        return same_id

    def test_the_answers_are_those_of_off_or_checkers(self) -> None:
        cases: tuple[tuple[dict[str, Any], str], ...] = (
            ({"max_spawn_depth": 1}, "off"),
            ({"max_spawn_depth": None}, "off"),
            ({"max_spawn_depth": 3, "orchestrator_enabled": False}, "off"),
            ({"max_spawn_depth": 2}, "checkers"),
        )
        for delegation, same_as in cases:
            with self.subTest(delegation=delegation):
                self.assertEqual(self.answers(None, **delegation), self.answers(same_as, **delegation))

    def test_who_chose_lanes_still_reads_why_there_is_none(self) -> None:
        for depth in (1, 2):
            with self.subTest(depth=depth):
                (first, *_) = self.answers("lanes", max_spawn_depth=depth)
                said = [note for note in first["notes"] if note.startswith("No Lane was formed")]
                self.assertEqual(len(said), depth - 1)
                self.assertEqual(
                    "Hermes lets that producer start no Member" in first["next_step"], depth == 1
                )

    def test_a_long_write_set_is_refused_no_earlier(self) -> None:
        """The room for the line about its checkers is only kept where a producer gets one."""

        def call(size: int) -> list[dict[str, Any]]:
            paths = [f"src/{i:03}{'x' * 90}" for i in range(size // 100)] + ["y" * (size % 100 + 1)]
            return [member("coder", workspace_policy="paths", owned_paths=paths), checker("rev-1")]

        def fits(size: int, action: str = "start", **title: str) -> bool:
            args = {"action": action, "members": call(size), **title}
            answer = self.ctx.call_as_lead("swarm_admin", args, session_id=LEAD, conversation_id=LEAD_CONV)
            return bool(answer["ok"])

        self.configure("off")
        longest = 2900
        while fits(longest + 100, title="T"):
            longest += 100
            self.admin("close")
        self.assertGreater(longest, 2900)
        self.configure(None, max_spawn_depth=1)
        self.assertTrue(fits(longest, title="T"))
        self.admin("close")
        self.configure(None)
        self.assertFalse(fits(longest, title="T"))
        self.configure("off")
        self.begin(member("docs"))
        self.configure(None)
        self.assertTrue(fits(longest, "enlist"), "this Swarm began without a division")


class TestTheGuard(DefaultCase):
    """The calls of a subagent are looked at where the default lets one lead, and nowhere else."""

    def test_a_sub_coordinator_starts_nobody_else(self) -> None:
        self.begin(*pieces(4))
        self.start(LEADER)
        answers = self.ctx.fire(
            "pre_tool_call",
            tool_name="delegate_task",
            args={"tasks": [{"goal": "Look around."}]},
            session_id=f"cs-{LEADER}",
            conversation_id=LEAD_CONV,
            task_id=f"sa-{LEADER}",
        )
        self.assertIn("No task was sent. You start only the Members of your Lane", str(answers))

    def test_the_form_goes_as_deep_as_hermes(self) -> None:
        for depth, form in ((None, "off"), (1, "off"), (2, "checkers"), (3, "lanes")):
            with self.subTest(depth=depth):
                self.configure(None, max_spawn_depth=depth)
                self.assertEqual(read_division(self.ctx), form)
                self.configure("lanes", max_spawn_depth=depth)
                self.assertEqual(read_division(self.ctx), "lanes")


class TestDoctor(CliCase):
    """The answers of the Lead are silent about a default that Hermes cuts, so the operator reads it here."""

    START = "To allow it: hermes -p default config set"

    def lines(self, setting: object = None, **delegation: Any) -> list[str]:
        self.ctx.config = {"timezone": "UTC", "delegation": delegation}
        if setting is not None:
            self.ctx.set_setting("division", setting)
        result = self.cli("doctor")
        self.assertEqual(result.rc, 0, result)
        lines = result.out.splitlines()
        at = next(i for i, line in enumerate(lines) if line.startswith("  division: "))
        end = next(i for i, line in enumerate(lines) if line.startswith("  lane_size: "))
        return lines[at:end]

    def test_it_says_what_is_in_effect_why_and_the_command(self) -> None:
        then = "Then start a new session and a new Swarm."
        needs = "a producer needs 2 to start its checkers, a sub-coordinator 3"
        three = f"    {self.START} delegation.max_spawn_depth 3. {then}"
        switch = f"    {self.START} delegation.orchestrator_enabled true. {then}"
        cases: tuple[tuple[object, dict[str, Any], list[str]], ...] = (
            (
                None,
                {},
                [
                    "  division: lanes (default), in effect: off",
                    f"    delegation.max_spawn_depth is 1: {needs}.",
                    three,
                ],
            ),
            (
                None,
                {"max_spawn_depth": 2},
                [
                    "  division: lanes (default), in effect: checkers",
                    f"    delegation.max_spawn_depth is 2: {needs}.",
                    three,
                ],
            ),
            (None, {"max_spawn_depth": 3}, ["  division: lanes (default), in effect: lanes"]),
            (
                "checkers",
                {},
                [
                    "  division: checkers, in effect: off",
                    f"    delegation.max_spawn_depth is 1: {needs}.",
                    f"    {self.START} delegation.max_spawn_depth 2. {then}",
                ],
            ),
            ("off", {}, ["  division: off, in effect: off"]),
            (
                "lanes",
                {"max_spawn_depth": 3, "orchestrator_enabled": False},
                [
                    "  division: lanes, in effect: off",
                    "    delegation.orchestrator_enabled is off, so no subagent starts another.",
                    switch,
                ],
            ),
        )
        for setting, delegation, expected in cases:
            with self.subTest(setting=setting, delegation=delegation):
                self.assertEqual(self.lines(setting, **delegation), expected)

    def test_a_route_that_may_start_nobody(self) -> None:
        flat = {**_opt("orchestrate", "m-1"), "toolsets": ["file"]}
        self.assertEqual(
            self.lines(max_spawn_depth=3, **_mmap([flat, _opt("general", "m-2")], "general")),
            [
                "  division: lanes (default), in effect: checkers",
                "    The route 'orchestrate' of a sub-coordinator may start no subagents.",
                "    To allow it: add delegation to its toolsets in delegation.backends.model_map.options.",
            ],
        )

    SWITCH = "    delegation.orchestrator_enabled is off, so no subagent starts another."
    UPDATE = "    To allow it: update Hermes, since no command helps before that. Then run doctor again."
    ROUTE = "    The route 'orchestrate' of a sub-coordinator may start no subagents."

    def depth(self, depth: int) -> str:
        return (
            f"    delegation.max_spawn_depth is {depth}: a producer needs 2 to start its checkers, "
            "a sub-coordinator 3."
        )

    def test_it_names_every_limit_and_all_that_is_needed(self) -> None:
        flat = _mmap(
            [{**_opt("orchestrate", "m-1"), "toolsets": ["file"]}, _opt("general", "m-2")], "general"
        )
        route = "add delegation to its toolsets in delegation.backends.model_map.options"
        off: dict[str, Any] = {"orchestrator_enabled": False}
        then = ". Then start a new session and a new Swarm."
        for profile in ("default", "team-a"):
            self.ctx.profile_name = profile
            put = f"hermes -p {profile} config set delegation."
            switch, three = f"{put}orchestrator_enabled true", f"{put}max_spawn_depth 3"
            cases: tuple[tuple[str | None, dict[str, Any], str, list[str], str], ...] = (
                (None, off, "off", [self.SWITCH, self.depth(1)], f"{switch} && {three}{then}"),
                (
                    None,
                    {**off, "max_spawn_depth": 2},
                    "off",
                    [self.SWITCH, self.depth(2)],
                    f"{switch} && {three}{then}",
                ),
                (
                    "checkers",
                    off,
                    "off",
                    [self.SWITCH, self.depth(1)],
                    f"{switch} && {put}max_spawn_depth 2{then}",
                ),
                (None, flat, "off", [self.depth(1), self.ROUTE], f"{route}, and run {three}{then}"),
                (
                    None,
                    {**flat, "max_spawn_depth": 2},
                    "checkers",
                    [self.depth(2), self.ROUTE],
                    f"{route}, and run {three}{then}",
                ),
                (
                    None,
                    {**flat, **off},
                    "off",
                    [self.SWITCH, self.depth(1), self.ROUTE],
                    f"{route}, and run {switch} && {three}{then}",
                ),
            )
            for setting, delegation, form, reasons, step in cases:
                with self.subTest(profile=profile, setting=setting, delegation=delegation):
                    lines = self.lines(setting, **delegation)
                    self.assertTrue(lines[0].endswith(f"in effect: {form}"), lines[0])
                    self.assertEqual(lines[1:], [*reasons, f"    To allow it: {step}"])

    def test_following_it_once_gives_the_form_of_the_setting(self) -> None:
        for setting in (None, "checkers", "lanes"):
            for depth in (None, 1, 2, 3):
                for switch in (True, False):
                    with self.subTest(setting=setting, depth=depth, switch=switch):
                        delegation: dict[str, Any] = {
                            "max_spawn_depth": depth,
                            "orchestrator_enabled": switch,
                        }
                        last = self.lines(setting, **delegation)[-1]
                        for key, value in re.findall(r"config set delegation\.(\w+) (\w+)", last):
                            delegation[key] = json.loads(value)
                        (line,) = self.lines(setting, **delegation)
                        self.assertTrue(line.endswith(f"in effect: {setting or 'lanes'}"), line)

    def test_a_hermes_without_middleware_and_with_other_limits(self) -> None:
        """No command helps before the update, so none is printed that seems to."""
        with mock.patch("swarm_board.hermes.middleware.dispatch_enforcement_missing", return_value=True):
            self.assertEqual(
                self.lines(orchestrator_enabled=False),
                [
                    "  division: lanes (default), in effect: off",
                    "    This Hermes has no plugin middleware, which a division needs.",
                    self.SWITCH,
                    self.depth(1),
                    self.UPDATE,
                ],
            )

    def test_a_hermes_without_middleware(self) -> None:
        with mock.patch("swarm_board.hermes.middleware.dispatch_enforcement_missing", return_value=True):
            self.assertEqual(
                self.lines(max_spawn_depth=3),
                [
                    "  division: lanes (default), in effect: off",
                    "    This Hermes has no plugin middleware, which a division needs.",
                    self.UPDATE,
                ],
            )

    def test_the_lane_size(self) -> None:
        self.ctx.set_setting("lane_size", 12)
        self.assertIn("  lane_size: 12", self.cli("doctor").out.splitlines())

    def test_a_config_that_cannot_be_read_is_unknown(self) -> None:
        self.ctx.config = cast(dict[str, Any], None)
        out = self.cli("doctor").out
        self.assertIn("  division: unknown", out.splitlines())
        self.assertNotIn("in effect", out)


if __name__ == "__main__":
    unittest.main()
