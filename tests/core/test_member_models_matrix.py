"""Matrix tests for Member model modes under subagents and routes backends."""

from __future__ import annotations

import unittest
from typing import Any

from swarm_board.core.member_models import MemberRoute, resolve_member_route

LEAD = "lead-m"


def _opt(name: str, model: str, **extra: Any) -> dict[str, Any]:
    base: dict[str, Any] = {"name": name, "model": model, "description": "desc", "provider": "openrouter"}
    return {k: v for k, v in (base | extra).items() if v is not None}


def _mmap(options: list[dict[str, Any]], default: str | None = None) -> dict[str, Any]:
    settings: dict[str, Any] = {"options": options, **({"default": default} if default is not None else {})}
    return {"backend": "model_map", "backends": {"model_map": settings}}


M2 = _mmap([_opt("fast", "cheap-m"), _opt("deep", LEAD, reasoning_effort="xhigh")], default="fast")
M3 = _mmap([_opt("fast", "cheap-m"), _opt("deep", "other-m")], default="fast")
CONFIGS: tuple[tuple[str, dict[str, Any]], ...] = (("M2", M2), ("M3", M3))


class TestMemberModelsMatrix(unittest.TestCase):
    def _check(
        self,
        route: MemberRoute,
        *,
        mode: str,
        option: str | None,
        reason: str,
        warning: str | None,
    ) -> None:
        self.assertEqual(
            (
                route.mode,
                route.backend,
                route.option,
                route.reason,
                route.available,
                route.warning,
                route.info,
                route.default_route,
            ),
            (mode, "model_map", option, reason, True, warning, None, "fast"),
        )

    def test_subagents_on_m2_and_m3(self) -> None:
        for label, cfg in CONFIGS:
            with self.subTest(cfg=label):
                route = resolve_member_route("subagents", cfg, LEAD)
                self._check(route, mode="subagents", option=None, reason="subagents", warning=None)

    def test_routes_on_m2_and_m3(self) -> None:
        cases: tuple[tuple[str, str | None, str | None, str | None, str, str | None], ...] = (
            ("mode", None, None, None, "routes", None),
            ("fast", "fast", "impl", "fast", "route", None),
            ("deep", "deep", "impl", "deep", "route", None),
            (
                "unknown",
                "nope",
                "impl",
                None,
                "route_unknown",
                "@impl: route 'nope' is not configured; it runs on the default route 'fast'.",
            ),
            (
                "missing",
                None,
                "impl",
                None,
                "route_missing",
                "@impl has no route; it runs on the default route 'fast'.",
            ),
        )
        for cfg_label, cfg in CONFIGS:
            for case_label, requested, member, option, reason, warning in cases:
                with self.subTest(cfg=cfg_label, case=case_label):
                    route = resolve_member_route("routes", cfg, LEAD, requested, member=member)
                    self._check(route, mode="routes", option=option, reason=reason, warning=warning)


if __name__ == "__main__":
    unittest.main()
