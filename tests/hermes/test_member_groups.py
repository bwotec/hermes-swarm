"""A group in `members`: one shared brief and one slice for each Member, checked as one Wave."""

from __future__ import annotations

import json
import sqlite3
import unittest
from contextlib import closing
from typing import Any

from swarm_board.core import MemberDispatch, ReadQuery
from swarm_board.core.projection import read_snapshot
from swarm_board.hermes.groups import BRIEF_TO_WRITE
from swarm_board.hermes.tools import (
    ADMIN_STATUS_LIMIT_BYTES,
    READ_RESULT_BUDGET_CHARS,
    SWARM_ADMIN_SCHEMA,
)
from tests.hermes.fake_ctx import pre_llm_call_payload, subagent_stop_payload
from tests.hermes.test_hooks import LEAD, LEAD_CONV
from tests.hermes.test_open_requests_640 import OpenRequestCase
from tests.hermes.test_refusals import RefusalCase, member
from tests.hermes.test_restart_recovery_677 import write_lock

SHARED = "Move the tests of one folder to the new helper. Done when they pass."
FRESH = {"session_id": "fresh-lead", "conversation_id": "fresh-conv"}


def part(text: str, *paths: str, **extra: Any) -> dict[str, Any]:
    return {"slice": text, **({"owned_paths": list(paths)} if paths else {}), **extra}


def group(*tasks: dict[str, Any], **extra: Any) -> dict[str, Any]:
    return {"name": "mover", "option": "code", "brief": SHARED, "tasks": list(tasks), **extra}


TWO = (part("tests/core", "tests/core", task="Core tests"), part("tests/api", "tests/api", task="API tests"))


class GroupCase(RefusalCase):
    def start_with(self, *members: dict[str, Any], **extra: Any) -> dict[str, Any]:
        args = {"action": "start", "title": "Fresh", "members": list(members), **extra}
        return self.lead("swarm_admin", args, **FRESH)

    def enlist(self, *members: dict[str, Any]) -> dict[str, Any]:
        return self.admin({"action": "enlist", "members": list(members)})

    def brief_of(self, sid: str, name: str) -> str:
        found = self.core().get_member(sid, name)
        assert found is not None and found.brief_seq is not None
        page = self.core().read_messages(sid, query=ReadQuery(seqs=(found.brief_seq,)))
        self.assertEqual(page.messages[0].mentions[0], name)
        return page.messages[0].text

    def plan_of(self, sid: str) -> dict[str, Any]:
        swarm = self.core().get_swarm(sid)
        assert swarm is not None
        return dict(swarm.plan)

    def names(self) -> list[str]:
        return [m.name for m in self.core().list_members(self.sid)]


class TestSlices(GroupCase):
    def test_start_makes_one_member_for_each_slice_in_order(self) -> None:
        started = self.start_with(group(*TWO), member("rev-1", role="verifier"))
        self.assertTrue(started["ok"], started)
        sid = started["swarm_id"]
        want = [("mover-1", ["tests/core"]), ("mover-2", ["tests/api"]), ("rev-1", [])]
        self.assertEqual([(m["name"], m["owned_paths"]) for m in started["members"]], want)
        self.assertEqual([m["workspace_policy"] for m in started["members"]], ["paths", "paths", "inherit"])
        self.assertEqual([m["option_hint"] for m in started["members"]], ["code", "code", None])
        self.assertEqual([e["brief_seq"] for e in started["brief_envelopes"]], [1, 2, 3])
        self.assertEqual(
            self.brief_of(sid, "mover-2"), f"{SHARED}\n\nSlice 2 of 2, for mover-2 only:\ntests/api"
        )
        self.assertNotIn("tests/api", self.brief_of(sid, "mover-1"))
        self.assertEqual(
            self.plan_of(sid)["threads"],
            [
                {
                    "title": "mover",
                    "tasks": [
                        {"title": "Core tests", "owner": "mover-1"},
                        {"title": "API tests", "owner": "mover-2"},
                    ],
                }
            ],
        )
        self.assertIn("Your write set: tests/core", started["brief_envelopes"][0]["header"])

    def test_the_plan_of_the_call_keeps_what_it_has(self) -> None:
        plan = {
            "goal": "Ship",
            "threads": [{"id": "T1", "title": "Tests", "tasks": [{"title": "Core tests"}]}],
        }
        started = self.start_with(group(*TWO, thread="Tests"), plan=plan)
        self.assertTrue(started["ok"], started)
        tasks = [{"title": "Core tests", "owner": "mover-1"}, {"title": "API tests", "owner": "mover-2"}]
        self.assertEqual(
            self.plan_of(started["swarm_id"]),
            {"goal": "Ship", "threads": [{"id": "T1", "title": "Tests", "tasks": tasks}]},
        )

    def test_a_plan_that_names_the_owners_gets_no_second_task(self) -> None:
        tasks = [{"title": "One", "owner": "mover-1"}, {"title": "Two", "owner": "mover-2"}]
        plan = {"threads": [{"title": "Tests", "tasks": tasks}]}
        started = self.start_with(group(part("a", "a"), part("b", "b")), plan=plan)
        self.assertTrue(started["ok"], started)
        self.assertEqual(self.plan_of(started["swarm_id"]), plan)

    def test_enlist_places_each_slice_in_the_plan(self) -> None:
        self.admin({"action": "plan", "plan": {"threads": [{"title": "Tests", "tasks": []}]}})
        self.assertTrue(self.enlist(group(*TWO, thread="Tests"))["ok"])
        self.assertTrue(self.enlist(group(part("docs", "docs")))["ok"])
        self.assertEqual(
            self.plan_of(self.sid)["threads"],
            [
                {
                    "title": "Tests",
                    "tasks": [
                        {"title": "Core tests", "owner": "mover-1"},
                        {"title": "API tests", "owner": "mover-2"},
                    ],
                },
                {"title": "mover", "tasks": [{"title": "mover-3", "owner": "mover-3"}]},
            ],
        )

    def test_numbers_that_were_ever_used_are_left_out(self) -> None:
        self.enlist(member("mover-1"), member("mover-3"))
        self.admin({"action": "kill", "member": "mover-3"})
        added = self.enlist(group(*TWO), member("mover-4"))
        self.assertEqual([m["name"] for m in added["members"]], ["mover-2", "mover-5", "mover-4"], added)

    def test_a_brief_may_call_the_others_of_the_group(self) -> None:
        added = self.enlist(group(part("a", "a"), part("Wait for @mover-1.", "b")))
        self.assertTrue(added["ok"], added)
        self.assertIn("Wait for @mover-1.", self.brief_of(self.sid, "mover-2"))

    def test_the_label_follows_the_language_of_the_plugin(self) -> None:
        self.ctx.set_setting("language", "pt-BR")
        self.assertTrue(self.enlist(group(*TWO))["ok"])
        self.assertIn("\n\nParte 1 de 2, só para mover-1:\ntests/core", self.brief_of(self.sid, "mover-1"))


class TestEqualReaders(GroupCase):
    def test_n_gives_readers_with_the_same_brief(self) -> None:
        added = self.enlist({"name": "eye", "role": "verifier", "brief": "Try to break it.", "n": 3})
        self.assertTrue(added["ok"], added)
        self.assertEqual([m["name"] for m in added["members"]], ["eye-1", "eye-2", "eye-3"])
        self.assertEqual({self.brief_of(self.sid, f"eye-{i}") for i in (1, 2, 3)}, {"Try to break it."})
        one = self.enlist({"name": "solo", "role": "scout", "brief": "Look.", "n": 1})
        self.assertEqual([m["name"] for m in one["members"]], ["solo-1"])

    def test_a_null_n_or_tasks_is_the_explicit_form(self) -> None:
        added = self.enlist(member("plain", n=None, tasks=None))
        self.assertEqual([m["name"] for m in added["members"]], ["plain"])


class TestTwoRolesInOneCall(GroupCase):
    def groups_of(self, *members: dict[str, Any]) -> list[tuple[str | None, tuple[str, ...]]]:
        started = self.start_with(*members)
        self.assertTrue(started["ok"], started)
        snapshot = read_snapshot(self.core().db, started["swarm_id"], include_briefs=True)
        assert snapshot is not None
        return [(found.title, found.members) for found in snapshot.groups]

    def test_workers_and_checkers_with_one_name_and_brief_are_two_groups(self) -> None:
        checkers = group(part("a"), part("b"), role="verifier", option="review")
        want = [("mover", ("mover-1", "mover-2")), ("mover", ("mover-3", "mover-4"))]
        self.assertEqual(self.groups_of(group(part("c", "c"), part("d", "d")), checkers), want)

    def test_they_are_also_when_the_checkers_come_first(self) -> None:
        checkers = group(part("a"), part("b"), role="verifier", option="review")
        want = [("mover", ("mover-3", "mover-4")), ("mover", ("mover-1", "mover-2"))]
        self.assertEqual(self.groups_of(checkers, group(part("c", "c"), part("d", "d"))), want)

    def test_one_checker_numbered_before_one_worker(self) -> None:
        checker = group(part("a"), role="verifier", option="review")
        self.assertEqual(self.groups_of(checker, group(part("b", "b"))), [(None, ("mover-2",))])

    def test_equal_readers_of_two_roles_are_two_groups(self) -> None:
        readers = [
            {"name": "reader", "role": role, "brief": "Read the guide.", "n": 2}
            for role in ("verifier", "scout")
        ]
        want = [("reader", ("reader-1", "reader-2")), ("reader", ("reader-3", "reader-4"))]
        self.assertEqual(self.groups_of(*readers), want)


class TestOneBadSliceStoresNothing(GroupCase):
    def test_every_refusal_of_a_group(self) -> None:
        self.ctx.set_setting("max_live_members", 6)
        self.admin({"action": "plan", "plan": {"threads": [{"title": "Tests", "tasks": []}]}})
        reader = {"name": "eye", "role": "scout", "brief": "Look."}
        own = "Give each slice the paths that only its Member may create, change or delete"
        apart = "Give each slice paths of its own."
        slice_step = "Say in it what this one Member does."
        label_step = "Give the Plan task a label, or leave task out: it then gets the name of the Member."
        correct = "Nothing was changed: correct it and call again."
        rows: list[tuple[str, dict[str, Any], str, str, str]] = [
            (
                "both",
                {**reader, "n": 2, "tasks": [part("a")]},
                "validation_error",
                "members[1] has tasks and n",
                "Give tasks for slices, or n for equal readers.",
            ),
            (
                "n writers",
                {"name": "mover", "brief": SHARED, "n": 2},
                "validation_error",
                "members[1] asks for equal writers",
                "Give each worker its slice in tasks, or make them verifier or scout.",
            ),
            (
                "n is 0",
                {**reader, "n": 0},
                "validation_error",
                "members[1].n must be a whole number",
                correct,
            ),
            ("n is true", {**reader, "n": True}, "validation_error", "n must be a whole number", correct),
            (
                "n is huge",
                {**reader, "n": 10**5000},
                "validation_error",
                "members[1].n is more than the 6 live Members that a Swarm takes",
                correct,
            ),
            (
                "n over the limit by one",
                {**reader, "n": 7},
                "validation_error",
                "members[1].n is more than the 6 live Members that a Swarm takes",
                correct,
            ),
            ("no slices", group(), "validation_error", "members[1].tasks must be a list", correct),
            ("tasks is text", {**group(), "tasks": "a"}, "validation_error", "tasks must be a list", correct),
            (
                "slice is text",
                {**group(), "tasks": ["a"]},
                "validation_error",
                "tasks[0] must be an",
                correct,
            ),
            (
                "blank slice",
                group(TWO[0], part(" ", "b")),
                "validation_error",
                "members[1].tasks[1].slice is empty",
                slice_step,
            ),
            (
                "empty task",
                group(TWO[0], part("b", "b", task="")),
                "validation_error",
                "members[1].tasks[1].task is empty",
                label_step,
            ),
            (
                "task of spaces",
                group(TWO[0], part("b", "b", task="   ")),
                "validation_error",
                "members[1].tasks[1].task is empty",
                label_step,
            ),
            (
                "unknown field",
                group(TWO[0], part("b", "b", brief="x")),
                "validation_error",
                "members[1].tasks[1] does not take: brief.",
                "use one of: slice, task, owned_paths.",
            ),
            (
                "paths for the whole group",
                group(*TWO, owned_paths=["tests"]),
                "validation_error",
                "members[1] is a group, and owned_paths belongs to one slice",
                "Move it into the entries of tasks.",
            ),
            (
                "task for the whole group",
                {**reader, "n": 2, "task": "Look"},
                "validation_error",
                "members[1] is a group, and task belongs to one slice",
                "Move it into the entries of tasks.",
            ),
            (
                "blank thread",
                group(*TWO, thread=" "),
                "validation_error",
                "members[1].thread must be a non-empty string",
                correct,
            ),
            (
                "writer without paths",
                group(TWO[0], part("b")),
                "validation_error",
                "members[1].tasks[1] has no owned_paths",
                f'{own}, or set workspace_policy "worktree" for the group.',
            ),
            (
                "same paths",
                group(part("a", "src"), part("b", "src/api")),
                "conflict",
                "Write sets overlap: @mover-1 'src' and @mover-2 'src/api'.",
                apart,
            ),
            (
                "same paths, each in a worktree",
                group(part("a", "src"), part("b", "SRC/"), workspace_policy="worktree"),
                "conflict",
                "Write sets overlap",
                apart,
            ),
            (
                "paths of a Member of the call",
                group(part("a", "lib/x")),
                "conflict",
                "Write sets overlap: @other-1 'lib' and @mover-1 'lib/x'.",
                "Give each Member disjoint paths, or dispatch them one writer per Wave or in separate "
                "worktrees.",
            ),
            (
                "task twice",
                group(part("a", "a", task="Same"), part("b", "b", task="Same")),
                "validation_error",
                "'Same' in thread 'mover' is already owned by 'mover-1'",
                'Name another task, or first give this one another owner with swarm_admin(action="plan").',
            ),
            (
                "too long together",
                group(TWO[0], part("x" * 4060, "b")),
                "validation_error",
                "The brief of @mover-2 has ",
                "Shorten it, and put the rest into the goal of its delegate_task or into posts.",
            ),
            (
                "no shared brief",
                group(*TWO, brief=" "),
                "validation_error",
                "No public brief: @mover-1, @mover-2.",
                "its goal, and when it is done.",
            ),
            (
                "the placeholder as shared brief",
                group(*TWO, brief=f" {BRIEF_TO_WRITE}\n"),
                "validation_error",
                "No public brief: @mover-1, @mover-2.",
                "its goal, and when it is done.",
            ),
            (
                "seats",
                {**reader, "n": 6},
                "conflict",
                "This Wave needs 7 seats and 4 of 6 are free",
                "none is finished with its work accepted and nobody waiting.",
            ),
            (
                "unknown name",
                group(TWO[0], part("Ask @ghost.", "b")),
                "unknown_name",
                "",
                "",
            ),
        ]
        other = member(
            "other-1", role="worker", workspace_policy="paths", owned_paths=["lib"], thread="Tests"
        )
        before = (self.core().get_swarm(self.sid), self.names())
        for label, entry, error, problem, step in rows:
            with self.subTest(label):
                self.assert_refused(self.enlist(other, entry), error, problem, step)
                self.assertEqual((self.core().get_swarm(self.sid), self.names()), before)

    def test_a_group_needs_a_name_that_leaves_room_for_the_numbers(self) -> None:
        for name, problem, use in (
            (None, "members[0] is a group without a name", "coder"),
            ("Dr. Foo!", "Invalid member name 'Dr. Foo!'", "dr-foo"),
            ("all", "'all' is reserved", "coder"),
            ("coordinator", "reserved for the Lead", "coder"),
            ("a7", "A group name needs two consecutive ASCII letters", "coder"),
            ("a" * 22, "A group name has at most 21 characters", "a" * 21),
        ):
            with self.subTest(name=name):
                answer = self.enlist(group(*TWO, name=name))
                step = f"Use {use}: its Members become {use}-1, {use}-2."
                self.assert_refused(answer, "validation_error", problem, step)
        self.assertTrue(self.enlist(group(*TWO, name="a" * 21))["ok"])

    def dump(self) -> str:
        with closing(sqlite3.connect(self.ctx.db_path)) as conn:
            return "\n".join(conn.iterdump())

    def test_a_missing_brief_and_a_blank_task_are_refused_alike_at_both(self) -> None:
        label = "Give the Plan task a label, or leave task out: it then gets the name of the Member."
        empty = "members[0].tasks[1].task is empty"
        brief = "No public brief: @mover-1, @mover-2."
        done = "its goal, and when it is done."
        rows = [
            (group(TWO[0], part("b", "b", task="")), empty, label),
            (group(TWO[0], part("b", "b", task=" \t")), empty, label),
            (group(*TWO, brief=BRIEF_TO_WRITE), brief, done),
            (group(*TWO, brief=""), brief, done),
            (
                {"name": "eye", "role": "scout", "n": 2, "brief": BRIEF_TO_WRITE},
                "No public brief: @eye-1, @eye-2.",
                done,
            ),
        ]
        before = self.dump()
        for call in (self.start_with, self.enlist):
            for wave, problem, step in rows:
                with self.subTest(call.__name__, problem=problem):
                    self.assert_refused(call(wave), "validation_error", problem, step)
                    self.assertEqual(self.dump(), before)

    def test_only_a_task_that_is_absent_or_null_gets_the_name_of_the_member(self) -> None:
        started = self.start_with(group(part("a", "a", task=None), part("b", "b")))
        tasks = [{"title": name, "owner": name} for name in ("mover-1", "mover-2")]
        self.assertEqual(
            self.plan_of(started["swarm_id"])["threads"], [{"title": "mover", "tasks": tasks}], started
        )

    def test_a_free_form_plan_at_start_cannot_hold_the_tasks_of_slices(self) -> None:
        plans: list[dict[str, Any]] = [
            {"threads": ["Build"]},
            {"threads": {"build": "first"}},
            {"threads": "Build, then ship"},
            {"threads": [{"title": "Build", "tasks": "write it"}]},
            {"goal": "Ship", "threads": [{"title": "Build", "tasks": []}, "Ship"]},
        ]
        before = self.dump()
        for number, plan in enumerate(plans):
            with self.subTest(plan=plan):
                for wave in (group(*TWO), group(*TWO, thread="Build")):
                    self.assert_refused(
                        self.start_with(wave, plan=plan),
                        "validation_error",
                        "The threads of this plan are free-form, and the slices of a group need Plan tasks",
                        'Write each thread as {"title": "Build", "tasks": []}, or leave threads out of the '
                        "plan: the group then adds its own.",
                    )
                    self.assertEqual(self.dump(), before)
                # Without slices the same Plan is taken as it is.
                ids = {"session_id": f"free-{number}", "conversation_id": f"free-{number}"}
                eyes = {"name": "eye", "role": "scout", "n": 2, "brief": "Look."}
                args = {"action": "start", "title": "Free", "plan": plan, "members": [member("aa-1"), eyes]}
                started = self.lead("swarm_admin", args, **ids)
                self.assertTrue(started["ok"], started)
                self.assertEqual(self.plan_of(started["swarm_id"]), plan)
                before = self.dump()

    def test_the_step_about_a_free_form_plan_works(self) -> None:
        for plan in ({"threads": [{"title": "Build", "tasks": []}]}, {"goal": "Ship"}):
            with self.subTest(plan=plan):
                started = self.start_with(group(*TWO, thread="Build"), plan=plan)
                self.assertTrue(started["ok"], started)
                (thread,) = self.plan_of(started["swarm_id"])["threads"]
                self.assertEqual([t["owner"] for t in thread["tasks"]], ["mover-1", "mover-2"])
                self.lead("swarm_admin", {"action": "close"}, **FRESH)

    def test_a_task_that_a_slice_names_is_added_to_one_that_its_member_owns(self) -> None:
        plan = {"threads": [{"title": "Tests", "tasks": [{"title": "Old", "owner": "mover-1"}]}]}
        started = self.start_with(group(part("a", "a", task="New"), thread="Tests"), plan=plan)
        (thread,) = self.plan_of(started["swarm_id"])["threads"]
        self.assertEqual(
            [(t["title"], t["owner"]) for t in thread["tasks"]], [("Old", "mover-1"), ("New", "mover-1")]
        )

    def test_the_schema_says_what_a_group_needs(self) -> None:
        item = SWARM_ADMIN_SCHEMA["parameters"]["properties"]["members"]["items"]["properties"]
        self.assertIn("One Member: omit", item["name"]["description"])
        self.assertIn("A group needs one, max 21 characters", item["name"]["description"])
        self.assertIn("owns a Plan task", item["tasks"]["description"])
        self.assertIn("workers default to workspace_policy paths", item["tasks"]["description"])

    def test_a_start_with_one_bad_slice_leaves_no_swarm(self) -> None:
        answer = self.start_with(group(TWO[0], part("Ask @ghost.", "b")))
        self.assertEqual(answer["error"], "unknown_name", answer)
        status = self.lead("swarm_admin", {"action": "status"}, **FRESH)
        self.assertEqual(status["error"], "not_found")


class TestReceipt(GroupCase):
    def test_it_says_that_nothing_runs_and_what_to_do(self) -> None:
        added = self.enlist(group(*TWO), member("rev-9", role="verifier"))
        seqs = [e["brief_seq"] for e in added["brief_envelopes"]]
        self.assertEqual(
            added["next_step"],
            f"Nothing was started yet. Enlisted, in order: mover-1 (brief #{seqs[0]}), mover-2 (brief "
            f"#{seqs[1]}), rev-9 (brief #{seqs[2]}). Read the warnings first. Then send all of them in one "
            "delegate_task call: one task for each, with its header at the start of the goal, and with its "
            "option when it has one.",
        )
        self.assertFalse(any("subagent_id" in m for m in added["members"]))

    def test_an_explicit_wave_gets_it_and_an_empty_start_does_not(self) -> None:
        self.ctx.set_delegation(independent_completions=True, worktree_isolation=True)
        started = self.start_with(member("aa-1"))
        self.assertEqual(started["warnings"], [])
        self.assertTrue(
            started["next_step"].startswith(
                "Nothing was started yet. Enlisted, in order: aa-1 (brief #1). Send it with delegate_task"
            ),
            started["next_step"],
        )
        self.lead("swarm_admin", {"action": "close"}, **FRESH)
        self.assertNotIn("next_step", self.start_with())

    def test_a_later_status_names_only_those_that_are_left(self) -> None:
        self.admin({"action": "kill", "member": "rev-1"})
        self.checkin("impl-1")
        self.enlist(group(*TWO, part("docs", "docs")))
        status = self.admin({"action": "status"})
        self.assertEqual(status["not_dispatched"], ["mover-1", "mover-2", "mover-3"])
        sent = [MemberDispatch("mover-1", "sa-7"), MemberDispatch("mover-2", None)]
        self.core().record_member_dispatches(self.sid, sent)
        self.assertEqual(self.admin({"action": "status"})["not_dispatched"], ["mover-2", "mover-3"])
        self.assertNotIn("not_dispatched", self.child("swarm_read", {"action": "status"}))
        self.core().record_member_dispatches(
            self.sid, [MemberDispatch("mover-2", "sa-8"), MemberDispatch("mover-3", "sa-9")]
        )
        self.assertNotIn("not_dispatched", self.admin({"action": "status"}))

    def test_two_hundred_names_do_not_push_the_rows_out(self) -> None:
        self.ctx.set_setting("max_live_members", 300)
        name = "a-long-name-for-eyes"
        self.enlist({"name": name, "role": "scout", "brief": "Look.", "n": 200})
        status = self.admin({"action": "status"})
        self.assertEqual(status["not_dispatched_count"], 202)
        self.assertLess(len(json.dumps(status["not_dispatched"])), 700)
        self.assertGreater(len(status["roster"]), 20)


class TestTheExplicitForm(GroupCase):
    def test_a_thread_at_start_is_still_refused_outside_a_group(self) -> None:
        answer = self.start_with(group(*TWO), member("aa-1", thread="Tests"))
        self.assertEqual(answer["error"], "validation_error")
        self.assertIn("members[1] of start does not take: thread.", answer["message"])

    def test_the_same_wave_by_hand_and_as_a_group_is_the_same_wave(self) -> None:
        by_hand = [
            {
                "name": f"mover-{i}",
                "option": "code",
                "workspace_policy": "paths",
                "owned_paths": [folder],
                "brief": f"{SHARED}\n\nSlice {i} of 2, for mover-{i} only:\n{folder}",
                "thread": "mover",
                "task": task,
            }
            for i, folder, task in ((1, "tests/core", "Core tests"), (2, "tests/api", "API tests"))
        ]
        answers = []
        for number, wave in enumerate((by_hand, [group(*TWO)])):
            ids = {"session_id": f"lead-{number}", "conversation_id": f"conv-{number}"}
            plan = {"threads": [{"title": "Other", "tasks": []}]}
            sid = self.lead("swarm_admin", {"action": "start", "title": "S", "plan": plan}, **ids)["swarm_id"]
            answer = self.lead("swarm_admin", {"action": "enlist", "members": wave}, **ids)
            self.assertTrue(answer["ok"], answer)
            answers.append(json.dumps([answer, self.plan_of(sid)]).replace(sid, "SID"))
        self.assertEqual(*answers)


class TestBesideOtherFacts(OpenRequestCase):
    """A group beside a restart of the host, calls to the Lead, a late start and an unknown name."""

    def enlist(self, *members: dict[str, Any]) -> dict[str, Any]:
        return self.lead("swarm_admin", {"action": "enlist", "members": list(members)})

    def status(self, **args: Any) -> dict[str, Any]:
        answer = self.lead("swarm_admin", {"action": "status", **args})
        self.assertLessEqual(len(self.ctx.last_raw.encode()), ADMIN_STATUS_LIMIT_BYTES)
        return answer

    def restart(self) -> None:
        self.ctx.clock.advance(60)
        write_lock(self.root, self.ctx.clock())

    def test_a_member_that_a_restart_cut_was_dispatched(self) -> None:
        self.enlist(group(*TWO, part("docs", "docs")))
        self.run_again("mover-1")
        # Hermes gave this one an id, and the restart came before its Run began.
        self.core().record_member_dispatches(self.sid, [MemberDispatch("mover-2", "sa-mover-2")])
        self.restart()
        status = self.status()
        states = {row["name"]: row["state"] for row in status["roster"]}
        self.assertEqual((states["impl-1"], states["mover-1"]), ("interrupted", "interrupted"))
        self.assertEqual(status["not_dispatched"], ["mover-3"])
        self.ctx.clock.advance(11 * 60)
        later = self.status()
        row = next(row for row in later["roster"] if row["name"] == "mover-1")
        self.assertEqual((row["state"], row["reason"]), ("must_act", "run_unconfirmed"))
        self.assertEqual(later["not_dispatched"], ["mover-3"])

    def test_the_short_status_keeps_its_limit_with_all_of_them(self) -> None:
        self.ctx.set_setting("max_live_members", 300)
        cut = [f"cut-with-a-long-name-{n:02d}" for n in range(30)]
        self.enlist(*(member(name, brief="Work.") for name in cut))
        for name in cut:
            self.run_again(name)
        for name in ("impl-1", *cut[:10]):
            self.say("[done] ready", name)
            self.stop(name)
        self.ask(" ".join(f"@{name}" for name in ("impl-1", *cut[:10])) + " also the empty file")
        for name in cut[10:15]:
            failed = subagent_stop_payload(
                parent_session_id=LEAD, child_session_id=f"child-{name}", child_status="timeout"
            )
            self.ctx.fire("subagent_stop", **{**failed, "duration_ms": 1000})
        self.enlist({"name": "a-long-name-for-eyes", "role": "scout", "brief": "Look.", "n": 200})
        self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
        self.say("@coordinator which encoding?", "rev-1")
        self.restart()
        first = self.status()
        self.assertEqual((first["not_dispatched_count"], first["not_dispatched"][0][:6]), (200, "a-long"))
        self.assertEqual(len(first["failed_members"][0]["members"]), 5)
        rows, page = list(first["roster"]), first
        while "next" in page:
            page = self.status(**page["next"])
            rows += page["roster"]
        self.assertEqual([row["name"] for row in rows].count("a-long-name-for-eyes-200"), 1)
        self.assertEqual(len({row["name"] for row in rows}), len(rows))
        self.assertEqual(len(rows), 233)
        self.assertEqual(sum(row["state"] == "interrupted" for row in rows), 16)
        self.assertEqual(sum("open_requests" in row for row in rows), 11)

    def test_a_call_that_arrives_stands_beside_the_next_step(self) -> None:
        self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
        seq = self.say("@coordinator which encoding?")["seq"]
        wave = {"action": "enlist", "members": [group(TWO[0], part(" ", "b"))]}
        ids = {"session_id": LEAD, "conversation_id": LEAD_CONV}
        refused = self.ctx.call_as_lead("swarm_admin", wave, **ids)
        self.assertEqual((refused["ok"], "new_calls" in refused), (False, False), refused)
        added = self.enlist(group(*TWO))
        self.assertIn("mover-1 (brief #", added["next_step"])
        self.assertIn(f"#{seq}", added["new_calls"])
        self.assertEqual(list(added)[-1], "new_calls")

    def test_a_late_group_starts_at_its_own_briefs(self) -> None:
        self.ask("Before the group. @all")
        added = self.enlist(group(*TWO, brief=f"Ask @impl-1. {SHARED}"))
        briefs = [envelope["brief_seq"] for envelope in added["brief_envelopes"]]
        self.assertEqual(briefs, [2, 3])
        rows = {row["name"]: row for row in self.status()["roster"]}
        for name in ("mover-1", "mover-2"):
            with self.subTest(name):
                self.assertEqual((rows[name]["reads_from"], rows[name]["unread_mentions"]), (2, 0))
                self.run_again(name)
                self.assertNotIn("open_requests", rows[name])
                page = self.member_reads(name=name)
                self.assertEqual([post["seq"] for post in page["messages"]][:2], briefs)
                self.assertEqual(page["older"], {"posts": 1, "read": {"before_seq": 2}})
                self.assertEqual(self.say("[done] ready", name)["warnings"], [])

    def test_an_unknown_name_in_the_shared_brief_is_one_answer(self) -> None:
        self.ctx.set_setting("max_live_members", 60)
        before = self.core().get_swarm(self.sid)
        slices = [part(f"folder {n}", f"folder-{n}") for n in range(40)]
        wave = {"action": "enlist", "members": [group(*slices, brief=f"Ask @ghost. {SHARED * 5}")]}
        answer = self.ctx.call_as_lead("swarm_admin", wave, session_id=LEAD, conversation_id=LEAD_CONV)
        self.assertEqual((answer["ok"], answer["error"]), (False, "unknown_name"), answer)
        self.assertLessEqual(len(self.ctx.last_raw), READ_RESULT_BUDGET_CHARS)
        self.assertEqual({entry["unknown"] for entry in answer["briefs"] if "unknown" in entry}, {"@ghost"})
        self.assertEqual(self.core().get_swarm(self.sid), before)


if __name__ == "__main__":
    unittest.main()
