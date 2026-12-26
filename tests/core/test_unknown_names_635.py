"""A text that somebody writes now cannot call a name that is not on the roster; nothing is stored."""

from __future__ import annotations

import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

from swarm_board.core import (
    COORDINATOR_NAME,
    MemberSpec,
    MessageDraft,
    RunBinding,
    SwarmBoard,
    SwarmSpec,
    ValidationError,
)
from swarm_board.core.models import SYSTEM_AUTHOR


class UnknownNamesCase(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory(prefix="swarm-board-635-", dir="/var/tmp")
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "swarm.db"
        self.board = SwarmBoard(self.path)

    def start(self, *members: MemberSpec, lead: str = "lead-1") -> str:
        spec = SwarmSpec(title="Demo", lead_session_id=lead, lead_conversation_id="conv-1", members=members)
        return self.board.create_swarm(spec).id

    def post(self, sid: str, text: str, author: str = COORDINATOR_NAME) -> tuple[str, ...]:
        return self.board.post_message(sid, MessageDraft(author=author, text=text)).message.mentions

    def dump(self) -> list[str]:
        with closing(sqlite3.connect(self.path)) as conn:
            return list(conn.iterdump())


class TestPost(UnknownNamesCase):
    def test_a_post_that_calls_unknown_names_is_refused_with_all_of_them(self) -> None:
        sid = self.start(MemberSpec(name="impl-1"))
        before = self.dump()
        with self.assertRaisesRegex(ValidationError, "@ghost, @impl-9$"):
            self.post(sid, "@ghost and @impl-1, then @Impl-9 and @ghost again")
        self.assertEqual(self.dump(), before)
        self.assertEqual(self.post(sid, "@impl-1 look"), ("impl-1",))

    def test_a_name_in_code_or_an_address_calls_nobody_and_is_stored(self) -> None:
        sid = self.start(MemberSpec(name="impl-1"))
        for text in ("`@ghost` is text", "~~~\n@ghost\n~~~", "me@ghost.example.invalid", "@ghost/core 1.2"):
            with self.subTest(text=text):
                self.assertEqual(self.post(sid, text), ())

    def test_a_system_post_is_not_checked(self) -> None:
        sid = self.start(MemberSpec(name="impl-1"))
        self.assertEqual(self.post(sid, "@ghost @impl-1 notice", author=SYSTEM_AUTHOR), ("impl-1",))


class TestWave(UnknownNamesCase):
    def test_a_start_with_one_wrong_brief_starts_no_swarm(self) -> None:
        self.start(MemberSpec(name="impl-1"))
        before = self.dump()
        with self.assertRaisesRegex(ValidationError, "@ghost, @rev-9$"):
            self.start(
                MemberSpec(name="impl-1", brief="Hand over to @rev-1."),
                MemberSpec(name="impl-2", brief="Ask @ghost."),
                MemberSpec(name="rev-1", role="verifier", brief="Check @impl, then @rev-9."),
                lead="lead-2",
            )
        self.assertEqual(self.dump(), before)

    def test_an_enlist_with_one_wrong_brief_enlists_nobody(self) -> None:
        sid = self.start(MemberSpec(name="impl-1"))
        self.board.update_plan(sid, {"threads": [{"title": "Build", "tasks": []}]})
        before = self.dump()
        with self.assertRaisesRegex(ValidationError, "@ghost$"):
            self.board.enlist_members(
                sid,
                (
                    MemberSpec(name="impl-2", brief="Work with @impl-1.", thread="Build"),
                    MemberSpec(name="impl-3", brief="Work with @ghost.", thread="Build"),
                ),
            )
        self.assertEqual(self.dump(), before)

    def test_a_brief_may_call_every_name_of_its_wave(self) -> None:
        sid = self.start(MemberSpec(name="impl-1", brief="Then @rev-1."), MemberSpec(name="rev-1"))
        wave = (MemberSpec(name="qa-1", brief="After @impl-1 and @docs-1."), MemberSpec(name="docs-1"))
        self.board.enlist_members(sid, wave)
        called = [m.mentions for m in self.board.read_messages(sid).messages]
        self.assertEqual(called, [("impl-1", "rev-1"), ("qa-1", "impl-1", "docs-1")])


class TestWarnings(UnknownNamesCase):
    def warn(self, sid: str, text: str, author: str = COORDINATOR_NAME) -> tuple[str, ...]:
        return self.board.post_message(sid, MessageDraft(author=author, text=text)).warnings

    def kill(self, sid: str, *names: str) -> None:
        for name in names:
            self.board.kill_member(sid, name)

    def test_a_killed_name_is_stored_and_the_writer_learns_how_to_get_a_new_slot(self) -> None:
        sid = self.start(MemberSpec(name="impl-1"), MemberSpec(name="impl-2"), MemberSpec(name="rev-1"))
        self.kill(sid, "impl-2")
        nobody = "This post reaches nobody live."
        for author, advice in (
            ("impl-1", "Ask @coordinator for a new slot."),
            (COORDINATOR_NAME, "Enlist a new Member for it."),
        ):
            with self.subTest(author=author):
                killed = f"@impl-2 is killed and gets no work. {advice}"
                self.assertEqual(self.warn(sid, "@impl-2 fix this", author), (nobody, killed))
                self.assertEqual(self.warn(sid, "@impl-2 @rev-1 fix this", author), (killed,))
                self.assertEqual(self.warn(sid, "@impl-2 @all fix this", author), (killed,))
        self.assertEqual(self.warn(sid, "@impl-1 @impl-2 note to myself", "impl-1")[0], nobody)
        self.assertEqual(self.warn(sid, "nobody is called"), ())
        self.kill(sid, "impl-1", "rev-1")
        self.assertEqual(self.warn(sid, "@all done"), (nobody,))

    def test_a_large_killed_group_gives_a_count_and_a_few_names(self) -> None:
        names = [f"impl-{i}" for i in range(1, 9)]
        sid = self.start(*(MemberSpec(name=name) for name in names))
        self.kill(sid, *names[1:4])
        self.assertIn("@impl-2, @impl-3, @impl-4 are killed and get no work.", self.warn(sid, "@impl go")[0])
        self.kill(sid, *names[4:])
        result = self.board.post_message(sid, MessageDraft(author=COORDINATOR_NAME, text="@impl go"))
        self.assertEqual(
            result.warnings,
            (
                "7 Members (@impl-2, @impl-3, @impl-4, ...) are killed and get no work. "
                "Enlist a new Member for it.",
            ),
        )
        self.assertEqual((result.message.mentions, result.killed_mentions), (("impl-1",), tuple(names[1:])))

    def test_a_stopped_name_is_for_the_lead_to_continue(self) -> None:
        sid = self.start(MemberSpec(name="impl-1"), MemberSpec(name="impl-2"))
        self.board.bind_member_run(sid, "impl-2", RunBinding(subagent_id="sa-2", child_session_id="c-2"))
        self.board.finish_member_run("c-2")
        self.assertEqual(
            self.warn(sid, "@impl-2 one more thing"),
            (
                "@impl-2 is stopped and reads this only after you resume it with "
                "delegate_task(action='continue'). When that is not available, enlist a new Member.",
            ),
        )
        self.assertEqual(
            self.warn(sid, "@impl-2 one more thing", "impl-1"),
            (
                "@impl-2 is stopped and reads this only after the Lead resumes it. "
                "Ask @coordinator to do that.",
            ),
        )

    def test_a_full_name_that_begins_other_names_says_whom_it_reached(self) -> None:
        sid = self.start(*(MemberSpec(name=name) for name in ("ab", "ab-1", "ab-2", "abc-1")))
        self.assertEqual(self.post(sid, "@ab go"), ("ab",))
        self.assertEqual(
            self.warn(sid, "@ab go"),
            ("@ab is one Member, not a group. Reached: @ab. Not reached: @ab-1, @ab-2.",),
        )
        self.assertEqual(
            self.warn(sid, "@ab @ab-1 go"),
            ("@ab is one Member, not a group. Reached: @ab. Not reached: @ab-2.",),
        )
        for text in ("@ab @ab-1 @ab-2 go", "@ab @all go", "@ab-1 go", "`@ab` go"):
            self.assertEqual(self.warn(sid, text), (), text)
        self.assertEqual(
            self.warn(sid, "@ab go", "ab-1"),
            ("@ab is one Member, not a group. Reached: @ab. Not reached: @ab-2.",),
        )
        self.kill(sid, "ab", "ab-2")
        self.assertEqual(self.post(sid, "@ab go"), ())
        self.assertEqual(
            self.warn(sid, "@ab go"),
            (
                "This post reaches nobody live.",
                "@ab is killed and gets no work. Enlist a new Member for it.",
                "@ab is one Member, not a group. Reached: nobody. Not reached: @ab-1.",
            ),
        )

    def test_a_group_of_more_than_one_level_says_whom_it_reached(self) -> None:
        sid = self.start(*(MemberSpec(name=name) for name in ("ab-1", "ab-2", "ab-c-1", "ab_c-1")))
        self.assertEqual(self.post(sid, "@ab go"), ("ab-1", "ab-2", "ab-c-1"))
        said = ("@ab is a group of more than one level. It reached @ab-1, @ab-2, @ab-c-1.",)
        self.assertEqual(self.warn(sid, "@ab go"), said)
        self.assertEqual(self.warn(sid, "@ab-c go"), ())
        self.assertEqual(self.warn(sid, "@ab @all go"), ())
        self.kill(sid, "ab-c-1")
        self.assertEqual(len(self.warn(sid, "@ab go")), 1)

    def test_the_warnings_of_a_brief_come_back_one_line_for_each_kind(self) -> None:
        names = [f"impl-{i}" for i in range(1, 9)]
        heard: list[str] = []
        sid = self.board.create_swarm(
            SwarmSpec(
                title="Demo",
                lead_session_id="lead-1",
                lead_conversation_id="conv-1",
                members=(MemberSpec(name="rev", brief="Check @rev, not #9."), MemberSpec(name="rev-1")),
            ),
            warnings=heard,
        ).id
        self.assertEqual(
            heard,
            [
                "Brief of @rev: @rev is one Member, not a group. Reached: @rev. Not reached: @rev-1.",
                "Brief of @rev: Not cited: #9. No earlier post has that number. "
                "For an issue or a pull request write: issue 9",
            ],
        )
        self.board.enlist_members(sid, [MemberSpec(name=name) for name in names], max_live_members=20)
        self.kill(sid, *names)
        long = " ".join(f"@{letter * 25}" for letter in "abcdef")
        self.board.enlist_members(
            sid,
            [MemberSpec(name="qa-1", brief=f"After @impl. {long}"), MemberSpec(name="qa-2", brief="Plain.")],
            warnings=heard,
        )
        self.assertEqual(len(heard), 2)
        self.assertTrue(heard[0].startswith("Brief of @qa-1: 8 Members (@impl-1, @impl-2, @impl-3, ...) are"))
        self.assertTrue(heard[1].startswith("Brief of @qa-1: 6 names (@aaaaaaaaaaaaaaaaaaaaaaaaa, "))


if __name__ == "__main__":
    unittest.main()
