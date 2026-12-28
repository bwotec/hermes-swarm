"""Adapter-seam tests: the plugin driven only through ``register(ctx)`` + ``FakePluginContext``."""

from __future__ import annotations

import ast
import errno
import json
import os
import re
import sqlite3
import stat
import sys
import tempfile
import threading
import unittest
from collections.abc import Callable, Mapping
from pathlib import Path
from types import ModuleType
from typing import Any
from unittest import mock

from swarm_board import register
from swarm_board.core import SwarmBoard
from tests.hermes.fake_ctx import FakePluginContext, subagent_start_payload
from tests.hermes.test_skill_research_split import MIXED_WAVE_WARNING

REPO_ROOT = Path(__file__).resolve().parents[2]
TOOL_NAMES = {"swarm_admin", "swarm_post", "swarm_read"}


def _manifest_list(key: str) -> list[str]:
    text = (REPO_ROOT / "plugin.yaml").read_text(encoding="utf-8")
    match = re.search(rf"^{key}:\s*\[(.*?)\]\s*$", text, re.MULTILINE)
    if match is None:
        raise AssertionError(f"plugin.yaml has no inline list for {key}")
    return [item.strip() for item in match.group(1).split(",") if item.strip()]


def _manifest_config_schema() -> dict[str, dict[str, str]]:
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
    return schema


class PluginTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-hermes-", dir="/var/tmp")
        self.root = Path(self._tmpdir.name)
        self.ctx = FakePluginContext(db_path=self.root / "plugin-data" / "swarm-board" / "swarm.db")

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def registered(self) -> FakePluginContext:
        register(self.ctx)
        return self.ctx


class TestRegistration(PluginTestCase):
    def test_register_is_inert_no_files_dirs_connections_or_threads(self) -> None:
        threads_before = {t.ident for t in threading.enumerate()}
        with mock.patch.object(sqlite3, "connect", side_effect=AssertionError("sqlite opened")) as connect:
            register(self.ctx)
        self.assertEqual(connect.call_count, 0)
        self.assertEqual(list(self.root.iterdir()), [])
        self.assertEqual({t.ident for t in threading.enumerate()}, threads_before)

    def test_registers_exactly_three_tools_in_swarm_board_toolset(self) -> None:
        ctx = self.registered()
        self.assertEqual(set(ctx.tools), TOOL_NAMES)
        self.assertEqual({t.toolset for t in ctx.tools.values()}, {"swarm_board"})
        for tool in ctx.tools.values():
            self.assertEqual(tool.schema["name"], tool.name)
            self.assertNotIn("author", tool.schema["parameters"]["properties"])
            self.assertNotIn("as", tool.schema["parameters"]["properties"])

    def test_registers_only_the_swarm_board_cli_group(self) -> None:
        ctx = self.registered()
        self.assertEqual(set(ctx.cli_commands), {"swarm-board"})
        setup_fn, handler_fn = ctx.cli_commands["swarm-board"]
        self.assertTrue(callable(setup_fn))
        self.assertTrue(callable(handler_fn))
        self.assertEqual(list(self.root.iterdir()), [])

    def test_manifest_matches_registrations_and_v1_exclusions(self) -> None:
        ctx = self.registered()
        self.assertEqual(sorted(_manifest_list("provides_tools")), sorted(ctx.tools))
        self.assertEqual(sorted(_manifest_list("provides_hooks")), sorted(ctx.hooks))
        self.assertEqual(_manifest_list("provides_middleware"), ["tool_request"])
        self.assertEqual(_manifest_list("capabilities"), [])
        manifest = (REPO_ROOT / "plugin.yaml").read_text(encoding="utf-8")
        for banned in ("swarm_wait", "DelegationProvider", "transform_tool_result"):
            self.assertNotIn(banned, manifest)
            self.assertNotIn(banned, set(ctx.tools) | set(ctx.hooks))

    def test_plugin_code_keeps_isolation_host_ready(self) -> None:
        """Hermes' isolation audit reads any ``<x>.post_message(...)`` call as ctx.post_message."""
        flagged = {"post_message", "apost_message", "inject_message"}
        hits = []
        for path in (REPO_ROOT / "swarm_board").rglob("*.py"):
            calls = [
                n for n in ast.walk(ast.parse(path.read_text(encoding="utf-8"))) if isinstance(n, ast.Call)
            ]
            hits += [
                f"{path.relative_to(REPO_ROOT)}:{call.lineno} {call.func.attr}"
                for call in calls
                if isinstance(call.func, ast.Attribute) and call.func.attr in flagged
            ]
        self.assertEqual(hits, [])

    def test_manifest_config_schema_declares_four_settings(self) -> None:
        schema = _manifest_config_schema()
        self.assertEqual(
            set(schema),
            {
                "language",
                "stall_minutes",
                "retention_days",
                "max_live_members",
                "member_models",
                "show_last_action",
                "show_work_links",
                "call_notice",
                "attachment_folders",
                "work_pictures",
                "division",
                "lane_size",
            },
        )
        folders = schema["attachment_folders"]
        self.assertEqual((folders["type"], folders["default"]), ("list", "[]"))
        self.assertEqual(
            (schema["division"]["choices"], schema["division"]["default"]),
            ('[lanes, checkers, "off"]', "lanes"),
        )
        self.assertEqual(
            (schema["show_last_action"]["type"], schema["show_last_action"]["default"]), ("bool", "true")
        )
        self.assertEqual(
            (schema["show_work_links"]["type"], schema["show_work_links"]["default"]), ("bool", "true")
        )
        self.assertEqual(schema["language"]["type"], "str")
        self.assertEqual(schema["language"]["choices"], "[auto, en, pt-BR]")
        self.assertEqual(schema["language"]["default"], "auto")
        expected_ints = {
            "stall_minutes": "10",
            "retention_days": "30",
            "max_live_members": "20",
            "lane_size": "8",
        }
        for key, default in expected_ints.items():
            self.assertEqual(schema[key]["type"], "int", key)
            self.assertEqual(schema[key]["default"], default, key)


def without_thread_warnings(warnings: list[str]) -> list[str]:
    """Drop the enlist warning about Members in no Plan thread (pinned in test_enlist_thread)."""
    return [w for w in warnings if not w.startswith("In no Plan thread:")]


LEAD = "lead-session-1"
LEAD_CONV = "lead-conv-1"
WAVE_MIXED: list[dict[str, Any]] = [
    {"name": "impl-1", "role": "worker", "option": "code"},
    {"name": "rev-1", "role": "verifier", "option": "review"},
]


class AdminTestCase(PluginTestCase):
    def setUp(self) -> None:
        super().setUp()
        register(self.ctx)

    def admin(self, args: Any, *, session_id: str = LEAD, conversation_id: str = LEAD_CONV) -> dict[str, Any]:
        return self.ctx.call_as_lead(
            "swarm_admin", args, session_id=session_id, conversation_id=conversation_id
        )

    def start(self, members: list[dict[str, Any]], **extra: Any) -> dict[str, Any]:
        return self.admin({"action": "start", "title": "Ship #6", "members": members, **extra})


class TestAdminStart(AdminTestCase):
    def test_delegated_child_is_refused_before_any_storage(self) -> None:
        result = self.ctx.call_as_child(
            "swarm_admin",
            {"action": "start", "title": "hijack"},
            session_id="child-s",
            conversation_id=LEAD_CONV,
            task_id="sa-0-aaaa",
        )
        self.assertEqual(
            result,
            {
                "ok": False,
                "error": "forbidden",
                "message": "swarm_admin is restricted to the Lead session. A Member asks @coordinator with "
                "swarm_post for what it needs and goes on with its task. Any other subagent says it in its "
                "final answer.",
            },
        )
        self.assertFalse(self.ctx.db_path.exists())

    def test_child_shaped_task_id_is_refused_even_without_child_context(self) -> None:
        result = self.ctx.call_as_lead(
            "swarm_admin", {"action": "status"}, session_id="s", task_id="sa-1-bbbb"
        )
        self.assertEqual(result["error"], "forbidden")

    def test_start_returns_directive_roster_and_brief_envelopes(self) -> None:
        self.ctx.set_delegation(independent_completions=True)
        result = self.start(WAVE_MIXED, goal="Implement tools")
        self.assertTrue(result["ok"], result)
        sid = result["swarm_id"]
        self.assertTrue(sid.startswith("sw_"))
        self.assertEqual(result["directive"], f'::swarm-board{{id="{sid}"}}')
        self.assertEqual([m["name"] for m in result["members"]], ["impl-1", "rev-1"])
        envelopes = {e["member"]: e for e in result["brief_envelopes"]}
        self.assertEqual(envelopes["impl-1"]["marker"], f"[swarm:{sid} member:impl-1]")
        self.assertEqual(envelopes["impl-1"]["role"], "worker")
        self.assertEqual(envelopes["impl-1"]["option_hint"], "code")
        self.assertEqual(envelopes["rev-1"]["option_hint"], "review")
        self.assertTrue(envelopes["rev-1"]["header"].startswith(f"[swarm:{sid} member:rev-1]"))
        self.assertIn("checkin", envelopes["rev-1"]["header"])
        self.assertEqual(without_thread_warnings(result["warnings"]), [])

    def test_second_active_swarm_for_same_lead_is_rejected_with_close_hint(self) -> None:
        first = self.start([])
        second = self.start([])
        self.assertFalse(second["ok"])
        self.assertEqual(second["error"], "conflict")
        self.assertIn(first["swarm_id"], second["message"])
        self.assertIn("close", second["message"])

    def test_without_a_stored_value_a_swarm_takes_twenty_live_members(self) -> None:
        started = self.start([{"name": f"ww{i}", "role": "scout"} for i in range(20)])
        self.assertTrue(started["ok"], started)
        self.assertEqual(started["seats"], {"limit": 20, "used": 20, "free": 0})
        refused = self.admin({"action": "enlist", "members": [{"name": "late", "role": "scout"}]})
        self.assertEqual(refused["error"], "conflict")
        self.assertIn("0 of 20 are free (max_live_members", refused["message"])

    def test_max_live_members_setting_caps_wave_one(self) -> None:
        self.ctx.set_setting("max_live_members", 2)
        members = [{"name": f"ww{i}", "role": "scout"} for i in range(3)]
        result = self.start(members)
        self.assertEqual(result["error"], "conflict")
        self.assertIn("max_live_members", result["message"])
        self.assertEqual(self.admin({"action": "status"})["error"], "not_found")

    def test_mixed_producer_verifier_wave_warns_when_independent_completions_false(self) -> None:
        result = self.start(WAVE_MIXED)
        self.assertTrue(result["ok"], result)
        self.assertIn(MIXED_WAVE_WARNING.format(names="impl-1, rev-1"), result["warnings"])
        self.assertNotIn("separate waves", " ".join(result["warnings"]))

    def test_mixed_producer_verifier_wave_does_not_warn_when_independent_completions_true(self) -> None:
        self.ctx.set_delegation(independent_completions=True)
        result = self.start(WAVE_MIXED)
        self.assertTrue(result["ok"], result)
        self.assertNotIn(MIXED_WAVE_WARNING.format(names="impl-1, rev-1"), result["warnings"])
        mixed = [w for w in result["warnings"] if "independent_completions" in w]
        self.assertEqual(mixed, [], result["warnings"])

    def test_two_inherit_writers_warn_when_worktree_isolation_false(self) -> None:
        self.ctx.set_delegation(independent_completions=True)
        writers = [{"name": "impl-1"}, {"name": "impl-2", "role": "worker", "workspace_policy": "inherit"}]
        result = self.start(writers)
        self.assertEqual(len(without_thread_warnings(result["warnings"])), 1)
        self.assertIn("worktree_isolation", result["warnings"][0])
        self.assertIn("impl-1", result["warnings"][0])
        self.assertIn("impl-2", result["warnings"][0])

    def test_worktree_writers_do_not_warn(self) -> None:
        self.ctx.set_delegation(independent_completions=True)
        writers: list[dict[str, Any]] = [
            {"name": "impl-1", "workspace_policy": "worktree"},
            {"name": "impl-2", "workspace_policy": "worktree"},
        ]
        self.assertEqual(without_thread_warnings(self.start(writers)["warnings"]), [])

    def test_disjoint_paths_writers_share_the_checkout_without_warning(self) -> None:
        """ADR 0006: checked, disjoint write sets make writers in one checkout safe."""
        self.ctx.set_delegation(independent_completions=True)
        writers: list[dict[str, Any]] = [
            {"name": "impl-1", "workspace_policy": "paths", "owned_paths": ["src/a"]},
            {"name": "impl-2", "workspace_policy": "paths", "owned_paths": ["src/b"]},
        ]
        self.assertEqual(without_thread_warnings(self.start(writers)["warnings"]), [])

    def test_writer_warning_names_the_three_safe_choices(self) -> None:
        self.ctx.set_delegation(independent_completions=True)
        text = self.start([{"name": "impl-1"}, {"name": "impl-2"}])["warnings"][0]
        self.assertIn("declare disjoint write sets", text)
        self.assertIn("one writer per wave", text)
        self.assertIn("worktree per writer", text)
        self.assertIn("delegation.worktree_isolation", text)

    def test_warnings_stay_silent_when_both_flags_true(self) -> None:
        self.ctx.set_delegation(independent_completions=True, worktree_isolation=True)
        wave: list[dict[str, Any]] = [*WAVE_MIXED, {"name": "impl-2"}]
        result = self.start(wave)
        self.assertEqual(without_thread_warnings(result["warnings"]), [])

    def test_start_without_title_is_a_validation_error(self) -> None:
        result = self.admin({"action": "start"})
        self.assertEqual(result["error"], "validation_error")

    def test_lead_without_session_id_is_refused(self) -> None:
        result = self.ctx.invoke("swarm_admin", {"action": "status"}, task_id="u-1", session_id="")
        self.assertEqual(result["error"], "validation_error")


START_DIRECTIVE_NOTE_EN = (
    "Put the 'directive' line in the reply you write now, unchanged and on its own line. "
    "Do not repeat it in progress replies; put it again only in the closing summary."
)
START_DIRECTIVE_NOTE_PT_BR = (
    "Coloque a linha 'directive' na resposta que você escrever agora, "
    "sem alterações e em uma linha própria. "
    "Não a repita nas respostas de progresso; coloque-a de novo só no resumo final."
)


class TestStartDirectiveNote(AdminTestCase):
    def _clear_language(self) -> None:
        settings = (
            self.ctx.config.get("plugins", {})
            .get("entries", {})
            .get(self.ctx.plugin_id, {})
            .get("settings", {})
        )
        if isinstance(settings, dict):
            settings.pop("language", None)

    def test_start_notes_include_english_directive_sentence_for_en_and_auto_fallback(self) -> None:
        cases: tuple[tuple[str, str | None, dict[str, Any]], ...] = (
            ("unset_auto", None, {}),
            ("explicit_en_overrides_pt_display", "en", {"display": {"language": "pt-BR"}}),
            ("auto_en_display", "auto", {"display": {"language": "en-US"}}),
            ("auto_other_display", "auto", {"display": {"language": "fr"}}),
        )
        for label, setting, config in cases:
            with self.subTest(case=label):
                self.ctx.config = dict(config)
                if setting is None:
                    self._clear_language()
                else:
                    self.ctx.set_setting("language", setting)
                started = self.start([{"name": "ss1", "role": "scout", "brief": "Work."}])
                try:
                    self.assertTrue(started["ok"], started)
                    self.assertEqual(started["notes"], [START_DIRECTIVE_NOTE_EN])
                finally:
                    self.assertTrue(self.admin({"action": "close"})["ok"])

    def test_start_notes_include_pt_br_directive_sentence_for_pt_br_and_auto_display(self) -> None:
        cases: tuple[tuple[str, str | None, dict[str, Any]], ...] = (
            ("explicit_pt_br_unset_display", "pt-BR", {}),
            ("explicit_pt_br_overrides_en_display", "pt-BR", {"display": {"language": "en"}}),
            ("unset_language_pt_br_display", None, {"display": {"language": "pt-BR"}}),
            ("auto_pt_br_display", "auto", {"display": {"language": "pt-BR"}}),
            ("auto_pt_display", "auto", {"display": {"language": "pt"}}),
        )
        for label, setting, config in cases:
            with self.subTest(case=label):
                self.ctx.config = dict(config)
                if setting is None:
                    self._clear_language()
                else:
                    self.ctx.set_setting("language", setting)
                started = self.start([{"name": "ss1", "role": "scout", "brief": "Work."}])
                try:
                    self.assertTrue(started["ok"], started)
                    self.assertEqual(started["notes"], [START_DIRECTIVE_NOTE_PT_BR])
                finally:
                    self.assertTrue(self.admin({"action": "close"})["ok"])

    def test_start_notes_fail_open_to_english_on_config_errors(self) -> None:
        self.ctx.config = {"display": {"language": "pt-BR"}}
        self.ctx.config_error = RuntimeError("unreadable")
        started_cfg_err = self.start([{"name": "ss1", "role": "scout", "brief": "Work."}])
        try:
            self.assertTrue(started_cfg_err["ok"], started_cfg_err)
            self.assertEqual(started_cfg_err["notes"], [START_DIRECTIVE_NOTE_EN])
        finally:
            self.ctx.config_error = None
            self.assertTrue(self.admin({"action": "close"})["ok"])

        self.ctx.config = {}
        self.ctx.set_setting("language", "pt-BR")
        with mock.patch.object(self.ctx, "get_config", side_effect=RuntimeError("boom")):
            started_get_err = self.start([{"name": "ss2", "role": "scout", "brief": "Work."}])
        try:
            self.assertTrue(started_get_err["ok"], started_get_err)
            self.assertEqual(started_get_err["notes"], [START_DIRECTIVE_NOTE_EN])
        finally:
            self.assertTrue(self.admin({"action": "close"})["ok"])

        self.ctx.config = {"display": {"language": "pt-BR"}}
        self.ctx.config_error = RuntimeError("unreadable")
        with mock.patch.object(self.ctx, "get_config", side_effect=RuntimeError("boom")):
            started_both_err = self.start([{"name": "ss3", "role": "scout", "brief": "Work."}])
        try:
            self.assertTrue(started_both_err["ok"], started_both_err)
            self.assertEqual(started_both_err["notes"], [START_DIRECTIVE_NOTE_EN])
        finally:
            self.ctx.config_error = None
            self.assertTrue(self.admin({"action": "close"})["ok"])

    def test_start_preserves_routing_notes_and_enlist_omits_directive_note(self) -> None:
        auto_note = (
            "Member models is 'auto' (routes): Members are fitted to configured routes by name "
            "and description; a Member without a fitting route runs on the default route 'general'."
        )
        model_map: dict[str, Any] = {
            "backend": "model_map",
            "backends": {
                "model_map": {
                    "default": "general",
                    "options": [
                        {
                            "name": "general",
                            "description": "general route",
                            "model": "gen-m",
                            "provider": "p",
                        }
                    ],
                }
            },
        }
        for language, expected_directive in (
            ("en", START_DIRECTIVE_NOTE_EN),
            ("pt-BR", START_DIRECTIVE_NOTE_PT_BR),
        ):
            with self.subTest(language=language, routing="default"):
                self.ctx.config = {}
                self.ctx.set_setting("language", language)
                started = self.start([{"name": "ss1", "role": "scout", "brief": "Work."}])
                try:
                    self.assertEqual(started["notes"], [expected_directive])
                    enlisted = self.admin(
                        {"action": "enlist", "members": [{"name": "ss2", "role": "scout", "brief": "More."}]}
                    )
                    self.assertTrue(enlisted["ok"], enlisted)
                    self.assertNotIn("directive", enlisted)
                    self.assertEqual(enlisted["notes"], [])
                finally:
                    self.assertTrue(self.admin({"action": "close"})["ok"])

            with self.subTest(language=language, routing="model_map"):
                self.ctx.config = {"delegation": model_map}
                self.ctx.set_setting("language", language)
                self.ctx.set_setting("member_models", "auto")
                started = self.start(
                    [{"name": "ss1", "role": "scout", "option": "general", "brief": "Work."}]
                )
                try:
                    self.assertEqual(started["notes"], [expected_directive, auto_note])
                    enlisted = self.admin(
                        {
                            "action": "enlist",
                            "members": [
                                {"name": "ss2", "role": "scout", "option": "general", "brief": "More."}
                            ],
                        }
                    )
                    self.assertTrue(enlisted["ok"], enlisted)
                    self.assertNotIn("directive", enlisted)
                    self.assertEqual(enlisted["notes"], [auto_note])
                finally:
                    self.assertTrue(self.admin({"action": "close"})["ok"])


class SwarmTestCase(AdminTestCase):
    """A started Swarm with Wave 1 ``impl-1`` (worker) and ``rev-1`` (verifier)."""

    def setUp(self) -> None:
        super().setUp()
        self.ctx.set_delegation(independent_completions=True)
        started = self.start(WAVE_MIXED)
        self.assertTrue(started["ok"], started)
        self.sid: str = started["swarm_id"]

    def child(
        self,
        tool: str,
        args: Any,
        *,
        task_id: str = "sa-0-impl",
        session_id: str = "child-impl",
        conv: str = LEAD_CONV,
    ) -> dict[str, Any]:
        return self.ctx.call_as_child(
            tool, args, session_id=session_id, conversation_id=conv, task_id=task_id
        )

    def spawn(
        self, *, task_id: str = "sa-0-impl", session_id: str = "child-impl", goal: str = "Work."
    ) -> None:
        """The Lead dispatches a subagent: Hermes fires subagent_start with the Lead as parent."""
        self.ctx.fire(
            "subagent_start",
            **subagent_start_payload(
                parent_session_id=LEAD,
                child_subagent_id=task_id,
                child_session_id=session_id,
                child_goal=goal,
            ),
        )

    def checkin(self, member: str, **kw: Any) -> dict[str, Any]:
        """A direct child of the Lead (recorded by subagent_start) claims ``member``."""
        # The marker arrives before the session id, so Check-in must open the Run.
        self.spawn(
            task_id=kw.get("task_id", "sa-0-impl"), session_id="", goal=f"[swarm:{self.sid} member:{member}]"
        )
        return self.child("swarm_read", {"action": "checkin", "swarm_id": self.sid, "member": member}, **kw)


class TestCheckinAndKill(SwarmTestCase):
    def test_checkin_binds_runtime_identity_when_conversation_matches(self) -> None:
        result = self.checkin("impl-1")
        self.assertEqual(
            result,
            {
                "ok": True,
                "swarm_id": self.sid,
                "member": "impl-1",
                "run_state": "running",
                "subagent_id": "sa-0-impl",
                "child_session_id": "child-impl",
            },
        )

    def test_checkin_fails_closed_on_foreign_conversation(self) -> None:
        result = self.checkin("impl-1", conv="other-lead-conv")
        self.assertEqual(result["error"], "authorization_error")
        self.assertTrue(self.checkin("impl-1")["ok"])

    def test_checkin_is_refused_for_the_lead_and_without_lineage(self) -> None:
        lead = self.ctx.call_as_lead(
            "swarm_read", {"action": "checkin", "swarm_id": self.sid, "member": "impl-1"}, session_id=LEAD
        )
        self.assertEqual(lead["error"], "forbidden")
        no_conv = self.checkin("impl-1", conv="")
        self.assertEqual(no_conv["error"], "forbidden")

    def test_checkin_as_coordinator_is_refused(self) -> None:
        self.assertEqual(self.checkin("coordinator")["error"], "authorization_error")

    def test_checkin_into_a_killed_slot_is_refused(self) -> None:
        self.assertTrue(self.admin({"action": "kill", "member": "impl-1"})["ok"])
        self.assertEqual(self.checkin("impl-1")["error"], "conflict")

    def test_checkin_into_a_slot_owned_by_another_live_task_is_refused(self) -> None:
        self.assertTrue(self.checkin("impl-1")["ok"])
        thief = self.checkin("impl-1", task_id="sa-9-thief", session_id="child-thief")
        self.assertEqual(thief["error"], "conflict")
        self.assertTrue(self.checkin("impl-1")["ok"], "the owner may check in again")

    def test_kill_running_member_returns_stop_guidance(self) -> None:
        self.checkin("impl-1")
        result = self.admin({"action": "kill", "member": "impl-1"})
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["run_state"], "killed")
        self.assertEqual(result["previous_state"], "running")
        self.assertEqual(result["guidance"], 'delegate_task(action="stop", subagent_id="sa-0-impl")')

    def test_kill_planned_member_needs_no_stop_guidance(self) -> None:
        result = self.admin({"action": "kill", "member": "rev-1"})
        self.assertEqual(result["run_state"], "killed")
        self.assertIsNone(result["guidance"])

    def test_kill_unknown_member_is_not_found(self) -> None:
        self.assertEqual(self.admin({"action": "kill", "member": "ghost"})["error"], "not_found")


class TestPostAndReadIdentity(SwarmTestCase):
    def post(self, args: Any, **kw: Any) -> dict[str, Any]:
        return self.child("swarm_post", args, **kw)

    def lead(self, tool: str, args: Any, *, session_id: str = LEAD) -> dict[str, Any]:
        return self.ctx.call_as_lead(tool, args, session_id=session_id, conversation_id=LEAD_CONV)

    def lead_messages(self) -> list[dict[str, Any]]:
        result = self.lead("swarm_read", {"since": 0})
        self.assertTrue(result["ok"], result)
        messages: list[dict[str, Any]] = result["messages"]
        return messages

    def test_bound_child_posts_as_its_own_member(self) -> None:
        self.checkin("impl-1")
        self.lead("swarm_post", {"text": "go"})
        result = self.post({"text": "[checkpoint] parser ready @rev-1 see #1", "refs": [1]})
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["swarm_id"], self.sid)
        self.assertEqual(result["author"], "impl-1")
        self.assertEqual(result["seq"], 2)
        self.assertEqual(result["mentions"], ["rev-1"])
        self.assertFalse(result["mention_all"])
        self.assertEqual(result["refs"], [1])
        self.assertEqual(result["warnings"], [])
        self.assertIn("rev", result)

    def test_model_supplied_author_cannot_post_as_another_member(self) -> None:
        self.checkin("impl-1")
        self.checkin("rev-1", task_id="sa-1-rev", session_id="child-rev")
        spoof = self.post({"text": "LGTM, ship it", "author": "rev-1"})
        self.assertEqual(spoof["error"], "validation_error")
        as_lead = self.post({"text": "closing", "as": "coordinator"})
        self.assertEqual(as_lead["error"], "validation_error")
        self.assertEqual(self.lead_messages(), [])
        honest = self.post({"text": "my own words"})
        self.assertEqual(honest["author"], "impl-1")

    def test_lead_posts_as_coordinator(self) -> None:
        result = self.lead("swarm_post", {"text": "@impl-1 start with the parser"})
        self.assertEqual(result["author"], "coordinator")
        self.assertEqual(result["mentions"], ["impl-1"])

    def test_unbound_child_is_told_to_check_in(self) -> None:
        result = self.post({"text": "hello"})
        self.assertEqual(result["error"], "not_bound")
        self.assertIn('swarm_read(action="checkin"', result["message"])
        self.assertEqual(result["swarm_id"], self.sid)
        self.assertEqual(self.child("swarm_read", {})["error"], "not_bound")

    def test_unknown_caller_from_another_lineage_learns_nothing(self) -> None:
        result = self.post({"text": "hi"}, task_id="sa-5-x", session_id="other", conv="other-conv")
        self.assertEqual(result["error"], "not_bound")
        self.assertNotIn(self.sid, json_text(result))
        read = self.child("swarm_read", {"since": 0}, task_id="sa-5-x", session_id="other", conv="other-conv")
        self.assertEqual(read["error"], "not_bound")
        self.assertNotIn("messages", read)

    def test_bound_child_with_mismatched_conversation_is_refused(self) -> None:
        self.checkin("impl-1")
        self.assertEqual(self.post({"text": "x"}, conv="other-conv")["error"], "authorization_error")
        self.assertEqual(self.child("swarm_read", {}, conv="other-conv")["error"], "authorization_error")

    def test_swarm_id_guard_blocks_writes_to_a_foreign_swarm(self) -> None:
        self.checkin("impl-1")
        other = self.ctx.call_as_lead(
            "swarm_admin",
            {"action": "start", "title": "other"},
            session_id="lead-2",
            conversation_id="conv-2",
        )
        foreign = other["swarm_id"]
        self.assertEqual(self.post({"text": "x", "swarm_id": foreign})["error"], "authorization_error")
        lead2 = self.lead("swarm_post", {"text": "x", "swarm_id": self.sid}, session_id="lead-2")
        self.assertEqual(lead2["error"], "authorization_error")
        self.assertEqual(self.lead_messages(), [])
        self.assertTrue(self.post({"text": "ok", "swarm_id": self.sid})["ok"])

    def test_stale_task_cannot_ride_a_session_id_now_owned_by_another_task(self) -> None:
        self.checkin("impl-1")
        SwarmBoard(self.ctx.db_path, clock=self.ctx.clock).finish_member_run("child-impl")  # stop stand-in
        # The Lead re-dispatches the stopped slot to a fresh task that reuses the session id.
        self.spawn(task_id="sa-7-new", goal=f"[swarm:{self.sid} member:impl-1] take over")
        stale = self.post({"text": "I am still impl-1"})
        self.assertEqual(stale["error"], "authorization_error")
        self.assertEqual(self.post({"text": "fresh owner"}, task_id="sa-7-new")["author"], "impl-1")

    def test_lead_without_active_swarm_is_not_found(self) -> None:
        result = self.lead("swarm_post", {"text": "x"}, session_id="lead-without-swarm")
        self.assertEqual(result["error"], "not_found")

    def test_killed_member_can_neither_post_nor_read(self) -> None:
        self.checkin("impl-1")
        self.admin({"action": "kill", "member": "impl-1"})
        self.assertEqual(self.post({"text": "still here"})["error"], "authorization_error")
        self.assertEqual(self.child("swarm_read", {})["error"], "authorization_error")

    def test_post_refuses_an_unknown_name_and_warns_on_killed_and_stopped_mentions(self) -> None:
        self.checkin("impl-1")
        self.admin({"action": "kill", "member": "rev-1"})
        # Stands in for the subagent_stop hook: stops a Run directly in the core store without firing hooks.
        SwarmBoard(self.ctx.db_path, clock=self.ctx.clock).finish_member_run("child-impl")
        refused = self.lead("swarm_post", {"text": "@ghost @rev-1 @impl-1 please look"})
        self.assertEqual((refused["ok"], refused["unknown"]), (False, "@ghost"))
        result = self.lead("swarm_post", {"text": "`@ghost` @rev-1 @impl-1 please look"})
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["mentions"], ["impl-1"])
        warnings = " | ".join(result["warnings"])
        self.assertNotIn("@ghost", warnings)
        self.assertIn("@rev-1 is killed", warnings)
        self.assertIn("@impl-1 is stopped", warnings)
        self.assertIn("continue", warnings)

    def test_refs_must_be_positive_ints_and_are_deduped(self) -> None:
        self.checkin("impl-1")
        self.assertEqual(self.post({"text": "x", "refs": [0]})["error"], "validation_error")
        self.assertEqual(self.post({"text": "x", "refs": ["1"]})["error"], "validation_error")
        self.assertEqual(self.post({"text": "x", "refs": [True]})["error"], "validation_error")
        for text in ("one", "two"):
            self.lead("swarm_post", {"text": text})
        self.assertEqual(self.post({"text": "x", "refs": [2, 2, 1]})["refs"], [2, 1])


def json_text(value: Any) -> str:
    return json.dumps(value)


class TestReadCursor(SwarmTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.checkin("impl-1")
        for text in ("one", "two @rev-1", "three @all"):
            self.ctx.call_as_lead("swarm_post", {"text": text}, session_id=LEAD, conversation_id=LEAD_CONV)

    def read(self, args: Any) -> dict[str, Any]:
        result = self.child("swarm_read", args)
        self.assertTrue(result["ok"], result)
        return result

    def test_read_advances_cursor_only_over_returned_posts(self) -> None:
        first = self.read({"limit": 2})
        self.assertEqual(first["member"], "impl-1")
        self.assertEqual([m["seq"] for m in first["messages"]], [1, 2])
        self.assertEqual(first["messages"][0]["author"], "coordinator")
        self.assertEqual((first["cursor_before"], first["cursor_after"]), (0, 2))
        self.assertTrue(first["has_more"])
        second = self.read({})
        self.assertEqual([m["seq"] for m in second["messages"]], [3])
        self.assertEqual(second["cursor_after"], 3)
        self.assertEqual(self.read({})["messages"], [])

    def test_explicit_lookups_never_skip_unread_posts(self) -> None:
        picked = self.read({"seqs": [3]})
        self.assertEqual([m["seq"] for m in picked["messages"]], [3])
        self.assertEqual(picked["cursor_after"], 0)
        self.assertEqual([m["seq"] for m in self.read({})["messages"]], [1, 2, 3])

    def test_status_true_adds_roster_with_unread_counts(self) -> None:
        result = self.read({"status": True, "limit": 1})
        roster = {m["name"]: m for m in result["status"]["roster"]}
        self.assertEqual(set(roster), {"coordinator", "impl-1", "rev-1"})
        self.assertEqual(roster["rev-1"]["unread_mentions"], 2)
        self.assertEqual(roster["impl-1"]["run_state"], "running")
        self.assertNotIn("status", self.read({}))

    def test_invalid_read_arguments_are_validation_errors(self) -> None:
        for args in (
            {"limit": 101},
            {"limit": 0},
            {"limit": "5"},
            {"since": -1},
            {"since": 1, "seqs": [1]},
            {"seqs": [0]},
            {"status": "yes"},
            {"action": "delete"},
        ):
            result = self.child("swarm_read", args)
            self.assertEqual(result["error"], "validation_error", args)


RESULT_BUDGET = 60_000  # characters; Hermes truncates tool results above 100,000 by default


class TestReadFitsResultBudget(SwarmTestCase):
    """fit -> markSeen: the Cursor only passes posts that are in the returned string."""

    def setUp(self) -> None:
        super().setUp()
        self.checkin("impl-1")

    def post_max_size(self, count: int, filler: str) -> None:
        for i in range(count):
            head = f"[{i + 1}] "
            body = filler * ((4096 - len(head.encode())) // len(filler.encode()))
            text = head + body
            self.assertLessEqual(len(text.encode()), 4096)
            result = self.ctx.call_as_lead(
                "swarm_post", {"text": text}, session_id=LEAD, conversation_id=LEAD_CONV
            )
            self.assertTrue(result["ok"], result)

    def drain(self, args: dict[str, Any]) -> list[int]:
        delivered: list[int] = []
        for _ in range(130):  # a post of control characters takes four parts
            result = self.child("swarm_read", args)
            self.assertTrue(result["ok"], result)
            self.assertLessEqual(len(self.ctx.last_raw), RESULT_BUDGET)
            seqs = [m["seq"] for m in result["messages"]]
            if not seqs:
                self.assertFalse(result["has_more"])
                break
            if result.get("partial", {}).get("next_offset") is not None:
                self.assertEqual((result["cursor_after"], result["has_more"]), (seqs[-1] - 1, True))
                continue
            self.assertEqual(result["cursor_after"], seqs[-1])
            delivered += seqs
            if len(delivered) < 30:
                self.assertTrue(result["has_more"], "posts that did not fit must stay pending")
        return delivered

    def test_max_size_ascii_posts_are_paged_within_budget_and_never_skipped(self) -> None:
        self.post_max_size(30, "x")
        self.assertEqual(self.drain({}), list(range(1, 31)))

    def test_max_size_non_ascii_posts_are_paged_within_budget_and_never_skipped(self) -> None:
        self.post_max_size(30, "é")
        self.assertEqual(self.drain({}), list(range(1, 31)))

    def test_large_status_block_still_fits_and_never_costs_posts(self) -> None:
        wide = [
            {
                "name": f"ss{i}",
                "role": "scout",
                "workspace_policy": "inherit",
                "owned_paths": ["p" * 200] * 60,
            }
            for i in range(6)
        ]
        self.assertTrue(self.admin({"action": "enlist", "members": wide})["ok"])
        self.post_max_size(30, "\u0001")  # control characters escape to six JSON characters each
        self.assertEqual(self.drain({"status": True}), list(range(1, 31)))

    def test_explicit_refs_are_bounded_so_any_single_post_fits_a_read(self) -> None:
        huge = self.child("swarm_post", {"text": "see refs", "refs": list(range(1, 20_001))})
        self.assertEqual(huge["error"], "validation_error")
        for i in range(64):
            self.assertTrue(self.child("swarm_post", {"text": f"post {i + 1}"})["ok"])
            self.ctx.clock.advance(2)
        self.assertTrue(self.child("swarm_post", {"text": "ok", "refs": list(range(1, 65))})["ok"])

    def test_status_failure_never_loses_posts(self) -> None:
        for text in ("one", "two", "three"):
            self.ctx.call_as_lead("swarm_post", {"text": text}, session_id=LEAD, conversation_id=LEAD_CONV)
        with mock.patch("swarm_board.hermes.tools.status_page", side_effect=RuntimeError("status broke")):
            first = self.child("swarm_read", {"status": True})
        delivered = [m["seq"] for m in first.get("messages", [])]
        if first["ok"]:
            self.assertIn("status_error", first)
        delivered += [m["seq"] for m in self.child("swarm_read", {})["messages"]]
        self.assertEqual(delivered, [1, 2, 3])


class TestAdminLifecycle(SwarmTestCase):
    def core(self) -> SwarmBoard:
        """Read-only peek at History and the Board, plus the subagent_stop stand-in."""
        return SwarmBoard(self.ctx.db_path, clock=self.ctx.clock)

    def test_enlist_returns_envelopes_and_warns_against_live_writers(self) -> None:
        result = self.admin({"action": "enlist", "members": [{"name": "impl-2", "option": "code"}]})
        self.assertTrue(result["ok"], result)
        self.assertEqual(
            [e["marker"] for e in result["brief_envelopes"]], [f"[swarm:{self.sid} member:impl-2]"]
        )
        self.assertEqual(len(without_thread_warnings(result["warnings"])), 1)
        self.assertIn("impl-1, impl-2", result["warnings"][0])
        self.assertIn("worktree_isolation", result["warnings"][0])

    def test_verifier_only_wave_next_to_running_producers_does_not_warn_mixed(self) -> None:
        self.checkin("impl-1")  # Wave 1 producer still running: it is a separate delegate_task batch
        self.ctx.set_delegation(independent_completions=False, worktree_isolation=True)
        result = self.admin({"action": "enlist", "members": [{"name": "rev-2", "role": "verifier"}]})
        self.assertTrue(result["ok"], result)
        self.assertEqual(without_thread_warnings(result["warnings"]), [])

    def test_enlisted_wave_mixing_worker_and_verifier_warns(self) -> None:
        self.ctx.set_delegation(independent_completions=False, worktree_isolation=True)
        wave = [{"name": "impl-2", "role": "worker"}, {"name": "rev-2", "role": "verifier"}]
        result = self.admin({"action": "enlist", "members": wave})
        self.assertEqual(len(without_thread_warnings(result["warnings"])), 1)
        self.assertIn("independent_completions", result["warnings"][0])

    def test_enlist_never_recycles_killed_or_reserved_names(self) -> None:
        self.admin({"action": "kill", "member": "rev-1"})
        self.assertEqual(
            self.admin({"action": "enlist", "members": [{"name": "rev-1"}]})["error"], "conflict"
        )
        for name in ("coordinator", "system", "all"):
            result = self.admin({"action": "enlist", "members": [{"name": name}]})
            self.assertEqual(result["error"], "validation_error", name)
        result = self.admin({"action": "enlist", "members": [{"name": "boss", "role": "coordinator"}]})
        self.assertEqual(result["error"], "validation_error")
        self.assertEqual(self.admin({"action": "enlist"})["error"], "validation_error")

    def test_enlist_enforces_max_live_members(self) -> None:
        self.ctx.set_setting("max_live_members", 3)
        two = [{"name": "aa1", "role": "scout"}, {"name": "aa2", "role": "scout"}]
        result = self.admin({"action": "enlist", "members": two})
        self.assertEqual(result["error"], "conflict")
        self.assertIn("max_live_members", result["message"])

    def test_plan_update_bumps_rev_and_records_plan_revision(self) -> None:
        before = self.admin({"action": "status"})["swarm"]["rev"]
        result = self.admin({"action": "plan", "plan": {"goal": "ship", "threads": [{"title": "tools"}]}})
        self.assertTrue(result["ok"], result)
        self.assertGreater(result["rev"], before)
        actions = [e.action for e in self.core().list_audit_events(swarm_id=self.sid)]
        self.assertIn("plan_revision", actions)
        bad = self.admin({"action": "plan", "plan": {"threads": [{"status": "done"}]}})
        self.assertEqual(bad["error"], "validation_error")
        self.assertEqual(self.admin({"action": "plan"})["error"], "validation_error")

    def test_status_reports_roster_runs_unread_and_config_diagnostics(self) -> None:
        self.ctx.set_delegation(worktree_isolation=True)
        self.ctx.set_setting("language", "pt-BR")
        self.checkin("impl-1")
        self.ctx.call_as_lead(
            "swarm_post", {"text": "@impl-1 go"}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        status = self.admin({"action": "status", "detail": "full"})
        self.assertTrue(status["ok"], status)
        swarm = status["swarm"]
        self.assertEqual(
            (swarm["id"], swarm["title"], swarm["state"], swarm["head_seq"]),
            (self.sid, "Ship #6", "active", 1),
        )
        self.assertIn("rev", swarm)
        roster = {m["name"]: m for m in status["roster"]}
        self.assertEqual(roster["impl-1"]["run_state"], "running")
        self.assertEqual(roster["impl-1"]["runs"], 1)
        self.assertEqual(roster["impl-1"]["unread_mentions"], 1)
        self.assertEqual(roster["rev-1"]["runs"], 0)
        self.assertEqual(status["runs_total"], 1)
        self.assertFalse(status["stalled"])
        self.assertEqual(
            status["config"],
            {
                "language": "pt-BR",
                "stall_minutes": 10,
                "retention_days": 30,
                "max_live_members": 20,
                "independent_completions": True,
                "worktree_isolation": True,
                "allow_gateway_injection": False,
                "member_models": "auto",
            },
        )

    def test_status_flags_stall_after_stall_minutes_without_running_members(self) -> None:
        self.ctx.set_setting("stall_minutes", 2)
        self.checkin("impl-1")
        # Past the 2-minute stall threshold, still inside the 3 * stall_minutes confirmation window.
        self.ctx.clock.advance(240)
        self.assertFalse(self.admin({"action": "status"})["stalled"], "a running member is not a stall")
        self.core().finish_member_run("child-impl")
        self.ctx.clock.advance(60)
        early = self.admin({"action": "status"})
        self.assertEqual(early["idle_seconds"], 60)
        self.assertFalse(early["stalled"])
        self.ctx.clock.advance(60)
        self.assertTrue(self.admin({"action": "status"})["stalled"])
        self.ctx.call_as_lead(
            "swarm_post", {"text": "@impl-1 continue"}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertFalse(self.admin({"action": "status"})["stalled"], "Board activity resets the idle clock")

    def test_close_posts_done_marker_and_frees_the_lead(self) -> None:
        self.checkin("impl-1")
        result = self.admin({"action": "close", "summary": "tools merged"})
        self.assertTrue(result["ok"], result)
        self.assertEqual((result["swarm_id"], result["state"], result["head_seq"]), (self.sid, "closed", 1))
        board = self.core().read_messages(self.sid)
        self.assertEqual(board.messages[-1].author, "system")
        self.assertTrue(board.messages[-1].text.startswith("[done]"))
        self.assertEqual(self.admin({"action": "status"})["error"], "not_found")
        self.assertEqual(self.child("swarm_post", {"text": "late"})["error"], "not_bound")
        self.assertTrue(self.start([])["ok"], "the Lead may start a new Swarm after close")


class TestStatusStallFromProjection(SwarmTestCase):
    """swarm_admin status reports Stall with the projection's rule (core/projection.py)."""

    def setUp(self) -> None:
        super().setUp()
        self.ctx.set_setting("stall_minutes", 2)
        self.core = SwarmBoard(self.ctx.db_path, clock=self.ctx.clock)

    def finish(self, member: str, task_id: str, session_id: str, *, done: bool) -> None:
        self.checkin(member, task_id=task_id, session_id=session_id)
        if done:
            post = self.child(
                "swarm_post", {"text": "[done] shipped"}, task_id=task_id, session_id=session_id
            )
            self.assertTrue(post["ok"], post)
        self.core.finish_member_run(session_id)  # stands in for the subagent_stop hook

    def status(self) -> dict[str, Any]:
        result = self.admin({"action": "status", "detail": "full"})
        self.assertTrue(result["ok"], result)
        return result

    def test_every_member_done_and_stopped_is_not_a_stall(self) -> None:
        self.finish("impl-1", "sa-0-impl", "child-impl", done=True)
        self.finish("rev-1", "sa-1-rev", "child-rev", done=True)
        self.ctx.clock.advance(180)
        status = self.status()
        self.assertEqual(status["idle_seconds"], 180)
        self.assertFalse(status["stalled"])

    def test_stopped_member_without_done_and_nothing_running_is_a_stall(self) -> None:
        self.finish("impl-1", "sa-0-impl", "child-impl", done=False)
        self.finish("rev-1", "sa-1-rev", "child-rev", done=True)
        self.ctx.clock.advance(180)
        self.assertTrue(self.status()["stalled"])

    def test_a_running_member_is_not_a_stall(self) -> None:
        self.checkin("impl-1")
        self.finish("rev-1", "sa-1-rev", "child-rev", done=True)
        self.ctx.clock.advance(180)
        self.assertFalse(self.status()["stalled"])

    def test_idle_below_the_threshold_is_not_a_stall(self) -> None:
        self.finish("impl-1", "sa-0-impl", "child-impl", done=False)
        self.finish("rev-1", "sa-1-rev", "child-rev", done=True)
        self.ctx.clock.advance(60)
        status = self.status()
        self.assertEqual((status["idle_seconds"], status["stall_minutes"]), (60, 2))
        self.assertFalse(status["stalled"])


KNOWN_ERRORS = {
    "validation_error",
    "forbidden",
    "not_found",
    "not_bound",
    "conflict",
    "authorization_error",
    "busy",
    "board_error",
    "internal_error",
}


class _RaisingChildHelperCtx(FakePluginContext):
    def in_delegated_child(self, *, include_subprocesses: bool = False) -> bool:
        raise RuntimeError("context unavailable")


def _raise_config() -> dict[str, Any]:
    raise OSError("config.yaml unreadable")


class _RaisingConfigCtx(FakePluginContext):
    @property
    def swarm_board_config_reader(self) -> Callable[[], Mapping[str, Any]]:
        return _raise_config

    def get_config(self, key: str, default: Any = None) -> Any:
        raise OSError("config.yaml unreadable")


class TestNeverRaises(SwarmTestCase):
    BAD_ARGS: tuple[Any, ...] = (
        None,
        [],
        "start",
        5,
        {"action": 7},
        {"action": "start", "title": ["x"]},
        {"action": "start", "title": "t", "members": "impl-9"},
        {"action": "start", "title": "t", "members": [1]},
        {"action": "start", "title": "t", "members": [{"name": "xx", "owned_paths": "src"}]},
        {"action": "enlist", "members": [{"name": "Bad Name!"}]},
        {"action": "plan", "plan": []},
        {"action": "kill"},
        {"action": "close", "summary": 3},
        {"action": "checkin"},
        {"action": "checkin", "swarm_id": "sw_nope", "member": "impl-1"},
        {"text": 5},
        {"text": "   "},
        {"text": "x" * 5000},
        {"text": "x", "refs": "1"},
        {"text": "x", "swarm_id": 9},
        {"since": "0"},
        {"seqs": "1"},
        {"author": "rev-1"},
        {"as": "coordinator", "action": "status"},
    )

    def assert_structured_failure(self, result: dict[str, Any], label: str) -> None:
        if result.get("ok") is True:
            return
        self.assertIs(result.get("ok"), False, label)
        self.assertIn(result.get("error"), KNOWN_ERRORS, label)
        self.assertIsInstance(result.get("message"), str, label)

    def test_bad_arguments_return_structured_json_for_every_tool_and_caller(self) -> None:
        self.checkin("impl-1")
        for tool in ("swarm_admin", "swarm_post", "swarm_read"):
            for args in self.BAD_ARGS:
                label = f"{tool} {args!r}"[:120]
                self.assert_structured_failure(
                    self.ctx.call_as_lead(tool, args, session_id=LEAD, conversation_id=LEAD_CONV), label
                )
                self.assert_structured_failure(self.child(tool, args), label)

    def test_spoofed_identity_keys_are_rejected_on_every_tool(self) -> None:
        for tool, base in (
            ("swarm_admin", {"action": "status"}),
            ("swarm_post", {"text": "x"}),
            ("swarm_read", {}),
        ):
            for key in ("author", "as"):
                result = self.ctx.call_as_lead(
                    tool, {**base, key: "coordinator"}, session_id=LEAD, conversation_id=LEAD_CONV
                )
                self.assertEqual(result["error"], "validation_error", (tool, key))

    def test_malformed_runtime_kwargs_never_raise(self) -> None:
        for runtime in (
            {},
            {"session_id": None, "task_id": None, "conversation_id": None},
            {"session_id": 1, "task_id": 2, "conversation_id": 3, "user_task": object()},
        ):
            for tool in ("swarm_admin", "swarm_post", "swarm_read"):
                result = self.ctx.invoke(tool, {"action": "status", "text": "x"}, **runtime)
                self.assert_structured_failure(result, f"{tool} {runtime}")

    def test_storage_failure_becomes_internal_error_json(self) -> None:
        broken = FakePluginContext(db_path=self.root)  # a directory, not a database file
        register(broken)
        result = broken.call_as_lead("swarm_admin", {"action": "status"}, session_id=LEAD)
        self.assertIs(result["ok"], False)
        self.assertIn(result["error"], {"internal_error", "board_error"})


class TestConfigFailOpen(PluginTestCase):
    def test_unreadable_child_context_fails_closed_for_admin(self) -> None:
        ctx = _RaisingChildHelperCtx(db_path=self.ctx.db_path)
        register(ctx)
        result = ctx.invoke("swarm_admin", {"action": "status"}, session_id=LEAD, task_id="uuid-like")
        self.assertEqual(result["error"], "forbidden")

    def test_unreadable_or_mistyped_config_falls_back_to_defaults(self) -> None:
        ctx = FakePluginContext(db_path=self.ctx.db_path)
        ctx.set_setting("language", "fr")
        ctx.set_setting("stall_minutes", True)
        ctx.set_setting("retention_days", "30")
        ctx.set_setting("max_live_members", -1)
        ctx.config["delegation"] = {"independent_completions": "yes", "worktree_isolation": 1}
        register(ctx)
        ctx.call_as_lead("swarm_admin", {"action": "start", "title": "t"}, session_id=LEAD)
        config = ctx.call_as_lead("swarm_admin", {"action": "status", "detail": "full"}, session_id=LEAD)[
            "config"
        ]
        self.assertEqual(
            config,
            {
                "language": "auto",
                "stall_minutes": 10,
                "retention_days": 30,
                "max_live_members": 20,
                "independent_completions": False,
                "worktree_isolation": False,
                "allow_gateway_injection": False,
                "member_models": "auto",
            },
        )

    def test_raising_config_reader_and_get_config_are_fail_open(self) -> None:
        ctx = _RaisingConfigCtx(db_path=self.ctx.db_path)
        register(ctx)
        started = ctx.call_as_lead("swarm_admin", {"action": "start", "title": "t"}, session_id=LEAD)
        self.assertTrue(started["ok"], started)

    def test_allow_gateway_injection_is_read_from_the_plugin_entry(self) -> None:
        ctx = FakePluginContext(db_path=self.ctx.db_path)
        ctx.config = {"plugins": {"entries": {"swarm-board": {"allow_gateway_injection": True}}}}
        register(ctx)
        ctx.call_as_lead("swarm_admin", {"action": "start", "title": "t"}, session_id=LEAD)
        status = ctx.call_as_lead("swarm_admin", {"action": "status", "detail": "full"}, session_id=LEAD)
        self.assertIs(status["config"]["allow_gateway_injection"], True)


def _journal_mode(path: Path) -> str:
    conn = sqlite3.connect(str(path))
    try:
        return str(conn.execute("PRAGMA journal_mode").fetchone()[0]).lower()
    finally:
        conn.close()


class TestJournalPolicyThroughThePlugin(PluginTestCase):
    """Inside Hermes the journal mode is plugin_db's choice; the tools work in whatever it left."""

    def run_flow(self, ctx: FakePluginContext) -> None:
        register(ctx)
        ctx.set_delegation(independent_completions=True)

        def lead(tool: str, args: Any) -> dict[str, Any]:
            return ctx.call_as_lead(tool, args, session_id=LEAD, conversation_id=LEAD_CONV)

        def child(tool: str, args: Any) -> dict[str, Any]:
            return ctx.call_as_child(
                tool, args, session_id="child-impl", conversation_id=LEAD_CONV, task_id="sa-0-impl"
            )

        started = lead("swarm_admin", {"action": "start", "title": "Journal", "members": WAVE_MIXED})
        self.assertTrue(started["ok"], started)
        sid = started["swarm_id"]
        # Check-in admits only a direct child that subagent_start recorded.
        ctx.fire(
            "subagent_start",
            **subagent_start_payload(
                parent_session_id=LEAD,
                child_subagent_id="sa-0-impl",
                child_session_id="",
                child_goal=f"[swarm:{sid} member:impl-1] Work.",
            ),
        )
        checkin = child("swarm_read", {"action": "checkin", "swarm_id": sid, "member": "impl-1"})
        self.assertTrue(checkin["ok"], checkin)
        self.assertTrue(lead("swarm_post", {"text": "go @impl-1"})["ok"])
        self.assertTrue(child("swarm_post", {"text": "on it"})["ok"])
        first = child("swarm_read", {"limit": 1})
        self.assertEqual(([m["seq"] for m in first["messages"]], first["cursor_after"]), ([1], 1))
        second = child("swarm_read", {})
        self.assertEqual(([m["seq"] for m in second["messages"]], second["cursor_after"]), ([2], 2))
        self.assertEqual(child("swarm_read", {})["messages"], [])
        self.assertTrue(lead("swarm_admin", {"action": "status"})["ok"])
        closed = lead("swarm_admin", {"action": "close", "summary": "done"})
        self.assertEqual((closed["ok"], closed["state"]), (True, "closed"), closed)

    def test_start_post_read_checkin_and_close_work_in_delete_mode(self) -> None:
        seen: list[Path] = []
        self.ctx.journal_policy = seen.append  # leaves the new file in SQLite's DELETE default
        self.run_flow(self.ctx)

        self.assertEqual(_journal_mode(self.ctx.db_path), "delete")
        self.assertTrue(seen)
        self.assertEqual(set(seen), {self.ctx.db_path})

    def test_inside_hermes_plugin_db_sets_the_mode_of_the_same_existing_0600_file(self) -> None:
        home = self.root / "hermes-home"
        opened: list[tuple[str, str, bool, int, str]] = []

        def plugin_data_dir(name: str) -> Path:
            path = home / "plugin-data" / name
            path.mkdir(parents=True, exist_ok=True)
            return path

        def plugin_db(name: str, filename: str = "data.db") -> sqlite3.Connection:
            path = plugin_data_dir(name) / filename
            existed = path.exists()
            mode = stat.S_IMODE(path.stat().st_mode) if existed else -1
            conn = sqlite3.connect(str(path))  # like Hermes refusing WAL: no pragma, mode stays
            opened.append(
                (name, filename, existed, mode, str(conn.execute("PRAGMA database_list").fetchone()[2]))
            )
            return conn

        storage = ModuleType("plugins.plugin_storage")
        plugins = ModuleType("plugins")
        for module, attrs in (
            (storage, {"plugin_data_dir": plugin_data_dir, "plugin_db": plugin_db}),
            (plugins, {"__path__": [], "plugin_storage": storage}),
        ):
            for key, value in attrs.items():
                setattr(module, key, value)
        ctx = FakePluginContext(db_path=self.ctx.db_path, hermes_storage=True)

        with mock.patch.dict(sys.modules, {"plugins": plugins, "plugins.plugin_storage": storage}):
            self.run_flow(ctx)

        db_file = home / "plugin-data" / "swarm-board" / "swarm.db"
        self.assertTrue(opened, "plugin_db never ran")
        self.assertEqual(
            {(n, f, ex, m, str(Path(p).resolve())) for n, f, ex, m, p in opened},
            {("swarm-board", "swarm.db", True, 0o600, str(db_file.resolve()))},
        )
        self.assertEqual(_journal_mode(db_file), "delete")
        self.assertEqual(stat.S_IMODE(db_file.stat().st_mode), 0o600)
        self.assertFalse(self.ctx.db_path.exists())

    def test_without_hard_links_start_is_a_board_error_and_creates_no_database(self) -> None:
        register(self.ctx)
        no_links = OSError(errno.EOPNOTSUPP, "Operation not supported")
        with mock.patch.object(os, "link", side_effect=no_links):
            started = self.ctx.call_as_lead("swarm_admin", {"action": "start", "title": "t"}, session_id=LEAD)
        self.assertFalse(started["ok"], started)
        self.assertNotEqual(started["error"], "internal_error", started)
        self.assertFalse(self.ctx.db_path.exists())


if __name__ == "__main__":
    unittest.main()
