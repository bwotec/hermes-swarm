"""Member model diagnostics show endpoint hosts, not credentials."""

import unittest

from swarm_board.core.member_models import resolve_member_route
from tests.core.test_member_models import _mmap, _opt

URL = "https://" + "user:secret@example.invalid/v1?api_key=secret2"
HOST = "https://example.invalid"


class TestModelDisplay(unittest.TestCase):
    def test_pinned_model_and_provider(self) -> None:
        for field in ("model", "provider"):
            route = resolve_member_route("main", {field: URL}, None)
            warning = route.warning or ""
            with self.subTest(field=field, output="warning"):
                self.assertIn(f"delegation.{field} pins", warning)
                self.assertIn("Clear delegation.model and delegation.provider", warning)
                self.assertIn("Settings \u25b8 Model \u25b8 Subagents", warning)
                self.assertNotRegex(warning, "user|secret|/v1|api_key")
                self.assertIn(HOST, warning)
            with self.subTest(field=field, output="values"):
                self.assertEqual(route.values, {"pin": field, field: HOST})

    def test_names_are_not_urls(self) -> None:
        for name in (
            "anthropic/claude-sonnet-4",
            "openrouter:auto",
            "user:secret@host",
            "https://[invalid",
            "file:///model",
            "claude-3-5-sonnet@20240620",
            "vertex:claude-3-5-sonnet@20240620",
        ):
            for field in ("model", "provider"):
                with self.subTest(name=name, field=field):
                    route = resolve_member_route("main", {field: name}, None)
                    self.assertIn(name, route.warning or "")
                    self.assertEqual(route.values, {"pin": field, field: name})

    def test_main_no_route(self) -> None:
        cfg = _mmap([_opt("other", HOST + "/other")])
        route = resolve_member_route("main", cfg, URL)
        self.assertEqual(route.reason, "main_no_route")
        self.assertIn(f"({HOST})", route.warning or "")
        self.assertEqual(route.values, {"model": HOST, "default_route": None})

    def test_main_route(self) -> None:
        cfg = _mmap([_opt("other", HOST + "/other"), _opt("exact", URL)])
        route = resolve_member_route("main", cfg, URL)
        self.assertEqual((route.reason, route.option), ("main_route", "exact"))
        self.assertIn(f"({HOST}, effort not set)", route.info or "")
        self.assertEqual(route.values, {"route": "exact", "model": HOST, "effort": None})

    def test_route_effort(self) -> None:
        cfg = _mmap([_opt("exact", "lead", reasoning_effort=URL)])
        route = resolve_member_route("main", cfg, "lead")
        self.assertIn(f"effort {HOST})", route.info or "")
        self.assertEqual(route.values, {"route": "exact", "model": "lead", "effort": HOST})

    def test_routes_backend(self) -> None:
        route = resolve_member_route("routes", {"backend": URL}, None)
        self.assertEqual(route.reason, "routes_backend")
        self.assertIn(f"delegation.backend is '{HOST}'", route.warning or "")
        self.assertEqual(route.values, {"backend": HOST})

    def test_only_scheme_and_host_survive(self) -> None:
        url = "custom+tls://[2001:db8::1]:8080/path?q=key#fragment"
        route = resolve_member_route("main", {"model": url}, None)
        self.assertEqual(route.values, {"pin": "model", "model": "custom+tls://[2001:db8::1]"})
