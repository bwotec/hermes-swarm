"""The Lead's summary names the Groups that have something new, in the room that everything else leaves."""

from __future__ import annotations

from dataclasses import replace

from swarm_board.core.member_groups import MemberGroup
from swarm_board.core.models import COORDINATOR_NAME
from swarm_board.core.projection import SwarmSnapshot
from swarm_board.hermes import hooks
from tests.hermes.test_failure_reason_641 import CASES, FailureCase, FullSummaryCase
from tests.hermes.test_hooks import LEAD, LEAD_CONV

LONG = "A title that goes on and on " * 8


class TestTheLines(FailureCase):
    def begin(self) -> None:
        """Two pieces of work, a direct Member, and one post that calls the Lead."""
        self.ctx.set_setting("max_live_members", 40)
        roles = {"dev": "worker", "rev": "verifier", "scout": "scout"}
        briefs = {
            "dev-1": "Build it.",
            "dev-2": "Build it.",
            "rev-1": "Check @dev-1.",
            "rev-2": "Check @dev-1.",
            "scout-1": "Look around.",
        }
        tasks = [{"title": "The parser", "owner": "dev-1"}, {"title": "dev-2", "owner": "dev-2"}]
        started = self.admin(
            "start",
            title="Work",
            plan={"threads": [{"title": "Build", "tasks": tasks}]},
            members=[{"name": n, "role": roles[n.split("-", 1)[0]], "brief": b} for n, b in briefs.items()],
        )
        self.sid = started["swarm_id"]

    def said(self, name: str, text: str, number: int) -> int:
        self.spawn(f"sa-{number}", f"child-{number}", goal=f"[swarm:{self.sid} member:{name}] Work.")
        return int(self.post(text, f"sa-{number}", f"child-{number}")["seq"])

    def group_lines(self) -> list[str]:
        return [line for line in self.summary().splitlines() if line.startswith("- Group ")]

    def read(self) -> None:
        self.ctx.call_as_lead("swarm_read", {}, session_id=LEAD, conversation_id=LEAD_CONV)

    def test_a_group_with_a_new_post_has_one_line_until_the_lead_reads_it(self) -> None:
        self.begin()
        self.read()
        self.said("dev-1", "[checkpoint] half of it", 11)
        self.assertEqual(self.summary(), "", "news alone asks nothing of the Lead")
        self.said("rev-1", "[checkpoint] @coordinator the goal is unclear", 12)
        other = self.said("dev-2", "[checkpoint] going on", 13)
        self.said("scout-1", "[checkpoint] nothing yet", 14)
        self.assertEqual(
            self.group_lines(),
            [
                f"- Group @dev-2: 1 running; newest post #{other}.",
                f'- Group "The parser" (@dev-1): 2 running, 1 waiting; newest post #{other - 1}.',
            ],
        )
        self.read()
        self.assertEqual(self.summary(), "")

    def test_the_group_that_is_blocked_comes_first(self) -> None:
        self.begin()
        self.read()
        self.said("dev-1", "@coordinator I stop here", 11)
        self.stop(11, "completed")
        self.said("dev-2", "[checkpoint] going on", 13)
        first, second = self.group_lines()
        self.assertIn("1 blocked, 2 waiting; ", first)
        self.assertIn("@dev-2", second)

    def test_without_a_group_of_two_the_summary_is_the_one_of_today(self) -> None:
        self.start_team(2)
        self.post("@coordinator look", "sa-1", "child-1")
        self.assertIn("unread @coordinator", self.summary())
        self.assertEqual(self.group_lines(), [])


class TestNothingIsCutForThem(FullSummaryCase):
    def with_groups(self, snapshot: SwarmSnapshot, title: str | None) -> SwarmSnapshot:
        """Every Member in a Group of two with news: the Lead has read nothing."""
        names = [m.name for m in snapshot.members if m.name != COORDINATOR_NAME]
        groups = tuple(MemberGroup(title, tuple(names[i : i + 2])) for i in range(0, len(names), 2))
        posts = {m: f.latest_post for m, f in snapshot.facts.items() if f.latest_post is not None}
        one = next(post for name, post in posts.items() if name != COORDINATOR_NAME)
        facts = {
            name: replace(fact, latest_post=fact.latest_post or replace(one, author=name, seq=one.seq + i))
            for i, (name, fact) in enumerate(snapshot.facts.items())
        }
        return replace(snapshot, groups=groups, facts=facts, cursors=())

    def summary_of(self, snapshot: SwarmSnapshot) -> str:
        with self.assertNoLogs(hooks.logger, "WARNING"):
            text = hooks.lead_summary(snapshot, now=int(self.ctx.clock()), stall_minutes=10)
        assert text is not None
        self.assertLessEqual(len(text), hooks.LEAD_SUMMARY_MAX_CHARS)
        return text

    def check(self, snapshot: SwarmSnapshot, title: str | None) -> list[str]:
        full = self.with_groups(snapshot, title)
        without, text = self.summary_of(replace(full, groups=())), self.summary_of(full)
        self.assertEqual(text[: len(without)], without, "a line about a Group changed what needs the Lead")
        added = text[len(without) :].splitlines()[1:]
        for line in added:
            self.assertTrue(line.startswith("- ") and line.endswith("."), f"cut: {line!r}")
        return added

    def test_with_every_list_full_what_needs_the_lead_is_whole(self) -> None:
        crowded = self.crowded()
        for count in (0, 1, 8, 30):
            for title in (None, "T", LONG):
                with self.subTest(failed=count, title=title):
                    failed = self.failed(CASES, count, "failed-with-a-long-name-")
                    self.check(replace(crowded, failed_members=tuple(failed)), title)

    def test_with_room_the_lines_come_whole_and_count_the_rest(self) -> None:
        self.ctx.set_setting("max_live_members", 40)
        self.start_team(1)
        self.admin("enlist", members=[{"name": f"scout-{i}", "role": "scout"} for i in range(1, 32)])
        self.post("@coordinator look", "sa-1", "child-1")
        added = self.check(self.snapshot(), LONG)
        self.assertGreaterEqual(len(added), 3)
        self.assertIn("\u2026", added[0])
        self.assertRegex(added[-1], r"^- [0-9]+ more Groups with a new post\.$")
        self.assertEqual(int(added[-1].split()[1]) + len(added) - 1, 16)
