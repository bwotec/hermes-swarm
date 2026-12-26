"""When a history may go to the advisor: only to a provider that is the same three times."""

from __future__ import annotations

import unittest
from typing import Any

from swarm_board.core.advice import RunProvider, advisor_for, advisor_route, is_offered, is_same_model

HOME = "https://home.example.invalid/v1"
HOST_IN_CAPITALS, PATH_IN_CAPITALS = "HTTPS://Home.Example.Invalid/v1", "https://home.example.invalid/V1"


def option(name: str, provider: str = "one", model: str = "m-1", **more: Any) -> dict[str, Any]:
    return {"name": name, "description": "Work", "provider": provider, "model": model, **more}


def config(*options: dict[str, Any], main: Any = None, **more: Any) -> dict[str, Any]:
    chosen = list(options) or [option("advisor", model="big", reasoning_effort="high")]
    delegation = {"backend": "model_map", "backends": {"model_map": {"options": chosen}}}
    return {"delegation": delegation, "model": main or {"provider": "one", "default": "m-1"}, **more}


class TestTheRoute(unittest.TestCase):
    def test_model_and_effort_come_from_the_route(self) -> None:
        route = advisor_for(config(), RunProvider("one", HOME))
        assert route is not None
        self.assertEqual((route.provider, route.model, route.reasoning_effort), ("one", "big", "high"))

    def test_no_route_is_no_advice(self) -> None:
        other_backend = config()
        other_backend["delegation"]["backend"] = "native"
        for name, given in (
            ("nothing", {}),
            ("no table", {"delegation": {"backend": "model_map"}}),
            ("another name", config(option("code"))),
            ("another backend", other_backend),
            ("no model", config({"name": "advisor", "description": "x", "provider": "one"})),
            ("two routes of that name", config(option("advisor"), option("advisor", model="other"))),
            ("no mapping", {"delegation": "advisor"}),
        ):
            with self.subTest(name):
                self.assertIsNone(advisor_route(given))
                self.assertIsNone(advisor_for(given, RunProvider("one", HOME)))


class TestTheProvider(unittest.TestCase):
    def test_the_same_three_times_in_any_case(self) -> None:
        self.assertIsNotNone(advisor_for(config(main={"provider": " One "}), RunProvider("ONE", HOME)))

    def test_any_other_or_unknown_one_stops_it(self) -> None:
        for name, given, run in (
            ("run", config(), RunProvider("two", HOME)),
            ("run unknown", config(), RunProvider("", HOME)),
            ("route", config(option("advisor", "two")), RunProvider("one", HOME)),
            ("route by address only", config(option("advisor", "", base_url=HOME)), RunProvider("one", HOME)),
            ("main", config(main={"provider": "two"}), RunProvider("one", HOME)),
            ("main unknown", config(main={"default": "m"}), RunProvider("one", HOME)),
            ("main as a text", config(main="m-1"), RunProvider("one", HOME)),
            ("changed in the Run", config(), RunProvider("one", HOME, changed=True)),
        ):
            with self.subTest(name):
                self.assertIsNone(advisor_for(given, run))

    def test_a_name_that_is_not_one_provider_stops_it(self) -> None:
        for name in ("auto", "moa", ""):
            with self.subTest(name):
                given = config(option("advisor", name), main={"provider": name})
                self.assertIsNone(advisor_for(given, RunProvider(name, HOME)))

    def test_another_address_stops_it(self) -> None:
        other = "https://other.example.invalid/v1"
        run = RunProvider("one", HOME)
        for name, given, allowed in (
            ("route, same", config(option("advisor", base_url=HOME + "/")), True),
            ("route, other", config(option("advisor", base_url=other)), False),
            (
                "main, same",
                config(main={"provider": "one", "base_url": HOST_IN_CAPITALS}),
                True,
            ),
            (
                "main, other case in the path",
                config(main={"provider": "one", "base_url": PATH_IN_CAPITALS}),
                False,
            ),
            ("main, other", config(main={"provider": "one", "base_url": other}), False),
        ):
            with self.subTest(name):
                self.assertEqual(advisor_for(given, run) is not None, allowed)
        self.assertIsNone(advisor_for(config(option("advisor", base_url=HOME)), RunProvider("one", "")))
        self.assertIsNone(advisor_for(config(), RunProvider("one", "")), "an unknown address")

    def test_the_general_list_of_the_host_stops_it_where_the_host_would_follow_it(self) -> None:
        for name, fallback, allowed in (
            ("one", {"fallback_providers": [{"provider": "two"}]}, True),  # the host does not follow it here
            ("openrouter", {}, True),
            ("openrouter", {"fallback_providers": [{"provider": "openrouter", "model": "x"}]}, True),
            ("openrouter", {"fallback_providers": [{"provider": "two"}]}, False),
            ("custom", {"fallback_model": {"provider": "two"}}, False),
            ("custom", {"fallback_providers": ["two"]}, False),  # not readable
        ):
            with self.subTest(name=name, fallback=fallback):
                given = config(option("advisor", name), main={"provider": name}, **fallback)
                self.assertEqual(advisor_for(given, RunProvider(name, HOME)) is not None, allowed)


class TestTheModel(unittest.TestCase):
    def test_what_a_provider_may_add_to_a_name(self) -> None:
        for asked, answered in (
            ("big", "big"),
            ("claude-opus-5-6[1m]", "claude-opus-5-6-20261201"),
            ("claude-opus-5.6", "anthropic/claude-opus-5-6"),
            ("claude-sonnet-4-0", "claude-sonnet-4-20250514"),
            ("gpt-6-latest", "gpt-6-2026-12-01"),
        ):
            with self.subTest(asked):
                self.assertTrue(is_same_model(asked, answered))

    def test_another_model_is_another_one(self) -> None:
        for asked, answered in (
            ("claude-opus-5-6", "claude-sonnet-5-6"),
            ("claude-opus-5-6", "claude-opus-5-5"),
            ("gpt-6", "gpt-6-mini"),
            ("qwen3:32b", "qwen3:8b"),
            ("big", ""),
            ("big", None),
        ):
            with self.subTest(asked=asked, answered=answered):
                self.assertFalse(is_same_model(asked, answered))


class TestTheOffer(unittest.TestCase):
    def test_only_for_a_route_at_the_provider_of_the_advisor(self) -> None:
        given = config(option("advisor"), option("code"), option("far", "two"))
        for name, offered in (("code", True), ("far", False), ("unknown", False), (None, False)):
            with self.subTest(name):
                self.assertEqual(is_offered(given, name), offered)
        self.assertFalse(is_offered(config(option("code")), "code"))
