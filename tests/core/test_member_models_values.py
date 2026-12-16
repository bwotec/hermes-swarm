"""Tests for MemberRoute.values and exact mode-level sentences."""

from __future__ import annotations

import unittest
from typing import Any

from swarm_board.core.member_models import resolve_member_route
from tests.core.test_member_models import D0, D1, D2, LEAD, M1, M3, M4, M5, P

_PIN_P = "Member models is 'main', but delegation."
_PIN_M = "Members run on the subagent model. Clear delegation."
_PIN_C = "model and delegation.provider (Settings \u25b8 Model \u25b8 Subagents) to follow the main model."
_BASE_URL: dict[str, Any] = {"base_url": "https://api.example.test/v1?api_key=secret-tok"}


class TestMemberRouteValues(unittest.TestCase):
    def test_main_pinned_values_and_sentences(self) -> None:
        cases: tuple[tuple[str, dict[str, Any], dict[str, str | None], str], ...] = (
            (
                "model",
                D1,
                {"pin": "model", "model": "sub-m"},
                f"{_PIN_P}model pins every subagent to sub-m. {_PIN_M}{_PIN_C}",
            ),
            (
                "provider",
                D2,
                {"pin": "provider", "provider": "openrouter"},
                f"{_PIN_P}provider pins every subagent to provider 'openrouter'. {_PIN_M}{_PIN_C}",
            ),
            (
                "base_url",
                _BASE_URL,
                {"pin": "base_url"},
                f"{_PIN_P}base_url pins every subagent to a custom endpoint. "
                f"{_PIN_M}base_url to follow the main model.",
            ),
        )
        for label, cfg, expected_values, expected_warn in cases:
            with self.subTest(pin=label):
                r = resolve_member_route("main", cfg, LEAD)
                self.assertEqual(
                    (r.reason, r.values, r.warning, r.info),
                    ("main_pinned", expected_values, expected_warn, None),
                )
                pm = resolve_member_route("main", cfg, LEAD, member="impl")
                self.assertEqual((pm.values, pm.warning), (None, None))

    def test_main_route_and_no_route_values_and_sentences(self) -> None:
        for label, cfg, name, effort, effort_txt in (
            ("effort_set", M1, "general", "high", "high"),
            ("effort_none", M4, "deep", None, "not set"),
        ):
            with self.subTest(case=label):
                r = resolve_member_route("main", cfg, LEAD)
                info = (
                    f"Members run on route '{name}' ({LEAD}, effort {effort_txt}); "
                    "the effort comes from the route, not the main model."
                )
                vals: dict[str, str | None] = {"route": name, "model": LEAD, "effort": effort}
                self.assertEqual((r.reason, r.values, r.warning, r.info), ("main_route", vals, None, info))

        for label, cfg, lead, model_label, default_route, target in (
            ("named_default", M3, LEAD, LEAD, "fast", "the default route 'fast'"),
            ("no_default", M5, LEAD, LEAD, None, "the Lead's model"),
            ("unknown_lead", M1, None, "unknown", "general", "the default route 'general'"),
        ):
            with self.subTest(case=label):
                r = resolve_member_route("main", cfg, lead)
                warn = (
                    f"Member models is 'main', but no model route runs the main model ({model_label}). "
                    f"Members run on {target}. Add a route with the main model or pick another setting."
                )
                vals = {"model": model_label, "default_route": default_route}
                self.assertEqual((r.reason, r.values, r.warning, r.info), ("main_no_route", vals, warn, None))
                pm = resolve_member_route("main", cfg, lead, member="impl")
                self.assertEqual((pm.values, pm.warning), (None, None))

    def test_routes_backend_values_and_sentences(self) -> None:
        for cfg, backend in ((D0, "default"), (P, "profile_routes")):
            with self.subTest(backend=backend):
                r = resolve_member_route("routes", cfg, LEAD)
                warn = (
                    f"Member models is 'routes', but delegation.backend is '{backend}'. "
                    "Members run on the subagent model. Turn on model routes "
                    "(hermes delegation config) and start a new session."
                )
                self.assertEqual(
                    (r.reason, r.values, r.warning, r.info),
                    ("routes_backend", {"backend": backend}, warn, None),
                )
                pm = resolve_member_route("routes", cfg, LEAD, member="impl")
                self.assertEqual((pm.values, pm.warning), (None, None))

    def test_other_reasons_and_per_member_routes_have_none_values(self) -> None:
        for mode, cfg, reason in (
            ("subagents", M1, "subagents"),
            ("routes", M1, "routes"),
            ("main", D0, "main_inherit"),
            ("main", P, "main_backend_unsupported"),
        ):
            with self.subTest(reason=reason):
                r = resolve_member_route(mode, cfg, LEAD)
                self.assertEqual((r.reason, r.values, r.warning, r.info), (reason, None, None, None))

        member_cases: tuple[tuple[str | None, str, str | None], ...] = (
            ("fast", "route", None),
            (
                "nope",
                "route_unknown",
                "@impl: route 'nope' is not configured; it runs on the default route 'general'.",
            ),
            (None, "route_missing", "@impl has no route; it runs on the default route 'general'."),
        )
        for req, reason, warn in member_cases:
            with self.subTest(reason=reason):
                r = resolve_member_route("routes", M1, LEAD, req, member="impl")
                self.assertEqual((r.reason, r.values, r.warning, r.info), (reason, None, warn, None))
