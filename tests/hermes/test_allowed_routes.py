"""The Lead lists the routes that a Member can get now, without anything of the raw configuration."""

from __future__ import annotations

import json
from time import process_time
from typing import Any

from swarm_board.core.member_models import resolve_member_route
from tests.hermes.test_tools import LEAD, LEAD_CONV, AdminTestCase

MAX_ANSWER_CHARS = 8_000


def option(name: str, description: str = "", **fields: Any) -> dict[str, Any]:
    entry = {"name": name, "description": description or f"Work for {name}.", "model": f"model-of-{name}"}
    return {**entry, "provider": "secret-provider", **fields}


class RoutesCase(AdminTestCase):
    def configure(self, *options: Any, default: str | None = "general", mode: str = "auto") -> None:
        settings = {"options": list(options), **({"default": default} if default else {})}
        self.ctx.config["delegation"] = {"backend": "model_map", "backends": {"model_map": settings}}
        self.ctx.set_setting("member_models", mode)

    def raw(self, **args: Any) -> str:
        answer: str = self.ctx.tools["swarm_admin"].handler(
            {"action": "routes", **args}, session_id=LEAD, conversation_id=LEAD_CONV, task_id="turn"
        )
        return answer

    def routes(self, **args: Any) -> dict[str, Any]:
        answer: dict[str, Any] = json.loads(self.raw(**args))
        self.assertTrue(answer["ok"], answer)
        return answer

    def marks(self, answer: dict[str, Any]) -> list[tuple[str, bool, bool]]:
        return [(r["name"], r.get("default", False), r.get("suggested", False)) for r in answer["routes"]]


class TestWhichRoutes(RoutesCase):
    def test_every_configured_route_with_its_description_and_the_default(self) -> None:
        self.configure(option("general", "Anything  that\nfits no other."), option("code", "Write code."))
        answer = self.routes()
        self.assertEqual(
            answer["routes"],
            [
                {
                    "name": "general",
                    "description": "Anything that fits no other.",
                    "default": True,
                    "suggested": True,
                },
                {"name": "code", "description": "Write code."},
            ],
        )
        self.assertEqual((answer["mode"], answer["quota"]), ("auto (routes)", "unknown"))
        self.assertIn("Free quota is unknown", answer["note"])
        self.assertIn("new session", answer["note"])
        self.assertFalse(self.ctx.db_path.exists(), "it works before there is a Swarm, and creates nothing")

    def test_an_entry_that_the_dispatch_would_skip_is_not_listed(self) -> None:
        broken = [{"name": "half"}, "text", option("no-model", model=""), option("code", "Second.")]
        self.configure(option("general"), option("code", "First."), *broken)
        self.assertEqual([r["name"] for r in self.routes()["routes"]], ["general", "code"])
        self.assertEqual(self.routes()["routes"][1]["description"], "First.")

    def test_main_lists_only_the_route_that_every_member_gets(self) -> None:
        self.configure(option("general"), option("deep", model="lead-m"), option("code"), mode="main")
        self.ctx.config["model"] = {"default": "lead-m"}
        self.assertEqual(self.marks(self.routes()), [("deep", False, True)])
        self.ctx.config["model"] = {"default": "another"}
        self.assertEqual(self.marks(self.routes()), [("general", True, True)])

    def test_subagents_sends_no_option_so_only_the_default_is_left(self) -> None:
        self.configure(option("general"), option("code"), mode="subagents")
        self.assertEqual(self.marks(self.routes()), [("general", True, True)])
        self.configure(option("general"), option("code"), default=None, mode="subagents")
        answer = self.routes()
        self.assertEqual(answer["routes"], [])
        self.assertIn("Give a name in jobs as option", answer["note"])

    def test_without_model_routes_the_list_is_empty_and_names_no_setting_value(self) -> None:
        pins = {
            "model": "pinned-m",
            "provider": "https://host.example/v1",
            "base_url": "https://host.example",
        }
        for backend in ("default", "profile_routes", "https://host.example"):
            for mode in ("auto", "subagents", "main", "routes"):
                with self.subTest(backend=backend, mode=mode):
                    self.ctx.config["delegation"] = {"backend": backend, **pins}
                    self.ctx.set_setting("member_models", mode)
                    answer = self.routes()
                    self.assertEqual(answer["routes"], [])
                    self.assertIn("Give a name in jobs as option", answer["note"])
                    for value in ("pinned-m", "host.example"):
                        self.assertNotIn(value, json.dumps(answer))


class TestTheSuggestedRoute(RoutesCase):
    def setUp(self) -> None:
        super().setUp()
        self.configure(option("general"), option("code"), option("review"))
        members = [
            {"name": "impl-1", "role": "scout", "option": "code"},
            {"name": "lost-1", "role": "scout", "option": "gone"},
            {"name": "bare-1", "role": "scout"},
        ]
        self.assertTrue(self.start(members)["ok"])

    def suggested(self, **args: Any) -> list[str]:
        return [name for name, _, suggested in self.marks(self.routes(**args)) if suggested]

    def test_with_a_member_it_is_the_route_that_this_member_gets_now(self) -> None:
        self.assertEqual(self.suggested(member="impl-1"), ["code"])
        self.assertEqual(self.suggested(member="bare-1"), ["general"])
        self.assertNotIn("warnings", self.routes(member="impl-1"))

    def test_an_option_that_is_not_configured_is_told_before_the_dispatch(self) -> None:
        answer = self.routes(member="lost-1")
        self.assertEqual(self.suggested(member="lost-1"), ["general"])
        self.assertEqual(
            answer["warnings"],
            ["@lost-1: route 'gone' is not configured; it runs on the default route 'general'."],
        )

    def test_a_name_that_gets_no_route_is_refused(self) -> None:
        self.admin({"action": "kill", "member": "bare-1"})
        for name, error in (("nobody-1", "not_found"), ("coordinator", "conflict"), ("bare-1", "conflict")):
            with self.subTest(name=name):
                self.assertEqual(json.loads(self.raw(member=name))["error"], error)

    def test_a_member_of_the_swarm_cannot_list_them(self) -> None:
        refused = self.ctx.call_as_child(
            "swarm_admin", {"action": "routes"}, session_id="c", conversation_id=LEAD_CONV, task_id="sa-0-x"
        )
        self.assertEqual(refused["error"], "forbidden")

    def test_listing_writes_nothing(self) -> None:
        before = self.admin({"action": "status"})["swarm"]["rev"]
        self.routes(member="impl-1")
        self.assertEqual(self.admin({"action": "status"})["swarm"]["rev"], before)


class TestNothingPrivate(RoutesCase):
    def test_no_address_key_model_or_other_setting_is_shown(self) -> None:
        hush = "hush-hush-words"
        private = {
            "base_url": "http://10.1.2.3:8080/v1",
            "api_key": hush,
            "api_mode": "mode-x",
            "reasoning_effort": "xhigh",
            "service_tier": "tier-x",
            "unknown_field": "raw-x",
        }
        description = (
            f"Private box at 10.1.2.3:8080 (http://10.1.2.3:8080/v1), key {hush}, "
            "docs https://user@docs.example/x."
        )
        self.configure(option("general"), option("local", description, **private))
        text = self.raw()
        hidden = ["10.1.2.3", "8080", hush, "docs.example", "user@", "mode-x", "xhigh", "tier-x"]
        for value in [*hidden, "raw-x", "secret-provider", "model-of"]:
            self.assertNotIn(value, text)
        self.assertIn("Private box at [hidden]", text)

    def shown(self, *descriptions: str, **fields: Any) -> list[str]:
        """The descriptions as they are listed; the fields belong to an entry that the dispatch refuses."""
        rows = [option(f"r{index}", text) for index, text in enumerate(descriptions)]
        self.configure(*rows, {"name": "refused", "description": "No model.", **fields})
        return [row["description"] for row in self.routes()["routes"]]

    def test_a_key_is_hidden_beside_any_character_and_in_every_description(self) -> None:
        key = "synthetic-value"
        beside = [
            f"{key}--use",
            f"credential.{key}",
            f"x-{key}-y",
            f"a{key}b",
            f"_{key}_",
            f"é{key}9",
            key * 2,
        ]
        for text in self.shown(*beside, api_key=key):
            with self.subTest(text=text):
                self.assertNotIn(key, text)
                self.assertIn("[hidden]", text)
        self.assertEqual(self.shown("Is Synthetic-Value here?", api_key=key), ["Is Synthetic-Value here?"])
        self.assertEqual(self.shown("Key 90817263 is it.", api_key=90817263), ["Key [hidden] is it."])

    def test_a_host_and_an_address_are_hidden_in_any_case(self) -> None:
        base_url = "https://some-login@Box.example.invalid:8443/v1/"
        texts = {
            "On BOX.EXAMPLE.INVALID now": "On [hidden] now",
            "On box.example.invalid:8443.": "On [hidden].",
            "On some-login@box.example.invalid:8443/v1 now": "On [hidden] now",
            "On api-box.Example.invalid--x": "On api-[hidden]--x",
            "On İ BOX.EXAMPLE.INVALID:8443/V1 now": "On İ [hidden] now",
            "See HTTPS://BOX.EXAMPLE.INVALID/other now": "See [hidden] now",
            "See (http://docs.example/x) now": "See [hidden] now",
        }
        self.assertEqual(self.shown(*texts, base_url=base_url), list(texts.values()))
        for base_url in ("box.example.invalid", "box.example.invalid:80/v1", "//Box.example.invalid?x=1"):
            with self.subTest(base_url=base_url):
                self.assertEqual(self.shown("On Box.Example.Invalid.", base_url=base_url), ["On [hidden]."])
        shown = self.shown("On FD00::A7 or [fd00::a7]:80", base_url="http://[fd00::a7]:80/v1")
        self.assertEqual(shown, ["On [hidden] or [hidden]"])

    def test_values_that_overlap_leave_no_part_of_each_other(self) -> None:
        keys = ("abcdef", "defghi", "hidden")
        rows = [option(f"r{index}", api_key=key) for index, key in enumerate(keys)]
        self.configure(option("general", "Use abcdefghi, abcdef and hidden."), *rows)
        self.assertEqual(self.routes()["routes"][0]["description"], "Use [hidden], [hidden] and [hidden].")

    def test_a_value_of_one_or_two_characters_is_hidden_only_where_it_stands_alone(self) -> None:
        text = "A map of example pipes on pi, key a."
        shown = self.shown(text, api_key="a", base_url="http://PI/v1")
        self.assertEqual(shown, ["A map of example pipes on [hidden], key [hidden]."])

    def test_the_name_of_a_model_or_a_provider_in_the_prose_stays(self) -> None:
        text = "Runs model-of-r0 at secret-provider."
        self.assertEqual(self.shown(text, api_key=text.upper()), [text])


class _ReadFields(dict[str, Any]):
    """A configured entry that remembers which of its fields were read."""

    def __init__(self, entry: dict[str, Any]) -> None:
        super().__init__(entry)
        self.read: set[str] = set()

    def get(self, key: str, default: Any = None) -> Any:
        self.read.add(key)
        return super().get(key, default)


class TestTheWorkOfTheHiding(RoutesCase):
    def test_a_dispatch_reads_no_key(self) -> None:
        words = "hush-hush-words"
        entry = _ReadFields(option("general", f"Key {words}.", api_key=words))
        self.configure(entry)
        route = resolve_member_route("auto", self.ctx.config["delegation"], None, "general", member="impl-1")
        self.assertEqual((route.option, "description" in entry.read), ("general", True))
        self.assertNotIn("api_key", entry.read)

    def test_a_long_description_without_a_space_is_listed_in_linear_time(self) -> None:
        self.configure(option("general", "x" * 40_000, api_key="x" * 64, base_url="http://xx.example"))
        start = process_time()
        rows = self.routes()["routes"]
        self.assertLess(process_time() - start, 1.0)
        self.assertEqual(rows[0]["description"], "[hidden]")


class TestTheSize(RoutesCase):
    def test_the_longest_descriptions_are_cut_first_and_the_answer_says_so(self) -> None:
        self.configure(option("general", "Short one."), *[option(f"r{i}", "é" * 1_000) for i in range(20)])
        text = self.raw()
        answer = json.loads(text)
        self.assertLessEqual(len(text), MAX_ANSWER_CHARS)
        self.assertGreater(len(text), MAX_ANSWER_CHARS - 300)
        self.assertEqual(len(answer["routes"]), 21)
        self.assertEqual(answer["routes"][0]["description"], "Short one.")
        lengths = {len(r["description"]) for r in answer["routes"][1:]}
        self.assertEqual(len(lengths), 1)
        self.assertTrue(answer["routes"][1]["description"].endswith("é…"))
        self.assertEqual(answer["cut"], {"descriptions": 20, "to_chars": lengths.pop()})
        self.assertNotIn("left_out", answer)

    def test_a_list_that_fits_says_nothing_about_a_cut(self) -> None:
        self.configure(option("general", "x" * 5_000))
        answer = self.routes()
        self.assertEqual(len(answer["routes"][0]["description"]), 5_000)
        self.assertFalse({"cut", "left_out"} & set(answer))

    def test_when_the_names_alone_do_not_fit_the_marked_routes_stay(self) -> None:
        many = [option(f"route-{i:03}-{'n' * 40}") for i in range(300)]
        self.configure(*many, option("general"), option("wanted"))
        self.assertTrue(self.start([{"name": "impl-1", "role": "scout", "option": "wanted"}])["ok"])
        text = self.raw(member="impl-1")
        answer = json.loads(text)
        self.assertLessEqual(len(text), MAX_ANSWER_CHARS)
        marks = self.marks(answer)
        self.assertEqual(marks[-2:], [("general", True, False), ("wanted", False, True)])
        self.assertEqual(answer["left_out"], 302 - len(marks))
        self.assertGreater(len(marks), 50)


class TestTheRoutesInTheSchema(AdminTestCase):
    def test_the_description_says_what_it_lists(self) -> None:
        schema = self.ctx.tools["swarm_admin"].schema
        self.assertIn("routes", schema["parameters"]["properties"]["action"]["enum"])
        self.assertIn(
            " routes: the routes a Member can get now, and the jobs that need none; "
            "with member, the one suggested for it. ",
            schema["description"],
        )
