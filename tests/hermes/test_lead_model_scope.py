"""Regression tests for storage-scoped Lead model tracking."""

from __future__ import annotations

import sqlite3
import sys
import unittest
from pathlib import Path
from types import ModuleType
from typing import Any
from unittest import mock

from swarm_board import register
from swarm_board.hermes import hooks
from swarm_board.hermes.config import remember_lead_model, remembered_lead_model, resolve_lead_model
from swarm_board.hermes.tools import marker
from tests.hermes.fake_ctx import FakePluginContext, pre_llm_call_payload
from tests.hermes.test_hooks import HookTestCase


def _opt(name: str, model: str) -> dict[str, Any]:
    return {"name": name, "model": model, "description": f"{name} route", "provider": "openrouter"}


ROUTES: list[dict[str, Any]] = [
    _opt("cfg-route", "cfg-model"),
    _opt("cfg-b-route", "cfg-b-model"),
    _opt("live-a-route", "live-a-model"),
    _opt("live-b-route", "live-b-model"),
    _opt("live-a2-route", "live-a2-model"),
]


def _main_config(default_model: str, options: list[dict[str, Any]] = ROUTES) -> dict[str, Any]:
    return {
        "model": {"default": default_model},
        "delegation": {"backend": "model_map", "backends": {"model_map": {"options": options}}},
        "plugins": {"entries": {"swarm-board": {"settings": {"member_models": "main"}}}},
    }


def _hermes_home_modules(active_home: list[Path]) -> dict[str, ModuleType]:
    """Fake ``hermes_constants`` and ``plugins.plugin_storage`` driven by ``active_home[0]``."""

    def get_hermes_home() -> Path:
        return active_home[0]

    def plugin_data_dir(name: str) -> Path:
        path = active_home[0] / "plugin-data" / name
        path.mkdir(parents=True, exist_ok=True)
        return path

    def plugin_db(name: str, filename: str = "data.db") -> sqlite3.Connection:
        return sqlite3.connect(str(plugin_data_dir(name) / filename))

    hc = ModuleType("hermes_constants")
    storage = ModuleType("plugins.plugin_storage")
    plugins = ModuleType("plugins")
    for module, attrs in (
        (hc, {"get_hermes_home": get_hermes_home}),
        (storage, {"plugin_data_dir": plugin_data_dir, "plugin_db": plugin_db}),
        (plugins, {"__path__": [], "plugin_storage": storage}),
    ):
        for key, value in attrs.items():
            setattr(module, key, value)
    return {"hermes_constants": hc, "plugins": plugins, "plugins.plugin_storage": storage}


class TestLeadModelScope(HookTestCase):
    def _make_ctx(
        self,
        db_path: Path,
        *,
        default_model: str = "cfg-model",
        hermes_storage: bool = False,
    ) -> FakePluginContext:
        ctx = FakePluginContext(
            db_path=db_path,
            profile_name="default",
            hermes_storage=hermes_storage,
            config=_main_config(default_model),
        )
        register(ctx)
        return ctx

    def _observe(self, ctx: FakePluginContext, session_id: str, model: str) -> None:
        ctx.fire("pre_llm_call", **{**pre_llm_call_payload(session_id=session_id), "model": model})

    def _start(
        self, ctx: FakePluginContext, session_id: str, title: str, member: str = "impl-1"
    ) -> tuple[str, str | None]:
        started = ctx.call_as_lead(
            "swarm_admin",
            {"action": "start", "title": title, "members": [{"name": member, "role": "worker"}]},
            session_id=session_id,
            conversation_id=session_id,
        )
        self.assertTrue(started["ok"], started)
        envelopes = started["brief_envelopes"]
        self.assertEqual(len(envelopes), 1, started)
        option: str | None = envelopes[0]["option"]
        return str(started["swarm_id"]), option

    def _enlist_option(self, ctx: FakePluginContext, session_id: str, member: str) -> str | None:
        enlisted = ctx.call_as_lead(
            "swarm_admin",
            {"action": "enlist", "members": [{"name": member, "role": "worker"}]},
            session_id=session_id,
            conversation_id=session_id,
        )
        self.assertTrue(enlisted["ok"], enlisted)
        envelopes = enlisted["brief_envelopes"]
        self.assertEqual(len(envelopes), 1, enlisted)
        option: str | None = envelopes[0]["option"]
        return option

    def _dispatch_option(
        self, ctx: FakePluginContext, session_id: str, swarm_id: str, member: str
    ) -> str | None:
        after, _ = ctx.apply_tool_request(
            "delegate_task",
            {"tasks": [{"goal": f"{marker(swarm_id, member)} Work for {member}"}]},
            session_id=session_id,
            conversation_id=session_id,
            task_id=f"turn-{session_id}-{member}",
        )
        option: str | None = after["tasks"][0].get("option")
        return option

    def _probe_route(self, ctx: FakePluginContext, session_id: str) -> str | None:
        swarm_id, start_option = self._start(ctx, session_id, f"Probe {session_id}")
        dispatch_option = self._dispatch_option(ctx, session_id, swarm_id, "impl-1")
        closed = ctx.call_as_lead(
            "swarm_admin",
            {"action": "close", "summary": "probe done"},
            session_id=session_id,
            conversation_id=session_id,
        )
        self.assertTrue(closed["ok"], closed)
        self.assertEqual(dispatch_option, start_option)
        return start_option

    def test_two_registrations_same_session_and_profile_stay_isolated(self) -> None:
        db_a = self.root / "profile-a" / "swarm.db"
        db_b = self.root / "profile-b" / "swarm.db"
        ctx_a = self._make_ctx(db_a, default_model="cfg-model")
        ctx_b = self._make_ctx(db_b, default_model="cfg-b-model")
        self.assertEqual(ctx_a.profile_name, "default")
        self.assertEqual(ctx_b.profile_name, "default")
        lead = f"lead-shared-{id(self)}"

        self._observe(ctx_a, lead, "live-a-model")
        self.assertFalse(db_a.exists())
        self.assertFalse(db_b.exists())

        sid_b, start_opt_b = self._start(ctx_b, lead, "Swarm B")
        self.assertEqual(start_opt_b, "cfg-b-route")
        self.assertEqual(self._enlist_option(ctx_b, lead, "impl-2"), "cfg-b-route")
        self.assertEqual(self._dispatch_option(ctx_b, lead, sid_b, "impl-1"), "cfg-b-route")

        sid_a, start_opt_a = self._start(ctx_a, lead, "Swarm A")
        self.assertEqual(start_opt_a, "live-a-route")
        self.assertEqual(self._enlist_option(ctx_a, lead, "impl-2"), "live-a-route")
        self.assertEqual(self._dispatch_option(ctx_a, lead, sid_a, "impl-1"), "live-a-route")

        self._observe(ctx_b, lead, "live-b-model")
        self.assertEqual(self._enlist_option(ctx_a, lead, "impl-3"), "live-a-route")
        self.assertEqual(self._dispatch_option(ctx_a, lead, sid_a, "impl-1"), "live-a-route")
        self.assertEqual(self._enlist_option(ctx_b, lead, "impl-3"), "live-b-route")
        self.assertEqual(self._dispatch_option(ctx_b, lead, sid_b, "impl-1"), "live-b-route")

        self._observe(ctx_a, lead, "live-a2-model")
        self.assertEqual(self._enlist_option(ctx_a, lead, "impl-4"), "live-a2-route")
        self.assertEqual(self._dispatch_option(ctx_a, lead, sid_a, "impl-1"), "live-a2-route")
        self.assertEqual(self._enlist_option(ctx_b, lead, "impl-4"), "live-b-route")
        self.assertEqual(self._dispatch_option(ctx_b, lead, sid_b, "impl-1"), "live-b-route")

    def _check_two_registrations_trailing_space(self) -> None:
        home_a = self.root / "literal"
        home_b = self.root / "literal "
        active_home = [home_a]

        with mock.patch.dict(sys.modules, _hermes_home_modules(active_home)):
            ctx_a = self._make_ctx(self.root / "unused-a.db", default_model="cfg-model", hermes_storage=True)
            ctx_b = self._make_ctx(
                self.root / "unused-b.db", default_model="cfg-b-model", hermes_storage=True
            )

            active_home[0] = home_a
            scope_a = hooks._storage_scope(ctx_a)
            active_home[0] = home_b
            scope_b = hooks._storage_scope(ctx_b)
            self.assertNotEqual(scope_a, scope_b)
            self.assertEqual(scope_a, scope_b.strip())

            lead = f"lead-ws-{id(self)}"
            active_home[0] = home_a
            self._observe(ctx_a, lead, "live-a-model")
            sid_a, start_opt_a = self._start(ctx_a, lead, "Literal A")
            self.assertEqual(start_opt_a, "live-a-route")
            self.assertEqual(self._enlist_option(ctx_a, lead, "impl-2"), "live-a-route")
            self.assertEqual(self._dispatch_option(ctx_a, lead, sid_a, "impl-1"), "live-a-route")

            active_home[0] = home_b
            sid_b, start_opt_b = self._start(ctx_b, lead, "Literal B")
            self.assertEqual(start_opt_b, "cfg-b-route")
            self.assertEqual(self._enlist_option(ctx_b, lead, "impl-2"), "cfg-b-route")
            self.assertEqual(self._dispatch_option(ctx_b, lead, sid_b, "impl-1"), "cfg-b-route")

            self._observe(ctx_b, lead, "live-b-model")
            self.assertEqual(self._enlist_option(ctx_b, lead, "impl-3"), "live-b-route")
            self.assertEqual(self._dispatch_option(ctx_b, lead, sid_b, "impl-1"), "live-b-route")
            active_home[0] = home_a
            self.assertEqual(self._enlist_option(ctx_a, lead, "impl-3"), "live-a-route")
            self.assertEqual(self._dispatch_option(ctx_a, lead, sid_a, "impl-1"), "live-a-route")

            self._observe(ctx_a, lead, "live-a2-model")
            self.assertEqual(self._enlist_option(ctx_a, lead, "impl-4"), "live-a2-route")
            self.assertEqual(self._dispatch_option(ctx_a, lead, sid_a, "impl-1"), "live-a2-route")
            active_home[0] = home_b
            self.assertEqual(self._enlist_option(ctx_b, lead, "impl-4"), "live-b-route")
            self.assertEqual(self._dispatch_option(ctx_b, lead, sid_b, "impl-1"), "live-b-route")

            self.assertFalse((self.root / "unused-a.db").exists())
            self.assertFalse((self.root / "unused-b.db").exists())

    def _check_single_registration_dynamic_scope(self) -> None:
        home_a = self.root / "dynamic"
        home_b = self.root / "dynamic "
        active_home = [home_a]

        with mock.patch.dict(sys.modules, _hermes_home_modules(active_home)):
            ctx = self._make_ctx(self.root / "unused-dyn.db", default_model="cfg-model", hermes_storage=True)
            active_home[0] = home_a
            scope_a = hooks._storage_scope(ctx)
            active_home[0] = home_b
            scope_b = hooks._storage_scope(ctx)
            self.assertNotEqual(scope_a, scope_b)
            self.assertEqual(scope_a, scope_b.strip())

            lead = f"lead-dyn-{id(self)}"
            active_home[0] = home_a
            self._observe(ctx, lead, "live-a-model")
            sid_a, start_opt_a = self._start(ctx, lead, "Dynamic A")
            self.assertEqual(start_opt_a, "live-a-route")
            self.assertEqual(self._enlist_option(ctx, lead, "impl-2"), "live-a-route")
            self.assertEqual(self._dispatch_option(ctx, lead, sid_a, "impl-1"), "live-a-route")

            active_home[0] = home_b
            sid_b, start_opt_b = self._start(ctx, lead, "Dynamic B")
            self.assertEqual(start_opt_b, "cfg-route")
            self.assertEqual(self._enlist_option(ctx, lead, "impl-2"), "cfg-route")
            self.assertEqual(self._dispatch_option(ctx, lead, sid_b, "impl-1"), "cfg-route")

            self._observe(ctx, lead, "live-b-model")
            self.assertEqual(self._enlist_option(ctx, lead, "impl-3"), "live-b-route")
            self.assertEqual(self._dispatch_option(ctx, lead, sid_b, "impl-1"), "live-b-route")

            active_home[0] = home_a
            self.assertEqual(self._enlist_option(ctx, lead, "impl-3"), "live-a-route")
            self.assertEqual(self._dispatch_option(ctx, lead, sid_a, "impl-1"), "live-a-route")
            self.assertFalse((self.root / "unused-dyn.db").exists())

    def test_trailing_whitespace_storage_scopes_and_dynamic_resolution(self) -> None:
        with self.subTest("two_registrations_trailing_space"):
            self._check_two_registrations_trailing_space()
        with self.subTest("single_registration_dynamic_scope"):
            self._check_single_registration_dynamic_scope()

    def test_same_scope_different_lead_sessions_stay_separate(self) -> None:
        ctx = self._make_ctx(self.root / "single" / "swarm.db", default_model="cfg-model")
        lead_1 = f"lead-one-{id(self)}"
        lead_2 = f"lead-two-{id(self)}"

        self._observe(ctx, lead_1, "live-a-model")
        sid_1, start_opt_1 = self._start(ctx, lead_1, "Swarm 1")
        self.assertEqual(start_opt_1, "live-a-route")
        self.assertEqual(self._enlist_option(ctx, lead_1, "impl-2"), "live-a-route")
        self.assertEqual(self._dispatch_option(ctx, lead_1, sid_1, "impl-1"), "live-a-route")

        sid_2, start_opt_2 = self._start(ctx, lead_2, "Swarm 2")
        self.assertEqual(start_opt_2, "cfg-route")
        self.assertEqual(self._enlist_option(ctx, lead_2, "impl-2"), "cfg-route")
        self.assertEqual(self._dispatch_option(ctx, lead_2, sid_2, "impl-1"), "cfg-route")

        self._observe(ctx, lead_2, "live-b-model")
        self.assertEqual(self._enlist_option(ctx, lead_2, "impl-3"), "live-b-route")
        self.assertEqual(self._dispatch_option(ctx, lead_2, sid_2, "impl-1"), "live-b-route")
        self.assertEqual(self._enlist_option(ctx, lead_1, "impl-3"), "live-a-route")
        self.assertEqual(self._dispatch_option(ctx, lead_1, sid_1, "impl-1"), "live-a-route")

    def test_mixed_scope_shared_cap_eviction_and_refresh_order(self) -> None:
        db_a = self.root / "cap-a" / "swarm.db"
        db_b = self.root / "cap-b" / "swarm.db"
        ctx_a = self._make_ctx(db_a, default_model="cfg-model")
        ctx_b = self._make_ctx(db_b, default_model="cfg-b-model")
        prefix = f"cap-{id(self)}-"

        for i in range(128):
            self._observe(ctx_a, f"{prefix}{i}", "live-a-model")
        for i in range(128):
            self._observe(ctx_b, f"{prefix}{i}", "live-b-model")
        self.assertFalse(db_a.exists())
        self.assertFalse(db_b.exists())

        self.assertEqual(self._probe_route(ctx_a, f"{prefix}0"), "live-a-route")
        self._observe(ctx_b, f"{prefix}128", "live-b-model")
        self.assertEqual(self._probe_route(ctx_a, f"{prefix}0"), "cfg-route")
        self.assertEqual(self._probe_route(ctx_b, f"{prefix}0"), "live-b-route")

        self._observe(ctx_a, f"{prefix}1", "live-a2-model")
        self._observe(ctx_b, f"{prefix}129", "live-b-model")
        self.assertEqual(self._probe_route(ctx_a, f"{prefix}1"), "live-a2-route")
        self.assertEqual(self._probe_route(ctx_a, f"{prefix}2"), "cfg-route")
        self.assertEqual(self._probe_route(ctx_b, f"{prefix}1"), "live-b-route")
        self.assertEqual(self._probe_route(ctx_b, f"{prefix}2"), "live-b-route")

    def test_direct_helpers_ignore_empty_scopes_and_preserve_verbatim_scopes(self) -> None:
        sid = f"direct-{id(self)}"
        for empty in (None, ""):
            remember_lead_model(empty, sid, "ignored-model")
            self.assertIsNone(remembered_lead_model(empty, sid))
            self.assertEqual(resolve_lead_model(empty, sid, {"default": "cfg-model"}), "cfg-model")

        scope_plain = f"/var/tmp/scope-{id(self)}"
        scope_trailing = f"{scope_plain} "
        scope_spaces = "   "

        remember_lead_model(scope_plain, sid, "plain-model")
        self.assertEqual(remembered_lead_model(scope_plain, sid), "plain-model")
        self.assertEqual(resolve_lead_model(scope_plain, sid, {"default": "cfg-model"}), "plain-model")
        self.assertIsNone(remembered_lead_model(scope_trailing, sid))
        self.assertEqual(resolve_lead_model(scope_trailing, sid, {"default": "cfg-model"}), "cfg-model")
        self.assertIsNone(remembered_lead_model(scope_spaces, sid))
        self.assertEqual(resolve_lead_model(scope_spaces, sid, {"default": "cfg-model"}), "cfg-model")
        self.assertIsNone(remembered_lead_model(None, sid))
        self.assertIsNone(remembered_lead_model("", sid))

        remember_lead_model(scope_trailing, sid, "trailing-model")
        remember_lead_model(scope_spaces, sid, "spaces-model")
        self.assertEqual(remembered_lead_model(scope_plain, sid), "plain-model")
        self.assertEqual(remembered_lead_model(scope_trailing, sid), "trailing-model")
        self.assertEqual(remembered_lead_model(scope_spaces, sid), "spaces-model")
        self.assertEqual(resolve_lead_model(scope_plain, sid, {"default": "cfg-model"}), "plain-model")
        self.assertEqual(resolve_lead_model(scope_trailing, sid, {"default": "cfg-model"}), "trailing-model")
        self.assertEqual(resolve_lead_model(scope_spaces, sid, {"default": "cfg-model"}), "spaces-model")
        self.assertIsNone(remembered_lead_model(f"{scope_plain}  ", sid))
        self.assertEqual(resolve_lead_model(f"{scope_plain}  ", sid, {"default": "cfg-model"}), "cfg-model")


if __name__ == "__main__":
    unittest.main()
