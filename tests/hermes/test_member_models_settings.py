"""Tests for member_models manifest schema, settings, and Lead-model store."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest.mock import patch

from swarm_board import register
from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.hermes import config
from swarm_board.hermes.config import (
    SwarmSettings,
    configured_lead_model,
    read_routing_config,
    read_settings,
    remember_lead_model,
    remembered_lead_model,
    resolve_lead_model,
)
from tests.hermes.fake_ctx import FakePluginContext

REPO_ROOT = Path(__file__).resolve().parents[2]
LEAD = "lead-settings-1"


def _manifest_member_models() -> dict[str, str]:
    text = (REPO_ROOT / "plugin.yaml").read_text(encoding="utf-8")
    block = text.split("\nconfig_schema:\n", 1)[1]
    schema: dict[str, dict[str, str]] = {}
    current: dict[str, str] | None = None
    for line in block.splitlines():
        if not line.strip():
            continue
        if not line.startswith(" "):
            break
        if line.startswith("  ") and not line.startswith("    "):
            current = schema.setdefault(line.strip().rstrip(":"), {})
        elif current is not None:
            key, _, value = line.strip().partition(":")
            current[key] = value.strip()
    return schema.get("member_models", {})


class TestMemberModelsSettings(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-mm-", dir="/var/tmp")
        self.db_path = Path(self._tmpdir.name) / "plugin-data" / "swarm-board" / "swarm.db"

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def _status_and_health(self, raw_value: Any, *, present: bool = True) -> tuple[str, str]:
        ctx = FakePluginContext(db_path=self.db_path)
        if present:
            ctx.set_setting("member_models", raw_value)
        register(ctx)
        ctx.call_as_lead("swarm_admin", {"action": "start", "title": "t"}, session_id=LEAD)
        status = ctx.call_as_lead("swarm_admin", {"action": "status", "detail": "full"}, session_id=LEAD)
        api_ctx = ApiContext(db_path=self.db_path, config_reader=ctx.swarm_board_config_reader)
        health = dispatch(api_ctx, "GET", "/health", {})
        self.assertEqual(health.status, 200, health.body)
        return status["config"]["member_models"], health.body["config"]["member_models"]

    def test_manifest_declares_member_models_schema(self) -> None:
        entry = _manifest_member_models()
        self.assertEqual(entry.get("type"), "str")
        self.assertEqual(entry.get("default"), "auto")
        self.assertEqual(entry.get("choices"), "[auto, subagents, main, routes]")
        self.assertEqual(entry.get("label"), "Member models")
        desc = entry.get("description", "")
        self.assertTrue(desc.startswith('"') and desc.endswith('"'), desc)
        inner = desc[1:-1]
        self.assertNotIn('"', inner)
        self.assertIn("The coordinator is always this chat, on its own model.", inner)
        self.assertIn("auto (default):", inner)
        self.assertIn("with model routes on, fits each Member to a configured route", inner)
        self.assertIn("otherwise uses the subagent configuration.", inner)
        self.assertIn("subagents: the subagent configuration;", inner)
        self.assertNotIn("subagents (default):", inner)
        self.assertIn(
            "with model routes on, Members run on the route that carries the main model, "
            "at that route's effort.",
            inner,
        )

    def test_unset_member_models_defaults_to_auto_in_settings_status_and_health(self) -> None:
        self.assertEqual(SwarmSettings().member_models, "auto")
        ctx = FakePluginContext(db_path=self.db_path)
        self.assertEqual(read_settings(ctx).member_models, "auto")
        status_mode, health_mode = self._status_and_health(None, present=False)
        self.assertEqual(status_mode, "auto")
        self.assertEqual(health_mode, "auto")

    def test_invalid_values_fall_back_to_auto_in_status_and_health(self) -> None:
        for label, bad in (
            ("unknown_str", "fr"),
            ("empty_str", ""),
            ("uppercase", "AUTO"),
            ("int", 7),
            ("bool", True),
            ("none", None),
            ("unhashable_list", ["routes"]),
            ("unhashable_dict", {"mode": "routes"}),
        ):
            with self.subTest(case=label):
                ctx = FakePluginContext(db_path=self.db_path)
                ctx.set_setting("member_models", bad)
                self.assertEqual(read_settings(ctx).member_models, "auto")
                status_mode, health_mode = self._status_and_health(bad)
                self.assertEqual(status_mode, "auto")
                self.assertEqual(health_mode, "auto")

    def test_valid_modes_read_back_in_status_and_health(self) -> None:
        for mode in ("auto", "subagents", "main", "routes"):
            with self.subTest(mode=mode):
                ctx = FakePluginContext(db_path=self.db_path)
                ctx.set_setting("member_models", mode)
                self.assertEqual(read_settings(ctx).member_models, mode)
                status_mode, health_mode = self._status_and_health(mode)
                self.assertEqual(status_mode, mode)
                self.assertEqual(health_mode, mode)

    def test_lead_model_reads_and_writes_hold_the_same_lock(self) -> None:
        scope = str(self.db_path)
        models: dict[tuple[str, str], str] = {}

        def store(key: tuple[str, str], model: str) -> None:
            self.assertTrue(config._LEAD_MODELS_LOCK.locked(), "unlocked write")
            models[key] = model

        def lookup(key: tuple[str, str]) -> str | None:
            self.assertTrue(config._LEAD_MODELS_LOCK.locked(), "unlocked read")
            return models.get(key)

        with patch.object(config, "_LEAD_MODELS") as cache:
            cache.__setitem__.side_effect = store
            cache.get.side_effect = lookup
            remember_lead_model(scope, LEAD, "model-a")
            self.assertEqual(remembered_lead_model(scope, LEAD), "model-a")

    def test_lead_model_store_is_bounded_and_ignores_blanks(self) -> None:
        scope = str(self.db_path)
        prefix = f"bounded-{id(self)}-"
        remember_lead_model(scope, None, "m-ignored")
        remember_lead_model(scope, "   ", "m-ignored")
        remember_lead_model(scope, f"{prefix}blank", None)
        remember_lead_model(scope, f"{prefix}blank", "   ")
        self.assertIsNone(remembered_lead_model(scope, None))
        self.assertIsNone(remembered_lead_model(scope, "   "))
        self.assertIsNone(remembered_lead_model(scope, f"{prefix}blank"))

        for i in range(260):
            remember_lead_model(scope, f" {prefix}{i} ", f" model-{i} ")

        for i in range(4):
            self.assertIsNone(remembered_lead_model(scope, f"{prefix}{i}"))
        for i in range(4, 260):
            self.assertEqual(remembered_lead_model(scope, f"{prefix}{i}"), f"model-{i}")

        # Refreshing the oldest surviving entry moves it to newest before the next eviction.
        remember_lead_model(scope, f"{prefix}4", "model-4-refreshed")
        remember_lead_model(scope, f"{prefix}260", "model-260")
        self.assertEqual(remembered_lead_model(scope, f"{prefix}4"), "model-4-refreshed")
        self.assertIsNone(remembered_lead_model(scope, f"{prefix}5"))
        self.assertEqual(remembered_lead_model(scope, f"{prefix}260"), "model-260")

    def test_configured_and_resolved_lead_model_and_routing_config_reader(self) -> None:
        self.assertEqual(configured_lead_model({"default": " lead-a ", "model": "lead-b"}), "lead-a")
        self.assertEqual(configured_lead_model({"default": "", "model": " lead-b "}), "lead-b")
        self.assertEqual(configured_lead_model({"model": "lead-b"}), "lead-b")
        self.assertEqual(configured_lead_model(" lead-str "), "lead-str")
        for empty in (None, "", "   ", {}, {"default": "  "}, 42):
            self.assertIsNone(configured_lead_model(empty))

        scope = str(self.db_path)
        sid = f"resolve-{id(self)}"
        self.assertEqual(resolve_lead_model(scope, sid, {"default": "cfg-m"}), "cfg-m")
        remember_lead_model(scope, sid, "live-m")
        self.assertEqual(resolve_lead_model(scope, sid, {"default": "cfg-m"}), "live-m")
        self.assertEqual(resolve_lead_model(scope, None, "str-m"), "str-m")

        ctx = FakePluginContext(
            db_path=self.db_path,
            config={"delegation": {"backend": "model_map"}, "model": {"default": "lead-m"}},
        )
        self.assertEqual(read_routing_config(ctx), ({"backend": "model_map"}, {"default": "lead-m"}))
        ctx.config_error = RuntimeError("unreadable")
        self.assertEqual(read_routing_config(ctx), ({}, None))

    def test_health_main_pinned_messages_and_no_base_url_leak(self) -> None:
        cases: tuple[tuple[str, dict[str, Any], str], ...] = (
            (
                "model",
                {"model": "sub-m"},
                "Member models is 'main', but delegation.model pins every subagent to sub-m. "
                "Members run on the subagent model. Clear delegation.model and delegation.provider "
                "(Settings \u25b8 Model \u25b8 Subagents) to follow the main model.",
            ),
            (
                "provider",
                {"provider": "openrouter"},
                "Member models is 'main', but delegation.provider pins every subagent to provider "
                "'openrouter'. Members run on the subagent model. Clear delegation.model and "
                "delegation.provider (Settings \u25b8 Model \u25b8 Subagents) to follow the main model.",
            ),
            (
                "base_url",
                {"base_url": "https://api.example.test/v1?api_key=secret-tok"},
                "Member models is 'main', but delegation.base_url pins every subagent to a custom "
                "endpoint. Members run on the subagent model. Clear delegation.base_url to follow "
                "the main model.",
            ),
        )
        for label, delegation, expected in cases:
            with self.subTest(case=label):
                ctx = FakePluginContext(db_path=self.db_path, config={"delegation": delegation})
                ctx.set_setting("member_models", "main")
                api_ctx = ApiContext(db_path=self.db_path, config_reader=ctx.swarm_board_config_reader)
                health = dispatch(api_ctx, "GET", "/health", {})
                self.assertEqual(health.status, 200, health.body)
                self.assertEqual(health.body["member_models_available"], False)
                self.assertEqual(health.body["member_models_reason"], "main_pinned")
                self.assertEqual(health.body["member_models_message"], expected)
                raw_json = json.dumps(health.body)
                self.assertNotIn("api.example.test", raw_json)
                self.assertNotIn("secret-tok", raw_json)
