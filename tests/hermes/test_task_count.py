"""The count that a Member reports with a post, from the tool call to the answer that the pane reads."""

from __future__ import annotations

import json
import random
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from typing import Any

from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core.projection import read_snapshot
from swarm_board.core.task_counts import counts_in_plan
from tests.core.test_decision_images_556 import png
from tests.hermes.test_hooks import LEAD, HookTestCase

SCREENS = {"done": 78, "total": 80, "unit": "screens"}


def plan_of(*tasks: dict[str, Any], **more: Any) -> dict[str, Any]:
    return {"goal": "Shop", "threads": [{"title": "Checks", "tasks": list(tasks)}], **more}


ONE_EACH = plan_of(
    {"id": "screens", "title": "Check the 80 screens", "owner": "qa-1"},
    {"title": "Look into the payment error", "owner": "coder-1"},
)
TWO_OF_QA = plan_of(
    {"id": "screens", "title": "Check the 80 screens", "owner": "qa-1"},
    {"title": "Check the texts", "owner": "qa-1"},
    {"title": "Look into the payment error", "owner": "coder-1"},
)


class CountCase(HookTestCase):
    """A Swarm with the workers `qa-1` and `coder-1`, both at work, and the Plan of `plan`."""

    plan: dict[str, Any] = ONE_EACH

    def setUp(self) -> None:
        super().setUp()
        self.sid = self.start(self.plan)
        self.ctx.clock.advance(1)

    def start(self, plan: dict[str, Any], lead: str = LEAD) -> str:
        members = [{"name": "qa-1"}, {"name": "coder-1"}]
        args = {"action": "start", "title": "Shop", "members": members, "plan": plan}
        started = self.ctx.call_as_lead("swarm_admin", args, session_id=lead, conversation_id=f"conv-{lead}")
        self.assertTrue(started["ok"], started)
        for name in ("qa-1", "coder-1"):
            goal = f"[swarm:{started['swarm_id']} member:{name}] Work."
            self.spawn(f"sa-{lead}-{name}", f"child-{lead}-{name}", parent=lead, goal=goal)
        sid: str = started["swarm_id"]
        return sid

    def say(self, name: str, text: str, *, lead: str = LEAD, **args: Any) -> dict[str, Any]:
        args = {"text": text, **args}
        if name == "coordinator":
            return self.ctx.call_as_lead("swarm_post", args, session_id=lead, conversation_id=f"conv-{lead}")
        return self.ctx.call_as_child(
            "swarm_post",
            args,
            session_id=f"child-{lead}-{name}",
            conversation_id=f"conv-{lead}",
            task_id=f"sa-{lead}-{name}",
        )

    def counted(self, name: str = "qa-1", **count: Any) -> dict[str, Any]:
        """The answer to a stored post with the count of 78 of 80 screens, changed by `count`."""
        answer = self.say(name, "[checkpoint] Going on.", count={**SCREENS, **count})
        self.assertTrue(answer["ok"], answer)
        return answer

    def refused(self, name: str, count: Any, **args: Any) -> str:
        """The message of a refusal, which leaves the whole store as it was."""
        before = self.dump()
        answer = self.say(name, "[checkpoint] Going on.", count=count, **args)
        self.assertEqual((answer["ok"], answer.get("error")), (False, "validation_error"), answer)
        self.assertEqual(self.dump(), before)
        message: str = answer["message"]
        return message

    def revise(self, plan: dict[str, Any]) -> None:
        self.ctx.clock.advance(1)
        answer = self.ctx.call_as_lead(
            "swarm_admin", {"action": "plan", "plan": plan}, session_id=LEAD, conversation_id=f"conv-{LEAD}"
        )
        self.assertTrue(answer["ok"], answer)

    def get(self, path: str, **query: str) -> dict[str, Any]:
        ctx = ApiContext(db_path=self.db_path, clock=self.ctx.clock, config_reader=lambda: self.ctx.config)
        response = dispatch(ctx, "GET", path, query)
        self.assertEqual(response.status, 200, response.body)
        return dict(response.body)

    def counts(self, sid: str | None = None) -> dict[str, Any] | None:
        """The counts in the detail by thread and task, or None when it has no such field."""
        return self.get(f"/swarms/{sid or self.sid}").get("task_counts")

    def now(self) -> int:
        return int(self.ctx.clock())


class TestACountOnItsTask(CountCase):
    def test_the_only_task_of_the_member_gets_the_count_without_being_named(self) -> None:
        answer = self.counted()
        self.assertEqual(answer["count"], {**SCREENS, "task": "screens"})
        self.assertEqual(self.counts(), {"Checks": {"screens": {**SCREENS, "at": self.now()}}})

    def test_without_a_count_the_answers_have_no_such_field(self) -> None:
        self.assertNotIn("count", self.say("qa-1", "[checkpoint] 78 of 80 screens are fine (97%)."))
        self.assertIsNone(self.counts())

    def test_the_newest_count_wins_also_a_lower_one_or_another_total(self) -> None:
        self.counted()
        for done, total, unit in ((60, 80, "screens"), (60, 95, "screens"), (3, 7, "pages")):
            with self.subTest(done=done, total=total):
                self.ctx.clock.advance(60)
                self.counted(done=done, total=total, unit=unit)
                expected = {"done": done, "total": total, "unit": unit, "at": self.now()}
                self.assertEqual(self.counts(), {"Checks": {"screens": expected}})

    def test_the_answer_shares_no_count_with_the_snapshot_that_it_came_from(self) -> None:
        self.counted()
        snapshot = read_snapshot(self.core().db, self.sid, include_audit=True, include_thread_times=True)
        assert snapshot is not None
        for _ in range(2):
            answer = counts_in_plan(snapshot.swarm.plan, snapshot.plan_keys, snapshot.task_counts)
            self.assertEqual(answer["Checks"]["screens"]["done"], 78)
            answer["Checks"]["screens"]["done"] = 0

    def test_a_later_post_without_a_count_leaves_it_with_its_own_time(self) -> None:
        self.counted()
        at = self.now()
        self.ctx.clock.advance(600)
        self.assertTrue(self.say("qa-1", "[checkpoint] Still here.")["ok"])
        self.assertEqual(self.counts(), {"Checks": {"screens": {**SCREENS, "at": at}}})

    def test_the_lead_counts_on_a_task_of_its_own(self) -> None:
        self.revise(plan_of({"title": "Merge", "owner": "coordinator"}))
        self.assertTrue(self.say("coordinator", "Going on.", count=SCREENS)["ok"])
        self.assertEqual(self.counts(), {"Checks": {"Merge": {**SCREENS, "at": self.now()}}})


class TestWhoseTask(CountCase):
    plan = TWO_OF_QA

    def test_a_member_with_several_tasks_is_told_their_names(self) -> None:
        message = self.refused("qa-1", SCREENS)
        for part in ("2 tasks", '"screens" (Check the 80 screens)', '"Check the texts"', "task"):
            self.assertIn(part, message)
        self.assertNotIn("payment", message)

    def test_a_task_is_named_by_its_title_or_its_id(self) -> None:
        for name in ("screens", "Check the 80 screens", " screens "):
            with self.subTest(name=name):
                self.assertEqual(self.counted(task=name)["count"]["task"], "screens")
        self.counted(task="Check the texts", done=1, total=2, unit="texts")
        counts = self.counts()
        assert counts is not None
        self.assertEqual(
            {name: count["done"] for name, count in counts["Checks"].items()},
            {"screens": 78, "Check the texts": 1},
        )

    def test_a_task_of_another_member_or_of_nobody_is_refused(self) -> None:
        for name in ("Look into the payment error", "Paint the wall", ""):
            with self.subTest(name=name):
                message = self.refused("qa-1", {**SCREENS, "task": name})
                self.assertIn('"Check the texts"', message)
        message = self.refused("coder-1", {**SCREENS, "task": "screens"})
        self.assertIn('"Look into the payment error"', message)

    def test_the_same_name_in_two_threads_is_told_apart_by_the_thread(self) -> None:
        tasks = [{"title": "Review", "owner": "qa-1"}]
        self.revise({"threads": [{"title": "Shop", "tasks": tasks}, {"title": "Blog", "tasks": tasks}]})
        message = self.refused("qa-1", {**SCREENS, "task": "Review"})
        self.assertIn('"Shop / Review"', message)
        self.assertIn('"Blog / Review"', message)
        self.assertEqual(self.counted(task="Blog / Review")["count"]["task"], "Blog / Review")
        self.assertEqual(self.counts(), {"Blog": {"Review": {**SCREENS, "at": self.now()}}})

    def test_an_id_goes_before_the_same_words_in_a_title(self) -> None:
        self.revise(
            plan_of({"id": "a", "title": "b", "owner": "qa-1"}, {"id": "b", "title": "c", "owner": "qa-1"})
        )
        self.counted(task="b")
        self.assertEqual(self.counts(), {"Checks": {"b": {**SCREENS, "at": self.now()}}})

    def test_a_member_without_a_task_in_a_thread_is_refused(self) -> None:
        flat = {"tasks": [{"title": "Check the 80 screens", "owner": "qa-1"}]}
        nameless = plan_of({"owner": "qa-1"})
        for plan in (plan_of({"title": "Pay", "owner": "coder-1"}), flat, nameless, {}):
            with self.subTest(plan=plan):
                self.revise(plan)
                self.assertIn("no task", self.refused("qa-1", SCREENS))


class TestSeveralOwners(CountCase):
    """A task with several owners has one count: the newest one of any of them, and never a sum."""

    plan = plan_of({"title": "Check the 80 screens", "owner": ["qa-1", "coder-1"]})
    pair = plan_of(
        {"title": "Check the 80 screens", "owner": ["qa-1", "coder-1"]},
        {"title": "Check the texts", "owner": ["coder-1", "qa-1", "coordinator"]},
        {"title": "Pay", "owner": "coder-1"},
    )

    def test_the_newest_count_of_any_owner_replaces_the_one_of_the_other(self) -> None:
        for name, done in (("qa-1", 40), ("coder-1", 30), ("qa-1", 41), ("coder-1", 41)):
            with self.subTest(name=name, done=done):
                self.ctx.clock.advance(5)
                self.assertEqual(self.counted(name, done=done)["count"]["task"], "Check the 80 screens")
                expected = {"Check the 80 screens": {**SCREENS, "done": done, "at": self.now()}}
                self.assertEqual(self.counts(), {"Checks": expected})

    def test_two_tasks_with_the_same_owners_are_told_apart_by_each_of_them(self) -> None:
        self.revise(self.pair)
        for name, tasks in (
            ("qa-1", ["Check the 80 screens", "Check the texts"]),
            ("coder-1", ["Check the 80 screens", "Check the texts", "Pay"]),
        ):
            listed = offered(self.refused(name, SCREENS))
            self.assertEqual(listed, tasks)
            for done, task in enumerate(listed):
                with self.subTest(name=name, task=task):
                    self.ctx.clock.advance(5)
                    self.counted(name, task=task, done=done)
                    count = (self.counts() or {})["Checks"][task]
                    self.assertEqual((count["done"], count["at"]), (done, self.now()))

    def test_the_lead_beside_a_member_and_who_is_no_longer_an_owner(self) -> None:
        self.revise(self.pair)
        self.assertEqual(
            self.say("coordinator", "Going on.", count=SCREENS)["count"]["task"], "Check the texts"
        )
        self.counted("qa-1", task="Check the 80 screens")
        kept = {**SCREENS, "at": self.now()}
        self.revise(plan_of({"title": "Check the 80 screens", "owner": ["coder-1", "coordinator"]}))
        self.assertIn("no task", self.refused("qa-1", SCREENS))
        self.assertEqual(self.counts(), {"Checks": {"Check the 80 screens": kept}})

    def test_owners_that_have_not_joined_yet_have_no_count_and_keep_the_one_that_was_there(self) -> None:
        for title in ("Check the 80 screens", ""):
            with self.subTest(title=title):
                self.revise(plan_of({"id": "7", "title": title, "owner": ["late-1", "late-2"]}))
                self.assertIn("no task", self.refused("qa-1", SCREENS))
                self.assertIsNone(self.counts())
                self.revise(plan_of({"id": "7", "title": title, "owner": "qa-1"}))
                self.counted()
                count = {**SCREENS, "at": self.now()}
                self.revise(plan_of({"id": "7", "title": title, "owner": ["late-1", "late-2"]}))
                self.assertEqual(self.counts(), {"Checks": {"7": count}})
                self.revise({})

    def test_a_task_without_a_title_that_a_name_on_no_roster_shares(self) -> None:
        self.revise(plan_of({"id": "7", "title": "", "owner": ["late-1", "qa-1"]}))
        self.assertEqual(self.counted()["count"]["task"], "7")
        self.assertEqual(self.counts(), {"Checks": {"7": {**SCREENS, "at": self.now()}}})


def offered(message: str) -> list[str]:
    """The names that a refusal lists, read as the JSON strings that they are."""
    rest, names = message.split("Yours: ")[1], []
    while rest.startswith('"'):
        name, end = json.JSONDecoder().raw_decode(rest)
        names.append(name)
        rest = rest[end:].partition(", ")[2]
    return names


class TestEveryOfferedNameSelectsItsTask(CountCase):
    """A name in a refusal, or in the answer of a stored count, stands for one task and selects this one."""

    def owned(self, plan: dict[str, Any]) -> list[tuple[str, str]]:
        """Thread and task of each task of qa-1 in the order of the Plan, by id or else title."""
        return [
            (thread.get("id") or thread["title"], task.get("id") or task["title"])
            for thread in plan["threads"]
            for task in thread["tasks"]
            if "qa-1" in ([task["owner"]] if isinstance(task["owner"], str) else task["owner"])
        ]

    def send(self, name: str | None) -> dict[str, Any]:
        self.ctx.clock.advance(61)
        self.total = getattr(self, "total", 100) + 1
        count = {"done": 1, "total": self.total, "unit": "u", "task": name}
        return self.say("qa-1", "Going on.", count=count)

    def selected(self, name: str) -> tuple[str, str]:
        """The one task that has the count sent with `name`. The name in the answer selects it as well."""
        found = []
        for _ in range(2):
            answer = self.send(name)
            self.assertTrue(answer["ok"], (name, answer))
            shown = self.counts() or {}
            found += [
                (thread, task)
                for thread, tasks in shown.items()
                for task, count in tasks.items()
                if count["total"] == self.total
            ]
            name = answer["count"]["task"]
        self.assertEqual(len(found), 2, (name, found))
        self.assertEqual(found[0], found[1], name)
        return found[0]

    def check(self, plan: dict[str, Any]) -> None:
        self.revise(plan)
        owned = self.owned(plan)
        reached = set()
        if len(owned) > 1:
            listed = offered(self.send(None)["message"])
            self.assertEqual([self.selected(name) for name in listed], owned[:10])
            reached = set(owned[:10])
        for thread, task in owned[10:] or owned[:1]:
            for name in (task, f"{thread} / {task}"):  # what a Member can read in the Plan
                answer = self.send(name)
                names = [name] if answer["ok"] else offered(answer["message"])
                selected = [self.selected(other) for other in names]
                self.assertEqual(len(set(selected)), len(names), (name, names))
                reached |= set(selected)
        self.assertEqual(reached, set(owned))

    def test_a_task_that_is_named_like_the_path_of_another_one(self) -> None:
        self.check(plan_of({"title": "a", "owner": "qa-1"}, {"title": "Checks / a", "owner": "qa-1"}))
        self.assertEqual(self.selected("Checks / a"), ("Checks", "Checks / a"))

    def test_two_tasks_with_one_path(self) -> None:
        threads = [("X", "Y / Z"), ("X / Y", "Z"), ("V", "Z"), ("W", "Y / Z")]
        self.check({"threads": [{"title": t, "tasks": [{"title": n, "owner": "qa-1"}]} for t, n in threads]})
        message = self.send("X / Y / Z")["message"]
        self.assertIn('(task "Y / Z" in thread "X")', message)
        self.assertIn('(task "Z" in thread "X / Y")', message)

    def test_names_that_differ_only_in_the_space_around_them(self) -> None:
        self.check(plan_of(*({"title": title, "owner": "qa-1"} for title in ("a", " a", "a "))))

    def test_small_random_plans(self) -> None:
        owners = ("qa-1", "coder-1", ["qa-1", "coder-1"], ["coder-1", "qa-1", "nobody"])
        words = ("a", "b", " a", "a / b", "a / b / a", "b / a", 'a" (b)')
        most = 0
        for seed in range(30):
            rng = random.Random(seed)

            def entry(rng: random.Random = rng) -> dict[str, Any]:
                form = rng.randrange(4)
                if form > 1:
                    return {"title": rng.choice(words)}
                return {"id": rng.choice(words), "title": rng.choice(words) if form == 1 else ""}

            def unlike(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
                return list({entry.get("id") or entry["title"]: entry for entry in entries}.values())

            threads = unlike([entry() for _ in range(rng.randrange(1, 7))])
            for thread in threads:
                tasks = unlike([entry() for _ in range(rng.randrange(1, 6))])
                thread["tasks"] = [{**task, "owner": rng.choice(owners)} for task in tasks]
                if seed % 3 == 0:  # these Plans have more tasks of one owner than a refusal lists
                    thread["tasks"] = [{**task, "owner": rng.choice(owners[::2])} for task in tasks]
            with self.subTest(seed=seed, threads=threads):
                self.check({"threads": threads})
            most = max(most, len(self.owned({"threads": threads})))
        self.assertGreater(most, 10)


class TestWrongValues(CountCase):
    def test_each_wrong_value_is_refused_with_what_to_send(self) -> None:
        wrong: list[Any] = [
            {**SCREENS, "done": -1},
            {**SCREENS, "done": 81},
            {**SCREENS, "done": 0, "total": 0},
            {**SCREENS, "total": -80},
            {**SCREENS, "total": 1_000_000_001},
            {**SCREENS, "done": "78"},
            {**SCREENS, "done": 78.5},
            {**SCREENS, "done": True},
            {**SCREENS, "total": None},
            {**SCREENS, "unit": "s" * 25},
            {**SCREENS, "unit": "  "},
            {**SCREENS, "unit": "scr\neens"},
            {**SCREENS, "unit": "scr\u202eeens"},
            {**SCREENS, "unit": 7},
            {**SCREENS, "task": 7},
            {**SCREENS, "percent": 97},
            {"done": 78, "total": 80},
            {"unit": "screens"},
            {},
            [],
            "78 of 80 screens",
            78,
        ]
        for count in wrong:
            with self.subTest(count=count):
                self.assertIn('{"done": 78, "total": 80, "unit": "screens"}', self.refused("qa-1", count))

    def test_the_limits_themselves_are_accepted(self) -> None:
        for count in (
            {"done": 0, "total": 1},
            {"done": 1_000_000_000, "total": 1_000_000_000},
            {"unit": "é" * 24},
        ):
            with self.subTest(count=count):
                self.counted(**count)
        self.assertEqual(self.counted(unit=" screens ")["count"]["unit"], "screens")

    def test_the_schema_offers_the_count_in_few_bytes_and_does_not_require_it(self) -> None:
        schema = self.ctx.tools["swarm_post"].schema["parameters"]
        self.assertEqual(schema["required"], ["text"])
        self.assertEqual(schema["properties"]["count"]["required"], ["done", "total", "unit"])
        self.assertLessEqual(len(json.dumps(schema["properties"]["count"]).encode()), 620)


class TestThePlanChanges(CountCase):
    def test_a_renamed_task_keeps_its_count_also_at_another_place_and_with_another_owner(self) -> None:
        self.counted()
        count = {**SCREENS, "at": self.now()}
        self.revise(
            plan_of(
                {"title": "Look into the payment error", "owner": "coder-1"},
                {"id": "screens", "title": "Check all screens", "owner": "coder-1"},
            )
        )
        self.assertEqual(self.counts(), {"Checks": {"screens": count}})

    def test_a_task_that_gains_an_id_keeps_its_count(self) -> None:
        self.counted("coder-1")
        self.revise(plan_of({"id": "pay", "title": "Look into the payment error", "owner": "coder-1"}))
        self.assertEqual(self.counts(), {"Checks": {"pay": {**SCREENS, "at": self.now() - 1}}})

    def test_a_task_with_an_id_and_an_empty_title_shows_its_own_count(self) -> None:
        nameless, other = {"id": "7", "title": "", "owner": "qa-1"}, {"title": "a", "owner": "qa-1"}
        for tasks in ([nameless], [other, nameless]):
            with self.subTest(tasks=tasks):
                self.revise(plan_of(other))
                self.revise(plan_of(*tasks))
                self.assertEqual(self.counted(task="7")["count"]["task"], "7")
                self.assertEqual(self.counts(), {"Checks": {"7": {**SCREENS, "at": self.now()}}})
                self.revise(plan_of(other))
                self.assertIsNone(self.counts())

    def test_a_count_never_goes_to_the_key_of_another_task(self) -> None:
        self.counted()
        with closing(sqlite3.connect(self.db_path)) as conn, conn:  # as an older build left it
            conn.execute("UPDATE plan_keys SET task_identity = 'gone' WHERE task_identity = 'screens'")
        self.assertIsNone(self.counts())
        self.assertIn("no task", self.refused("qa-1", SCREENS))

    def test_a_removed_task_loses_its_count_also_when_it_comes_back(self) -> None:
        self.counted()
        self.revise(plan_of(ONE_EACH["threads"][0]["tasks"][1]))
        self.assertIsNone(self.counts())
        self.revise(ONE_EACH)
        self.assertIsNone(self.counts())
        self.counted(done=2)
        self.assertEqual(self.counts(), {"Checks": {"screens": {**SCREENS, "done": 2, "at": self.now()}}})

    def test_the_plan_itself_holds_no_count_and_still_refuses_the_word_progress(self) -> None:
        self.counted()
        self.assertEqual(self.get(f"/swarms/{self.sid}")["plan"], ONE_EACH)
        answer = self.ctx.call_as_lead(
            "swarm_admin",
            {"action": "plan", "plan": plan_of({"title": "A", "progress": 3})},
            session_id=LEAD,
            conversation_id=f"conv-{LEAD}",
        )
        self.assertFalse(answer["ok"])


class TestARepeat(CountCase):
    def test_a_repeat_with_its_key_gets_the_first_answer_and_counts_nothing(self) -> None:
        first = self.say("qa-1", "Going on.", key="k", count=SCREENS)
        self.ctx.clock.advance(60)
        self.counted(done=79)
        before = self.dump()
        self.assertEqual(self.say("qa-1", "Going on.", key="k", count=SCREENS), first)
        self.assertEqual(self.dump(), before)

    def test_a_repeat_is_answered_also_when_the_task_is_gone(self) -> None:
        first = self.say("qa-1", "Going on.", key="k", count=SCREENS)
        self.revise({})
        self.assertEqual(self.say("qa-1", "Going on.", key="k", count=SCREENS), first)

    def test_the_same_key_for_another_task_is_refused(self) -> None:
        self.revise(TWO_OF_QA)
        first = self.say("qa-1", "Going on.", key="k", count={**SCREENS, "task": "Check the 80 screens"})
        self.assertEqual(first["count"], {**SCREENS, "task": "screens"})
        before = self.dump()
        for name in ("Check the texts", "no such task", None):
            with self.subTest(name=name):
                answer = self.say("qa-1", "Going on.", key="k", count={**SCREENS, "task": name})
                self.assertEqual((answer["ok"], answer.get("error")), (False, "conflict"), answer)
        again = self.say("qa-1", "Going on.", key="k", count={**SCREENS, "task": "Check the 80 screens"})
        self.assertEqual(again, first)
        self.assertEqual(self.dump(), before)

    def test_the_same_key_with_another_count_is_refused(self) -> None:
        seq = self.say("qa-1", "Going on.", key="k", count=SCREENS)["seq"]
        self.say("qa-1", "Without one.", key="none")
        before = self.dump()
        for text, key, count in (
            ("Going on.", "k", {**SCREENS, "done": 79}),
            ("Going on.", "k", None),
            ("Without one.", "none", SCREENS),
        ):
            with self.subTest(key=key, count=count):
                answer = self.say("qa-1", text, key=key, count=count)
                self.assertEqual((answer["ok"], answer.get("error")), (False, "conflict"), answer)
                self.assertIn(f"#{seq if key == 'k' else seq + 1}", answer["message"])
        self.assertEqual(self.dump(), before)


class TestWithAPictureAndAKey(CountCase):
    """One post that has a count, a picture and a key is stored whole and once, or not at all."""

    def setUp(self) -> None:
        super().setUp()
        folder = tempfile.TemporaryDirectory(prefix="swarm-board-count-", dir="/var/tmp")
        self.addCleanup(folder.cleanup)
        self.ctx.attachment_host(self, Path(folder.name))
        self.file = Path(folder.name) / "shot.png"
        self.file.write_bytes(png())
        self.picture = {"path": str(self.file), "caption": "The form"}

    def send(self, text: str = "Look.", *, name: str = "qa-1", **more: Any) -> dict[str, Any]:
        args = {"key": "k", "count": SCREENS, "picture": self.picture, **more}
        return self.say(name, text, **{key: value for key, value in args.items() if value is not None})

    def stored(self) -> tuple[int, ...]:
        """How many posts of a Member, pictures, counts and keys the store has."""
        with closing(sqlite3.connect(self.db_path)) as conn:
            tables = (
                "messages WHERE kind = 'post'",
                "post_pictures WHERE bytes IS NOT NULL",
                "audit_events WHERE action = 'unit_count'",
                "post_keys",
            )
            return tuple(int(conn.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0]) for t in tables)

    def test_all_three_are_stored_and_a_repeat_changes_nothing(self) -> None:
        first = self.send()
        self.assertEqual((first["ok"], first["warnings"]), (True, []), first)
        self.assertEqual(first["count"], {**SCREENS, "task": "screens"})
        self.assertEqual(self.stored(), (1, 1, 1, 1))
        detail = self.get(f"/swarms/{self.sid}")
        self.assertEqual([p["caption"] for p in detail["pictures"]], ["The form"])
        self.assertEqual(detail["task_counts"], {"Checks": {"screens": {**SCREENS, "at": self.now()}}})
        before = self.dump()
        self.ctx.clock.advance(30)
        self.assertEqual(self.send(), first)
        self.assertEqual(self.dump(), before)

    def test_a_part_that_is_refused_leaves_nothing_of_the_others(self) -> None:
        self.revise(TWO_OF_QA)
        before = self.dump()
        gone = {**self.picture, "path": str(self.file.with_name("gone.png"))}
        for more, word in (
            ({"count": {**SCREENS, "done": 81}}, "count.total"),
            ({"count": SCREENS}, "2 tasks"),  # known only with the store locked, after the file was read
            ({"count": {**SCREENS, "task": "screens"}, "picture": gone}, "picture"),
            ({"count": {**SCREENS, "task": "screens"}, "key": " "}, "key"),
        ):
            with self.subTest(more=more):
                answer = self.send(**more)
                self.assertEqual((answer["ok"], answer.get("error")), (False, "validation_error"), answer)
                self.assertIn(word, answer["message"])
                self.assertEqual(self.dump(), before)
        self.assertTrue(self.send(count={**SCREENS, "task": "screens"})["ok"], "the key is still free")

    def test_a_wrong_count_is_refused_before_the_file_is_read(self) -> None:
        self.file.unlink()
        self.assertIn("count.unit", self.send(count={**SCREENS, "unit": ""})["message"])

    def test_the_used_key_with_another_count_keeps_the_picture_and_the_count(self) -> None:
        self.send()
        before = self.dump()
        for count in ({**SCREENS, "done": 79}, None):
            with self.subTest(count=count):
                self.assertEqual(self.send(count=count)["error"], "conflict")
                self.assertEqual(self.dump(), before)

    def test_the_same_text_without_the_key_is_a_new_post_with_a_warning(self) -> None:
        first = self.send()
        again = self.send(key=None, count={**SCREENS, "done": 79})
        self.assertEqual(len(again["warnings"]), 1, again)
        self.assertIn(f"#{first['seq']}", again["warnings"][0])
        self.assertEqual(self.stored(), (2, 2, 1, 1))
        self.assertEqual((self.counts() or {})["Checks"]["screens"]["done"], 79)


class TestWhatACountDoesNotChange(CountCase):
    def test_states_stall_and_stuck_are_those_of_the_same_post_without_it(self) -> None:
        self.sid, other = self.start(self.plan, lead="lead-2"), self.start(self.plan, lead="lead-3")
        self.ctx.clock.advance(1)

        def derived(sid: str) -> dict[str, Any]:
            detail = self.get(f"/swarms/{sid}")
            return {name: detail[name] for name in ("overview", "stall", "rev", "head_seq", "plan")}

        for text, count in (
            ("[checkpoint] Half.", {**SCREENS, "done": 40}),
            ("[checkpoint] All of them.", {**SCREENS, "done": 80}),
            ("[done] Ready.", SCREENS),
        ):
            self.assertTrue(self.say("qa-1", text, lead="lead-2", count=count)["ok"])
            self.assertTrue(self.say("qa-1", text, lead="lead-3")["ok"])
            for minutes in (0, 11, 31):
                with self.subTest(text=text, minutes=minutes):
                    self.ctx.clock.advance(minutes * 60)
                    self.assertEqual(derived(self.sid), derived(other))
        self.assertIsNotNone(self.counts())
        self.assertIsNone(self.counts(other))

    def test_history_and_the_export_leave_the_unit_out(self) -> None:
        def words() -> str:
            views = [
                self.get("/activity"),
                self.get("/activity", swarm_id=self.sid),
                self.get(f"/swarms/{self.sid}/raw"),
            ]
            return json.dumps(views)

        self.counted(unit="secret pages")
        self.assertNotIn("secret pages", words())
        self.assertNotIn("unit_count", words())


class TestTheStore(CountCase):
    def rows(self) -> int:
        with closing(sqlite3.connect(self.db_path)) as conn:
            found = conn.execute("SELECT COUNT(*) FROM audit_events WHERE action = 'unit_count'").fetchone()[
                0
            ]
        return int(found)

    def test_one_task_has_one_row_however_often_it_is_counted(self) -> None:
        for done in range(30):
            self.ctx.clock.advance(5)
            self.counted(done=done)
        self.counted("coder-1")
        self.assertEqual(self.rows(), 2)

    def test_a_lost_row_leaves_no_older_count_behind(self) -> None:
        for done in (10, 20, 30):
            self.counted(done=done)
        with closing(sqlite3.connect(self.db_path)) as conn, conn:
            conn.execute("DELETE FROM audit_events WHERE id = (SELECT MAX(id) FROM audit_events)")
        self.assertIsNone(self.counts())
        self.counted(done=40)
        self.assertEqual(self.counts(), {"Checks": {"screens": {**SCREENS, "done": 40, "at": self.now()}}})

    def test_retention_takes_the_count_with_its_swarm_and_no_other_one(self) -> None:
        old = self.sid
        self.counted()
        self.core().close_swarm(old)
        self.sid = self.start(self.plan, lead="lead-2")
        self.assertTrue(self.say("qa-1", "Going on.", lead="lead-2", count=SCREENS)["ok"])
        self.ctx.clock.advance(40 * 86_400)
        self.assertEqual(self.core().prune_closed_swarms(retention_days=30, apply=True).deleted_ids, (old,))
        self.assertEqual(self.rows(), 1)
        self.assertIsNotNone(self.counts())

    def test_a_swarm_without_task_keys_takes_posts_as_before_and_refuses_a_count(self) -> None:
        with closing(sqlite3.connect(self.db_path)) as conn, conn:  # as the migration from schema 3 leaves it
            conn.execute("UPDATE swarms SET thread_times_enabled = 0")
            conn.execute("DELETE FROM plan_keys")
        self.assertIn("no task", self.refused("qa-1", SCREENS))
        self.assertTrue(self.say("qa-1", "[checkpoint] Going on.")["ok"])
        self.assertIsNone(self.counts())


class TestAPoll(CountCase):
    def poll(self, held: dict[str, Any] | None = None) -> dict[str, Any]:
        tokens = [part if isinstance(part, str) else part["token"] for part in held["parts"]] if held else []
        more = {"rev": str(held["rev"]), "since": str(held["head_seq"])} if held else {}
        return self.get(f"/swarms/{self.sid}", parts=".".join(tokens), **more)

    def test_a_count_brings_its_own_part_and_not_the_times_of_the_whole_plan(self) -> None:
        self.say("qa-1", "[checkpoint] Going on.")
        first = self.poll()
        self.ctx.clock.advance(5)
        self.counted()
        second = self.poll(first)
        new = {part["key"]: part.get("value") for part in second["parts"] if isinstance(part, dict)}
        self.assertEqual(new["task_counts"], {"Checks": {"screens": {**SCREENS, "at": self.now()}}})
        self.assertNotIn("thread_times", new)
        self.assertTrue(self.poll(second)["unchanged"])

    def test_the_part_goes_when_the_last_count_goes(self) -> None:
        self.counted()
        first = self.poll()
        self.revise({})
        held = {part["key"] for part in self.poll()["parts"]}
        self.assertNotIn("task_counts", held)
        self.assertFalse(self.poll(first)["unchanged"])


if __name__ == "__main__":
    unittest.main()
