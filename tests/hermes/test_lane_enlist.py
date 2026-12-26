"""One call with two or more checked pieces of work: the plugin enlists a sub-coordinator for them."""

from __future__ import annotations

import json
import sqlite3
import unittest
from contextlib import closing
from typing import Any

from swarm_board.core.division import form_lanes
from swarm_board.core.member_groups import member_groups
from swarm_board.core.models import MAX_POST_BYTES, MemberSpec
from swarm_board.hermes.lane_brief import lane_brief
from tests.hermes.test_division import checker, member
from tests.hermes.test_division_answers import AnswerCase
from tests.hermes.test_hooks import LEAD, LEAD_CONV
from tests.hermes.test_route_middleware_modes import _mmap, _opt

LEADER = "orchestrator-1"


def pieces(count: int, first: int = 1, **more: Any) -> list[dict[str, Any]]:
    """`count` producers, then the checker of each."""
    numbers = range(first, first + count)
    return [
        *(member(f"coder-{n}", **more) for n in numbers),
        *(checker(f"rev-{n}", f"Check @coder-{n}.") for n in numbers),
    ]


class LaneCase(AnswerCase):
    """A Lead with the setting `lanes`, on a Hermes that starts Members three levels deep."""

    division: str | None = "lanes"

    lane_size: int | None = 4  # so that two pieces are enough; None is the default

    def configure(self, division: object, **delegation: Any) -> None:
        super().configure(division, **{"max_spawn_depth": 3, **delegation})
        if self.lane_size is not None:
            self.ctx.set_setting("lane_size", self.lane_size)

    def brief_of(self, name: str) -> str:
        found = self.core().get_member(self.sid, name)
        assert found is not None
        with closing(sqlite3.connect(self.db_path)) as conn:
            row = conn.execute(
                "SELECT text, mentions_json FROM messages WHERE swarm_id = ? AND seq = ?",
                (self.sid, found.brief_seq),
            ).fetchone()
        self.assertEqual(row[1], json.dumps([name]), "a brief calls its own Member only")
        return str(row[0])

    def briefs(self) -> dict[str, str]:
        with closing(sqlite3.connect(self.db_path)) as conn:
            return dict(
                conn.execute(
                    "SELECT m.name, p.text FROM members m JOIN messages p "
                    "ON p.swarm_id = m.swarm_id AND p.seq = m.brief_seq"
                )
            )


class TestTheSubCoordinator(LaneCase):
    def test_the_plugin_enlists_it_last_and_it_leads_the_producers(self) -> None:
        answer = self.begin(*pieces(2))
        self.assertEqual(
            self.managers(),
            {"coder-1": LEADER, "coder-2": LEADER, "rev-1": "coder-1", "rev-2": "coder-2"},
        )
        self.assertEqual(answer["lanes"], [{"lead": LEADER, "members": ["coder-1", "coder-2"]}])
        self.assertEqual([g["lead"] for g in answer["groups"]], ["coder-1", "coder-2"])
        shown = answer["members"][-1]
        self.assertEqual((shown["name"], shown["role"]), (LEADER, "sub-coordinator"))
        stored = self.core().get_member(self.sid, LEADER)
        assert stored is not None
        self.assertEqual((stored.role, stored.option_hint, stored.manager), ("scout", "orchestrate", None))

    def test_the_lead_starts_it_only_and_reads_what_the_producers_do_not_know(self) -> None:
        answer = self.begin(*pieces(2))
        (envelope,) = answer["brief_envelopes"]
        self.assertEqual((envelope["member"], envelope["role"]), (LEADER, "sub-coordinator"))
        self.assertIn(f"You are @{LEADER} (sub-coordinator).", envelope["header"])
        self.assertEqual(
            answer["next_step"],
            "Nothing was started yet. The producers of a Lane read only their brief and the Board: before "
            "you start it, post what else they need, such as the worktree and its base, with @name. "
            f"Enlisted, in order: {LEADER} (brief #5). Send it with delegate_task, with its header at the "
            "start of the goal, and with its option when it has one. "
            f"Send no task for these: @{LEADER} starts @coder-1 and @coder-2; @coder-1 starts @rev-1; "
            "@coder-2 starts @rev-2. You get one result for each Lane, when all of it is checked.",
        )

    def test_a_later_call_gets_a_lane_of_its_own_beside_who_stays_direct(self) -> None:
        self.begin(*pieces(2))
        answer = self.enlist(*pieces(2, first=8), member("scout-1", "Look around.", "scout"))
        self.assertEqual(answer["lanes"], [{"lead": "orchestrator-2", "members": ["coder-8", "coder-9"]}])
        self.assertEqual(self.envelopes(answer), ["scout-1", "orchestrator-2"])
        self.assertIn("You get one result for each Lane, when all of it is checked.", answer["next_step"])

    def test_one_piece_of_work_needs_nobody_above_its_producer(self) -> None:
        answer = self.begin(*pieces(1))
        self.assertNotIn("lanes", answer)
        self.assertEqual(self.managers(), {"rev-1": "coder-1"})
        self.assertIn("You get one result for each group, when all is checked.", answer["next_step"])

    def test_a_group_beside_a_lane_reports_to_the_lead(self) -> None:
        more = [
            member("docs", workspace_policy="paths", owned_paths=["docs"]),
            checker("rev-docs", "Check @docs."),
        ]
        self.begin(*pieces(2))
        answer = self.enlist(*more)
        self.assertIn("You get one result for each group", answer["next_step"])
        self.again()
        parts = [{"slice": f"Part {n}."} for n in range(5)]
        slices = {"name": "ui", "brief": "Build.", "tasks": parts, "workspace_policy": "worktree"}
        self.begin(member("docs"))
        answer = self.enlist(*pieces(2), slices, checker("rev-ui", "Check @ui-1."))
        self.assertEqual(answer["lanes"][0]["members"], ["coder-1", "coder-2"])
        self.assertIn(
            "You get one result for each Lane and for each group outside of one, when all of it is checked.",
            answer["next_step"],
        )

    def test_a_refused_call_enlists_nobody(self) -> None:
        self.begin(member("docs"))
        twice = [*pieces(2), checker("rev-1", "Check @coder-1.")]
        refused = self.ctx.call_as_lead(
            "swarm_admin", {"action": "enlist", "members": twice}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertFalse(refused["ok"])
        self.assertEqual({m.name for m in self.core().list_members(self.sid)}, {"coordinator", "docs"})


class TestTheSeats(LaneCase):
    """The Lead did not ask for a sub-coordinator, so it is never what does not fit."""

    def limit(self, seats: int) -> None:
        self.ctx.config["plugins"]["entries"]["swarm-board"]["settings"]["max_live_members"] = seats

    def test_a_full_swarm_has_room_for_two_of_them(self) -> None:
        self.limit(20)
        self.ctx.set_setting("lane_size", 10)
        answer = self.begin(*pieces(10))
        self.assertEqual(len(answer["lanes"]), 2)
        self.assertEqual(answer["seats"], {"limit": 20, "used": 20, "free": 0})
        self.assertEqual(self.admin("status")["seats"], {"limit": 20, "used": 20, "free": 0})

    def test_a_later_call_counts_none(self) -> None:
        self.limit(8)
        self.begin(*pieces(2))
        self.assertEqual(self.enlist(*pieces(2, first=8))["seats"], {"limit": 8, "used": 8, "free": 0})
        self.assertEqual(len([m for m in self.core().list_members(self.sid) if m.role == "scout"]), 2)

    def test_a_refusal_counts_none(self) -> None:
        self.limit(7)
        self.begin(*pieces(2))
        call = {"action": "enlist", "members": pieces(2, first=8)}
        refused = self.ctx.call_as_lead("swarm_admin", call, session_id=LEAD, conversation_id=LEAD_CONV)
        self.assertEqual(refused["seats"], {"limit": 7, "used": 4, "free": 3})
        self.assertIn("This Wave needs 4 seats", refused["message"])


class TestItsRoute(LaneCase):
    def test_the_route_for_coordinating_when_there_is_one(self) -> None:
        self.configure("lanes", **_mmap([_opt("orchestrate", "m-1"), _opt("general", "m-2")], "general"))
        answer = self.begin(*pieces(2))
        self.assertEqual(answer["brief_envelopes"][0]["option"], "orchestrate")
        self.assertFalse([w for w in answer["warnings"] if LEADER in w])

    def test_else_the_default_one_without_a_warning(self) -> None:
        self.configure("lanes", **_mmap([_opt("general", "m-2")], "general"))
        answer = self.begin(*pieces(2))
        self.assertIsNone(answer["brief_envelopes"][0]["option"])
        self.assertFalse([w for w in answer["warnings"] if LEADER in w])


class TestItsBrief(LaneCase):
    def test_it_calls_nobody_and_joins_no_group(self) -> None:
        self.begin(member("api"), checker("rev-1", "Check @api."), *pieces(1, first=2))
        self.assertIn("You lead one Lane: `api`, `coder-2`.", self.brief_of(LEADER))
        members = self.core().list_members(self.sid)
        groups = member_groups(members, self.briefs(), {})
        self.assertEqual([g.members for g in groups], [("api", "rev-1"), ("coder-2", "rev-2")])

    def test_it_speaks_the_language_of_the_operator(self) -> None:
        self.ctx.config["plugins"]["entries"]["swarm-board"]["settings"]["language"] = "pt-BR"
        self.begin(*pieces(2))
        self.assertTrue(self.brief_of(LEADER).startswith("Escrito pelo plugin. "), self.brief_of(LEADER))

    def test_it_fits_whatever_the_number_of_names(self) -> None:
        for count in (2, 5, 200):
            for portuguese in (False, True):
                names = [f"{'x' * 20}-{n:03}" for n in range(count)]
                with self.subTest(count=count, portuguese=portuguese):
                    self.assertLess(len(lane_brief(names, portuguese=portuguese).encode()), MAX_POST_BYTES)

    def test_two_hundred_slices_of_one_piece_and_another_are_enlisted(self) -> None:
        """The size is one to aim at and never a refusal."""
        new = [MemberSpec(f"c-{n}", brief="Build it on @c-0.") for n in range(200)]
        checks = [MemberSpec(f"r-{n}", "verifier", brief=f"Check @c-{n}.") for n in (0, 1)]
        (lane,) = form_lanes([*new, *checks], (), {}, {"r-0": "c-0", "r-1": "c-1"}, size=8, busy=202)
        self.assertEqual(len(lane), 200)


class TestTheHeaderOfAProducer(LaneCase):
    def test_what_the_lead_reads_about_worktrees_and_shared_checkouts(self) -> None:
        self.configure("lanes", worktree_isolation=False)
        answer = self.begin(*pieces(2))
        (warning,) = answer["warnings"]
        self.assertIn("2 writer Members (coder-1, coder-2) will write to the same checkout", warning)
        self.again()
        answer = self.begin(*pieces(2, workspace_policy="worktree"))
        (note,) = [n for n in answer["notes"] if n.startswith("Declared worktree")]
        self.assertEqual(
            note,
            "Declared worktree: @coder-1, @coder-2. The plugin created and checked no folder. Before you "
            "start their Lane, create each one, and post its path and base commit with the @name of its "
            "Member.",
        )


class TestTheSetting(LaneCase):
    def test_a_host_with_too_few_levels_divides_as_before_and_the_lead_reads_why(self) -> None:
        self.configure("lanes", max_spawn_depth=2)
        answer = self.begin(*pieces(2))
        self.assertEqual(self.managers(), {"rev-1": "coder-1", "rev-2": "coder-2"})
        self.assertNotIn("lanes", answer)
        self.assertIn(
            "No Lane was formed: a sub-coordinator needs delegation.max_spawn_depth of 3 or more and a route "
            "that may start subagents. Each producer starts its own checkers.",
            answer["notes"],
        )

    def test_the_swarm_keeps_what_it_began_with(self) -> None:
        for at_start, expected in (("checkers", False), ("lanes", True)):
            with self.subTest(at_start=at_start):
                self.again()
                self.configure(at_start)
                self.begin(member("docs"))
                self.assertEqual(self.history("swarm_start")[0]["division"], at_start)
                self.configure("lanes")
                self.assertEqual("lanes" in self.enlist(*pieces(2)), expected)
        self.configure("checkers")
        self.assertNotIn("lanes", self.enlist(*pieces(2, first=8)))

    def test_workers_without_checkers_get_one_note(self) -> None:
        note = "Enlist the checkers in the same call, and each producer starts its own."
        self.assertIn(note, self.begin(member("api"), member("docs"))["notes"])
        self.assertNotIn(note, self.enlist(member("site"))["notes"])
        self.assertNotIn(note, self.enlist(*pieces(2))["notes"])
        self.again()
        self.configure("checkers")
        self.assertNotIn(note, self.begin(member("api"), member("docs"))["notes"])

    def test_producers_that_all_lead_somebody_get_no_such_note(self) -> None:
        note = "Enlist the checkers in the same call, and each producer starts its own."
        scouts = [member(f"scout-{n}", f"Check @coder-{n}.", "scout") for n in (1, 2)]
        coders = [member("coder-1"), member("coder-2")]
        self.assertNotIn(note, self.begin(*coders, *scouts)["notes"])
        self.assertEqual(self.managers()["scout-2"], "coder-2")
        self.again()
        self.assertIn(note, self.begin(*coders, scouts[0])["notes"], "one of them leads nobody")

    def test_no_plan_thread_is_asked_for_it(self) -> None:
        self.begin(member("docs"))
        (warning,) = [w for w in self.enlist(*pieces(2))["warnings"] if w.startswith("In no Plan thread")]
        self.assertNotIn(LEADER, warning)


if __name__ == "__main__":
    unittest.main()
