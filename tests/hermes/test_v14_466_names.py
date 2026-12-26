"""Job-based Member names at the allocator and tool boundaries."""

import unittest
from typing import Any, ClassVar

from swarm_board.core import jobs
from tests.hermes.test_enlist_thread import THREADED_PLAN, EnlistThreadCase


class TestNames(unittest.TestCase):
    def test_first_free_suffix_and_word_after_truncation(self) -> None:
        self.assertEqual(jobs.next_member_name("coder", {"coder-1", "coder-3"}), "coder-2")
        used = {"a" * 22 + f"-{n}" for n in range(1, 10)}
        self.assertEqual(jobs.next_member_name("a" * 24, used), "a" * 21 + "-10")
        self.assertEqual(jobs.next_member_name("1" * 22 + "ab", set()), "worker-1")
        self.assertEqual(jobs.next_member_name("t1", set(), role="scout"), "scout-1")


class TestWaveNames(EnlistThreadCase):
    def test_start_reserves_explicit_names_and_returns_handles_in_order(self) -> None:
        result = self.start(
            [
                {"option": "code", "brief": "Implement."},
                {"name": "coder-1"},
                {"option": "frontend"},
                {"role": "verifier", "option": "review"},
                {"option": "qa"},
                {},
            ]
        )
        self.assertTrue(result["ok"], result)
        expected = ["coder-2", "coder-1", "frontend-1", "reviewer-1", "qa-1", "worker-1"]
        self.assertEqual([m["name"] for m in result["members"]], expected)
        self.assertEqual([e["member"] for e in result["brief_envelopes"]], expected)
        self.assertIn("member:coder-2]", result["brief_envelopes"][0]["header"])
        self.assertEqual(result["brief_envelopes"][0]["brief_seq"], 1)

    def test_enlist_skips_killed_names_and_assigns_tasks(self) -> None:
        sid = self.begin(THREADED_PLAN)
        for name in ("coder-1", "coder-2", "coder-3"):
            if name == "coder-3":
                self.assertTrue(self.admin({"action": "kill", "member": "coder-1"})["ok"])
            result = self.enlist([{"role": "worker", "option": "code", "thread": "Build"}])
            self.assertTrue(result["ok"], result)
            self.assertEqual(result["members"][0]["name"], name)
            self.assertEqual(result["brief_envelopes"][0]["member"], name)
            self.assertEqual(self.plan_of(sid)["threads"][0]["tasks"][-1]["owner"], name)

    def test_unnamed_workers_need_explicit_placement(self) -> None:
        result = self.start([{}], plan=THREADED_PLAN)
        self.assertIn("name", result["message"])
        self.assertIn("owner", result["message"])
        self.begin(THREADED_PLAN)
        self.assertIn("thread", self.enlist([{}])["message"])
        self.assertTrue(self.enlist([{"role": "scout"}])["ok"])

    def test_codes_refused_before_start_and_english_suggestions_in_portuguese(self) -> None:
        self.ctx.set_setting("language", "pt-BR")
        for code in ("w1", "t13a", "x"):
            result = self.start([{"name": code, "option": "review"}])
            self.assertFalse(result["ok"])
            self.assertIn("duas letras", result["message"])
            self.assertIn("reviewer-1", result["message"])
            self.assertEqual(self.admin({"action": "status"}).get("error"), "not_found")
        self.assertTrue(self.start([{"name": n} for n in ("qa", "coder-153", "reviewer-153")])["ok"])

    def test_enlist_suggests_available_name_without_storing_wave(self) -> None:
        sid = self.begin(THREADED_PLAN)
        self.assertTrue(self.enlist([{"name": "coder-1", "thread": "Build"}])["ok"])
        before = self.admin({"action": "status"})
        plan = self.plan_of(sid)
        result = self.enlist(
            [
                {"option": "code", "thread": "Build", "brief": "Work."},
                {"name": "t153", "option": "code", "thread": "Build"},
                {"name": "coder-3", "thread": "Build"},
            ]
        )
        self.assertFalse(result["ok"])
        self.assertIn("coder-4", result["message"])
        self.assertEqual(self.admin({"action": "status"})["swarm"]["rev"], before["swarm"]["rev"])
        self.assertEqual(self.plan_of(sid), plan)

    def test_schema_explains_when_to_name_members(self) -> None:
        properties = self.ctx.tools["swarm_admin"].schema["parameters"]["properties"]
        item = properties["members"]["items"]
        self.assertNotIn("name", item.get("required", []))
        for term in ("job", "coder-1", "owner", "@mentions", "two consecutive"):
            self.assertIn(term, item["properties"]["name"]["description"])


class TestThreadChoices(EnlistThreadCase):
    plan: ClassVar[dict[str, Any]] = {
        "threads": [
            {
                "id": "build",
                "title": "Build",
                "tasks": [
                    {"title": "Init", "owner": "impl"},
                    {"id": "todo", "title": "Todo"},
                ],
            },
            {"id": "docs", "title": "Docs", "tasks": [{"id": "write", "title": "Write"}]},
        ]
    }

    def assert_choices(self, result: dict[str, Any], language: str, mixed: bool) -> None:
        self.assertEqual(result.get("error"), "validation_error")
        message = result["message"]
        if language == "pt-BR":
            self.assertIn(
                "Informe name e atribua uma tarefa com owner no start ou informe thread no enlist.", message
            )
            self.assertIn(
                "Frentes: build (Build), docs (Docs). Tarefas sem dono: build/todo, docs/write.", message
            )
            self.assertIn("sem nome", message)
        else:
            self.assertIn(
                "Give each worker a name and set a task owner at start, or supply thread at enlist.", message
            )
            self.assertIn(
                "Threads: build (Build), docs (Docs). Plan tasks without an owner: build/todo, docs/write.",
                message,
            )
            self.assertIn("unnamed", message)
        if mixed:
            self.assertIn("@writer", message)
        self.assertNotIn("@impl", message)

    def test_start_lists_choices_before_creating_swarm(self) -> None:
        for language in ("en", "pt-BR"):
            self.ctx.set_setting("language", language)
            for mixed in (False, True):
                with self.subTest(language=language, mixed=mixed):
                    members = [{"name": "impl"}, {"option": "code"}]
                    if mixed:
                        members.append({"name": "writer"})
                    result = self.start(members, plan=self.plan)
                    self.assertEqual(self.admin({"action": "status"}).get("error"), "not_found")
                    self.assert_choices(result, language, mixed)

    def test_enlist_lists_choices_without_changing_swarm(self) -> None:
        sid = self.start([{"name": "impl", "brief": "Init"}], plan=self.plan)["swarm_id"]
        for language in ("en", "pt-BR"):
            self.ctx.set_setting("language", language)
            for mixed in (False, True):
                with self.subTest(language=language, mixed=mixed):
                    members = [{"option": "code"}]
                    if mixed:
                        members.append({"name": "writer", "brief": "Write"})
                    before = self.admin({"action": "status"})
                    result = self.enlist(members)
                    after = self.admin({"action": "status"})
                    self.assertEqual(after["swarm"]["rev"], before["swarm"]["rev"])
                    self.assertEqual(after["roster"], before["roster"])
                    self.assertEqual(self.plan_of(sid), self.plan)
                    self.assert_choices(result, language, mixed)
