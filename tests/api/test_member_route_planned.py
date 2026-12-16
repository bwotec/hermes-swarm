"""Contract tests for planned Member routes in /swarms/<id> and /health member_models_values."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core.models import COORDINATOR_NAME, MemberSpec, SwarmSpec
from tests.api.test_http_api import _ApiCase
from tests.core.test_member_models import D0, D1, D2, LEAD, M1, M3, M4, M5, P

_ROUTES_MAP: dict[str, Any] = {
    "backend": "model_map",
    "backends": {
        "model_map": {
            "default": "general",
            "options": [
                {"name": "general", "model": LEAD, "description": "General", "provider": "openrouter"},
                {"name": "deep", "model": "deep-m", "description": "Deep", "provider": "openrouter"},
            ],
        }
    },
}


class TestPlannedMemberRoutesAndHealthValues(_ApiCase):
    def _seed_hinted(self, lead: str = "lead-1") -> str:
        swarm = self.board().create_swarm(
            SwarmSpec(
                title="Route test",
                lead_session_id=lead,
                lead_conversation_id=f"conv-{lead}",
                goal="Test planned routes",
                members=(
                    MemberSpec(name="m-deep", option_hint="deep"),
                    MemberSpec(name="m-nope", option_hint="nope"),
                    MemberSpec(name="m-none"),
                ),
            )
        )
        return swarm.id

    def _cfg(self, mode: str, delegation: Mapping[str, Any], lead: str | None = LEAD) -> dict[str, Any]:
        return {
            "model": {"default": lead},
            "delegation": delegation,
            "plugins": {"entries": {"swarm-board": {"settings": {"member_models": mode}}}},
        }

    def _member_options(self, swarm_id: str) -> dict[str, str | None]:
        body = self.get_ok(f"/swarms/{swarm_id}")
        return {m["name"]: m["option"] for m in body["members"]}

    def test_swarm_detail_planned_routes_and_raw_omits_option(self) -> None:
        swarm_id = self._seed_hinted()
        all_none = {COORDINATOR_NAME: None, "m-deep": None, "m-nope": None, "m-none": None}

        self.config = None
        resp = self.get(f"/swarms/{swarm_id}")
        self.assertEqual(resp.status, 200)
        self.assertEqual({m["name"]: m["option"] for m in resp.body["members"]}, all_none)

        self.config = self._cfg("subagents", _ROUTES_MAP)
        self.assertEqual(self._member_options(swarm_id), all_none)

        routes_expected = {COORDINATOR_NAME: None, "m-deep": "deep", "m-nope": None, "m-none": None}
        self.config = self._cfg("routes", _ROUTES_MAP)
        self.assertEqual(self._member_options(swarm_id), routes_expected)

        main_expected = {
            COORDINATOR_NAME: None,
            "m-deep": "general",
            "m-nope": "general",
            "m-none": "general",
        }
        self.config = self._cfg("main", _ROUTES_MAP)
        self.assertEqual(self._member_options(swarm_id), main_expected)

        for member in self.get_ok(f"/swarms/{swarm_id}/raw")["members"]:
            self.assertNotIn("option", member)

        self.board().close_swarm(swarm_id)
        self.config = self._cfg("routes", _ROUTES_MAP)
        self.assertEqual(self._member_options(swarm_id), routes_expected)
        self.config = self._cfg("main", _ROUTES_MAP)
        self.assertEqual(self._member_options(swarm_id), main_expected)

    def test_health_member_models_values_table_and_unreadable_config(self) -> None:
        base_url: dict[str, Any] = {"base_url": "https://api.example.test/v1"}
        cases: tuple[tuple[str, str, Mapping[str, Any], dict[str, str | None] | None], ...] = (
            ("main_pinned_model", "main", D1, {"pin": "model", "model": "sub-m"}),
            ("main_pinned_provider", "main", D2, {"pin": "provider", "provider": "openrouter"}),
            ("main_pinned_base_url", "main", base_url, {"pin": "base_url"}),
            ("main_route_effort", "main", M1, {"route": "general", "model": LEAD, "effort": "high"}),
            ("main_route_no_effort", "main", M4, {"route": "deep", "model": LEAD, "effort": None}),
            ("main_no_route_default", "main", M3, {"model": LEAD, "default_route": "fast"}),
            ("main_no_route_lead", "main", M5, {"model": LEAD, "default_route": None}),
            ("routes_backend_default", "routes", D0, {"backend": "default"}),
            ("routes_backend_other", "routes", P, {"backend": "profile_routes"}),
            ("subagents", "subagents", M1, None),
            ("routes", "routes", M1, None),
            ("main_inherit", "main", D0, None),
            ("main_backend_unsupported", "main", P, None),
        )
        for label, mode, delegation, expected in cases:
            with self.subTest(case=label):
                self.config = self._cfg(mode, delegation)
                body = self.get_ok("/health")
                self.assertEqual(body["member_models_values"], expected)

        def broken_reader() -> Mapping[str, Any] | None:
            raise OSError("config.yaml unreadable")

        ctx = ApiContext(db_path=self.db_path, config_reader=broken_reader, clock=self.clock)
        resp = dispatch(ctx, "GET", "/health", {})
        self.assertEqual((resp.status, resp.body["member_models_values"]), (200, None))
