"""The Lead gives a Member any job of the plugin's list, also when no route has that name."""

from __future__ import annotations

import copy
import json
import sqlite3
from contextlib import closing
from typing import Any

from swarm_board.hermes.tools import marker
from tests.core.test_job_per_route_584 import ROUTES
from tests.hermes.test_allowed_routes import MAX_ANSWER_CHARS, RoutesCase, option
from tests.hermes.test_tools import LEAD, LEAD_CONV, AdminTestCase

NOT_LISTED = {"general", "orchestrate", "observer", "advisor"}
LISTED = set(ROUTES) - NOT_LISTED
SUBAGENT = "the subagent model"


def job_notes(answer: dict[str, Any]) -> list[str]:
    return [note for note in answer["notes"] if "a route of" in note]


def word_warnings(answer: dict[str, Any]) -> list[str]:
    return [text for text in answer["warnings"] if text.startswith("@")]


class TestTheListOfJobs(RoutesCase):
    def test_without_model_routes_it_has_27_jobs_with_a_line_and_what_they_run_on(self) -> None:
        for delegation in ({}, {"backend": "default"}, {"backend": "profile_routes"}):
            with self.subTest(delegation=delegation):
                self.ctx.config["delegation"] = delegation
                answer = self.routes()
                self.assertEqual(answer["routes"], [])
                self.assertEqual(len(LISTED), 27)
                self.assertEqual(set(answer["jobs"]), LISTED)
                self.assertTrue(all(10 < len(line) <= 80 for line in answer["jobs"].values()), answer["jobs"])
                self.assertEqual(len(set(answer["jobs"].values())), 27)
                self.assertIn(SUBAGENT, answer["note"])
                self.assertNotIn("leave option out", answer["note"])
        self.assertFalse(self.ctx.db_path.exists())

    def test_with_routes_it_has_the_jobs_without_a_route_and_names_the_default(self) -> None:
        self.configure(option("code"), option("review"), option("fast"), default="code")
        answer = self.routes()
        self.assertEqual(set(answer["jobs"]), LISTED - {"code", "review"})
        self.assertIn("the default route 'code'", answer["note"])
        self.configure(option("code"), option("review"), default=None)
        self.assertIn("the Lead's model", self.routes()["note"])

    def test_the_target_of_a_job_is_not_the_route_of_the_member_that_was_asked_about(self) -> None:
        self.configure(option("general"), option("code"))
        self.assertTrue(self.start([{"name": "impl-1", "role": "scout", "option": "code"}])["ok"])
        answer = self.routes(member="impl-1")
        self.assertIn("runs on the default route 'general'", answer["note"])
        self.assertNotIn("'code'", answer["note"])

    def test_when_every_job_has_a_route_the_answer_has_the_same_bytes_as_before(self) -> None:
        rows = [option(name) for name in ROUTES if name in LISTED]
        self.configure(*rows, default="code")
        listed = [
            {
                "name": row["name"],
                "description": row["description"],
                **({"default": True, "suggested": True} if row["name"] == "code" else {}),
            }
            for row in rows
        ]
        before = {
            "ok": True,
            "mode": "auto (routes)",
            "quota": "unknown",
            "note": "Give one of these names as option. Free quota is unknown: a route in this list can be "
            "at its limit. A route added after this chat started needs a new session.",
            "routes": listed,
        }
        self.assertEqual(self.raw(), json.dumps(before, ensure_ascii=False))

    def test_in_main_and_subagents_no_job_has_a_model_of_its_own(self) -> None:
        self.ctx.config["model"] = {"default": "model-of-code"}
        for mode, target in (("main", "the route 'code'"), ("subagents", "the default route 'general'")):
            with self.subTest(mode=mode):
                self.configure(option("general"), option("code"), option("review"), mode=mode)
                answer = self.routes()
                self.assertEqual(set(answer["jobs"]), LISTED)
                self.assertIn(f"runs on {target}", answer["note"])
                self.assertNotIn("of its own", answer["note"])
        self.ctx.config["delegation"] = {"backend": "default"}
        self.ctx.set_setting("member_models", "main")
        self.assertIn("runs on the Lead's model", self.routes()["note"])
        self.ctx.config["delegation"] = {"backend": "default", "model": "pinned-m"}
        self.assertIn(f"runs on {SUBAGENT}", self.routes()["note"])

    def test_the_jobs_that_are_accepted_but_not_listed_are_not_mentioned(self) -> None:
        self.ctx.config["delegation"] = {}
        text = self.raw().lower()
        for word in ("advi", "observe", "orchestrat", "general"):
            self.assertNotIn(word, text)

    def test_the_list_fits_beside_long_descriptions_and_costs_little_alone(self) -> None:
        self.ctx.config["delegation"] = {}
        self.assertLess(len(self.raw().encode()), 2_100)
        self.configure(option("general", "Short one."), *[option(f"r{i}", "é" * 1_000) for i in range(20)])
        text = self.raw()
        self.assertLessEqual(len(text), MAX_ANSWER_CHARS)
        self.assertEqual(set(json.loads(text)["jobs"]), LISTED)

    def test_the_schema_says_that_option_is_the_job(self) -> None:
        schema = self.ctx.tools["swarm_admin"].schema
        item = schema["parameters"]["properties"]["members"]["items"]["properties"]["option"]
        self.assertEqual(
            item["description"],
            "Job of the Member: a delegate_task route, or a name in jobs of the routes action",
        )
        self.assertIn(
            " routes: the routes a Member can get now, and the jobs that need none; ", schema["description"]
        )


class JobsCase(AdminTestCase):
    def give(self, *words: str | None, name: str | None = None) -> dict[str, Any]:
        """Start a Swarm with one scout for each word, and close it."""
        members = [
            {"role": "scout", "brief": "Look.", **({"option": w} if w is not None else {})} for w in words
        ]
        if name is not None:
            members[0]["name"] = name
        answer = self.start(members)
        self.assertTrue(answer["ok"], answer)
        self.assertTrue(self.admin({"action": "close"})["ok"])
        return answer

    def routes_of(self, *names: str, default: str | None = None, mode: str = "auto") -> None:
        settings = {"options": [option(n) for n in names], **({"default": default} if default else {})}
        self.ctx.config["delegation"] = {"backend": "model_map", "backends": {"model_map": settings}}
        self.ctx.set_setting("member_models", mode)


class TestTheWordOfAMember(JobsCase):
    def test_all_31_words_are_accepted_at_start_and_enlist_with_one_note_and_no_warning(self) -> None:
        self.ctx.set_setting("max_live_members", 100)
        members = [{"role": "scout", "brief": "Look.", "option": word} for word in ROUTES]
        for names, target in (((), SUBAGENT), (("code", "review"), "the default route 'code'")):
            with self.subTest(names=names):
                self.ctx.config["delegation"] = {}
                if names:
                    self.routes_of(*names, default=names[0])
                started = self.start(members)
                enlisted = self.admin({"action": "enlist", "members": members})
                self.admin({"action": "close"})
                for answer in (started, enlisted):
                    self.assertTrue(answer["ok"], answer)
                    self.assertEqual([m["option_hint"] for m in answer["members"]], list(ROUTES))
                    self.assertEqual(
                        [e["option"] for e in answer["brief_envelopes"]],
                        [word if word in names else None for word in ROUTES],
                    )
                    self.assertEqual(word_warnings(answer), [])
                    (note,) = job_notes(answer)
                    self.assertIn(f"run on {target}, not on a route of their own", note)
                    told = note.split(": ")[1].rstrip(".").split(", ")
                    self.assertEqual(told, [word for word in ROUTES if word not in names])

    def test_a_close_form_is_stored_as_its_job(self) -> None:
        for given, job, name in (
            ("designer", "design", "designer-1"),
            ("Adversary", "adversary", "adversary-1"),
            (" REVIEW ", "review", "reviewer-1"),
            ("Runner", "chore", "runner-1"),
        ):
            with self.subTest(given=given):
                (member,) = self.give(given)["members"]
                self.assertEqual((member["option_hint"], member["name"]), (job, name))

    def test_a_route_with_exactly_that_name_wins_and_a_close_form_finds_its_route(self) -> None:
        self.routes_of("general", "designer", "review", default="general")
        answer = self.give("designer", "Designer", "Reviewer")
        self.assertEqual([m["option_hint"] for m in answer["members"]], ["designer", "design", "review"])
        self.assertEqual([e["option"] for e in answer["brief_envelopes"]], ["designer", None, "review"])
        self.assertEqual(word_warnings(answer), [])

    def test_an_unknown_word_is_kept_with_a_warning_that_names_the_nearest_job(self) -> None:
        for names in ((), ("code", "review"), ("code",)):
            for name in (None, "rev-1"):
                with self.subTest(names=names, name=name):
                    self.ctx.config["delegation"] = {}
                    if names:
                        self.routes_of(*names, default="code")
                    answer = self.give("reveiw", name=name)
                    (member,) = answer["members"]
                    self.assertEqual(member["option_hint"], "reveiw")
                    (warning,) = word_warnings(answer)
                    self.assertTrue(warning.startswith(f"@{member['name']}: "), warning)
                    self.assertIn("'reveiw'", warning)
                    self.assertTrue(warning.endswith("The nearest job is 'review'."), warning)
                    self.assertEqual(job_notes(answer), [])

    def test_the_nearest_name_can_be_a_route_and_never_a_job_that_is_not_listed(self) -> None:
        self.routes_of("general", "local-box", default="general")
        (warning,) = word_warnings(self.give("lokal-box"))
        self.assertTrue(warning.endswith("The nearest route is 'local-box'."), warning)
        self.ctx.config["delegation"] = {}
        for word in ("adviser", "observr", "orchestrte", "generl"):
            (warning,) = word_warnings(self.give(word))
            for hidden in NOT_LISTED:
                self.assertNotIn(f"'{hidden}'", warning)

    def test_a_word_near_nothing_points_to_the_list(self) -> None:
        self.ctx.config["delegation"] = {}
        (warning,) = word_warnings(self.give("xyzzy"))
        self.assertEqual(
            warning,
            "@xyzzy-1: 'xyzzy' is neither a route nor a job of the plugin; it runs on the subagent model. "
            'swarm_admin(action="routes") lists the jobs.',
        )
        (warning,) = word_warnings(self.give("z" * 5_000))
        self.assertLess(len(warning), 300)

    def test_a_member_without_an_option_is_named_in_its_warning(self) -> None:
        self.routes_of("general", default="general")
        answer = self.give(None, None)
        self.assertEqual(
            word_warnings(answer),
            [f"@scout-{n} has no route; it runs on the default route 'general'." for n in (1, 2)],
        )
        self.ctx.config["delegation"] = {}
        self.assertEqual(word_warnings(self.give(None)), [])

    def test_a_job_whose_route_runs_gives_neither_note_nor_warning(self) -> None:
        self.routes_of("code", "fast", default="code")
        answer = self.give("code", "fast")
        self.assertEqual((word_warnings(answer), job_notes(answer)), ([], []))

    def test_a_job_on_the_default_route_of_its_own_name_is_not_in_the_note(self) -> None:
        self.routes_of("code", "review", default="code", mode="subagents")
        self.assertEqual(job_notes(self.give("code")), [])
        (note,) = job_notes(self.give("code", "review"))
        self.assertTrue(note.endswith("not on a route of their own: review."), note)

    def test_routes_warns_about_the_word_of_a_member_only_when_it_is_unknown(self) -> None:
        self.ctx.config["delegation"] = {}
        members = [
            {"name": n, "role": "scout", "option": w} for n, w in (("a-one", "judge"), ("b-two", "reveiw"))
        ]
        self.assertTrue(self.start(members)["ok"])
        self.assertNotIn("warnings", self.admin({"action": "routes", "member": "a-one"}))
        (warning,) = self.admin({"action": "routes", "member": "b-two"})["warnings"]
        self.assertTrue(warning.endswith("The nearest job is 'review'."), warning)


class TestNothingElseChanges(JobsCase):
    def test_a_dispatch_keeps_no_option_that_hermes_would_refuse_and_writes_no_configuration(self) -> None:
        maps = (((), "auto"), (("code", "review"), "auto"), (("code", "review"), "subagents"))
        for names, mode in maps:
            with self.subTest(names=names, mode=mode):
                self.ctx.config["delegation"] = {"backend": "default"}
                if names:
                    self.routes_of(*names, default="code", mode=mode)
                words = [*ROUTES, "Designer", "reveiw"]
                self.ctx.set_setting("max_live_members", 100)
                before = copy.deepcopy(self.ctx.config)
                started = self.start([{"role": "scout", "option": word} for word in words])
                tasks = [
                    {"goal": f"{marker(started['swarm_id'], member['name'])} Go.", "option": word}
                    for member, word in zip(started["members"], words, strict=True)
                ]
                ids = {"session_id": LEAD, "conversation_id": LEAD_CONV, "task_id": "turn"}
                after, _ = self.ctx.apply_tool_request("delegate_task", {"tasks": tasks}, **ids)
                has_routes = bool(names) and mode == "auto"
                self.assertEqual(
                    [task.get("option") for task in after["tasks"]],
                    [word if has_routes and word in names else None for word in words],
                )
                self.assertTrue(self.admin({"action": "close"})["ok"])
                self.assertEqual(self.ctx.config, before)

    def test_a_close_form_of_an_older_store_gets_its_route_at_the_dispatch(self) -> None:
        self.routes_of("general", "design", "review", default="general")
        started = self.start([{"name": "ann-1", "role": "scout"}, {"name": "bob-1", "role": "scout"}])
        sid = started["swarm_id"]
        with closing(sqlite3.connect(self.ctx.db_path)) as conn, conn:
            conn.execute("UPDATE members SET option_hint = 'Designer' WHERE name = 'ann-1'")
        tasks: list[dict[str, Any]] = [
            {"goal": f"{marker(sid, 'ann-1')} Go."},
            {"goal": f"{marker(sid, 'bob-1')} Go.", "option": "Reviewer"},
        ]
        ids = {"session_id": LEAD, "conversation_id": LEAD_CONV, "task_id": "turn"}
        after, _ = self.ctx.apply_tool_request("delegate_task", {"tasks": tasks}, **ids)
        self.assertEqual([task.get("option") for task in after["tasks"]], ["design", "review"])
        answer = self.admin({"action": "routes", "member": "ann-1"})
        self.assertEqual([r["name"] for r in answer["routes"] if r.get("suggested")], ["design"])
        self.assertNotIn("warnings", answer)

    def test_a_job_gives_no_right_to_a_verdict(self) -> None:
        self.ctx.config["delegation"] = {}
        started = self.start(
            [
                {"name": "impl-1", "role": "worker", "option": "code"},
                {"name": "critic-1", "role": "scout", "option": "review"},
            ]
        )
        self.assertEqual([m["role"] for m in started["members"]], ["worker", "scout"])
        header = started["brief_envelopes"][1]["header"]
        self.assertIn("You are @critic-1 (scout).", header)
        self.assertNotIn("Independent first pass", header)
