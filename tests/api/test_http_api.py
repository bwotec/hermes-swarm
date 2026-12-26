"""Contract tests for the HTTP API handlers against real SQLite files under /var/tmp."""

from __future__ import annotations

import ast
import copy
import importlib.util
import inspect
import json
import os
import re
import shutil
import sqlite3
import stat
import sys
import tempfile
import unittest
from collections.abc import Callable, Mapping
from pathlib import Path
from types import ModuleType
from typing import Any
from unittest import mock

from swarm_board.api.handlers import ApiContext, ApiResponse, dispatch
from swarm_board.core.board import SwarmBoard
from swarm_board.core.db import _SCHEMA_V1_STATEMENTS, SwarmDB
from swarm_board.core.models import (
    COORDINATOR_NAME,
    MemberSpec,
    MessageDraft,
    RunBinding,
    SwarmSpec,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
T0 = 1_700_000_000


class _FakeClock:
    def __init__(self, start: float = float(T0)) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


class _ApiCase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-api-", dir="/var/tmp")
        self.db_path = Path(self._tmpdir.name) / "plugin-data" / "swarm-board" / "swarm.db"
        self.clock = _FakeClock()
        self.config: Mapping[str, Any] | None = None

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def board(self) -> SwarmBoard:
        if getattr(self, "_board", None) is None:
            self._board = SwarmBoard(self.db_path, clock=self.clock)
        return self._board

    def ctx(self) -> ApiContext:
        return ApiContext(db_path=self.db_path, config_reader=lambda: self.config, clock=self.clock)

    def get(self, path: str, **query: str) -> ApiResponse:
        return dispatch(self.ctx(), "GET", path, query)

    def get_ok(self, path: str, **query: str) -> dict[str, Any]:
        resp = self.get(path, **query)
        self.assertEqual(resp.status, 200, resp.body)
        return resp.body

    def seed_swarm(self, lead: str = "lead-1", members: tuple[str, ...] = ("impl-1", "impl-2")) -> str:
        swarm = self.board().create_swarm(
            SwarmSpec(
                title=f"Swarm of {lead}",
                lead_session_id=lead,
                lead_conversation_id=f"conv-{lead}",
                goal="Ship the API",
                plan={"tasks": {"impl-1": "routes"}, "threads": ["api"]},
                members=tuple(MemberSpec(name=n) for n in members),
            )
        )
        return swarm.id

    def start(self, swarm_id: str, name: str) -> None:
        self.board().bind_member_run(
            swarm_id, name, RunBinding(subagent_id=f"sa-{swarm_id}-{name}", child_session_id=f"cs-{name}")
        )

    def post(self, swarm_id: str, author: str, text: str) -> None:
        self.board().post_message(swarm_id, MessageDraft(author=author, text=text))


class TestHealthRoute(_ApiCase):
    def test_health_on_missing_database_does_not_create_it(self) -> None:
        body = self.get_ok("/health")
        self.assertEqual((body["ok"], body["plugin"]), (True, "swarm-board"))
        self.assertEqual(
            body["db"],
            {
                "exists": False,
                "journal_mode": None,
                "foreign_keys": None,
                "user_version": None,
                "active_swarms": 0,
                "total_swarms": 0,
            },
        )
        self.assertFalse(self.db_path.exists())
        self.assertFalse(self.db_path.parent.exists())

    def test_health_reports_wal_schema_and_swarm_counts(self) -> None:
        self.seed_swarm("lead-1")
        closed = self.seed_swarm("lead-2")
        self.board().close_swarm(closed)
        db = self.get_ok("/health")["db"]
        self.assertEqual(
            db,
            {
                "exists": True,
                "journal_mode": "wal",
                "foreign_keys": True,
                "user_version": 10,
                "active_swarms": 1,
                "total_swarms": 2,
            },
        )

    def test_health_version_matches_plugin_manifest(self) -> None:
        manifest = (REPO_ROOT / "plugin.yaml").read_text(encoding="utf-8")
        match = re.search(r'^version:\s*"([^"]+)"', manifest, re.MULTILINE)
        assert match is not None
        self.assertEqual(self.get_ok("/health")["version"], match.group(1))

    def test_health_reports_config_flags_read_only(self) -> None:
        self.config = {
            "delegation": {"independent_completions": True, "worktree_isolation": "false"},
            "plugins": {
                "entries": {
                    "swarm-board": {
                        "allow_gateway_injection": "yes",
                        "settings": {"stall_minutes": 3, "language": "pt-BR"},
                    }
                }
            },
        }
        self.assertEqual(
            self.get_ok("/health")["config"],
            {
                "independent_completions": True,
                "worktree_isolation": False,
                "allow_gateway_injection": True,
                "stall_minutes": 3,
                "language": "pt-BR",
                "hermes_language": None,
                "member_models": "auto",
            },
        )

    def test_absent_config_keys_report_hermes_defaults(self) -> None:
        self.config = {"delegation": {}}
        self.assertEqual(
            self.get_ok("/health")["config"],
            {
                "independent_completions": False,
                "worktree_isolation": False,
                "allow_gateway_injection": False,
                "stall_minutes": 10,
                "language": "auto",
                "hermes_language": None,
                "member_models": "auto",
            },
        )

    def test_unreadable_config_fails_open_to_unknown(self) -> None:
        def broken_reader() -> Mapping[str, Any] | None:
            raise OSError("config.yaml unreadable")

        ctx = ApiContext(db_path=self.db_path, config_reader=broken_reader, clock=self.clock)
        resp = dispatch(ctx, "GET", "/health", {})
        self.assertEqual(resp.status, 200)
        self.assertEqual(
            resp.body["config"],
            {
                "independent_completions": None,
                "worktree_isolation": None,
                "allow_gateway_injection": None,
                "stall_minutes": 10,
                "language": "auto",
                "hermes_language": None,
                "member_models": "auto",
            },
        )
        self.assertIsNone(resp.body["member_models_effective"])

    def test_invalid_plugin_settings_fall_back_to_defaults(self) -> None:
        self.config = {
            "plugins": {"entries": {"swarm-board": {"settings": {"stall_minutes": 0, "language": "xx"}}}}
        }
        config = self.get_ok("/health")["config"]
        self.assertEqual((config["stall_minutes"], config["language"]), (10, "auto"))

    def test_health_reports_hermes_display_language_stripped(self) -> None:
        for raw, expected in (("pt", "pt"), ("pt-BR", "pt-BR"), (" Portuguese ", "Portuguese")):
            with self.subTest(raw=raw):
                self.config = {"display": {"language": raw}}
                config = self.get_ok("/health")["config"]
                self.assertIn("hermes_language", config)
                self.assertEqual(config["hermes_language"], expected)

    def test_health_reports_none_for_missing_invalid_or_unreadable_display_language(self) -> None:
        cases: tuple[tuple[str, dict[str, Any]], ...] = (
            ("missing_display", {}),
            ("missing_language", {"display": {}}),
            ("non_mapping_display", {"display": "pt"}),
            ("bool_false", {"display": {"language": False}}),
            ("int_7", {"display": {"language": 7}}),
            ("empty_string", {"display": {"language": ""}}),
            ("whitespace_only", {"display": {"language": "   \t\n  "}}),
        )
        for label, cfg in cases:
            with self.subTest(case=label):
                self.config = cfg
                config = self.get_ok("/health")["config"]
                self.assertIn("hermes_language", config)
                self.assertIsNone(config["hermes_language"])

        def broken_reader() -> Mapping[str, Any] | None:
            raise OSError("config.yaml unreadable")

        with self.subTest(case="broken_reader"):
            ctx = ApiContext(db_path=self.db_path, config_reader=broken_reader, clock=self.clock)
            resp = dispatch(ctx, "GET", "/health", {})
            self.assertEqual(resp.status, 200)
            self.assertIn("hermes_language", resp.body["config"])
            self.assertIsNone(resp.body["config"]["hermes_language"])

    def test_health_member_models_diagnostics_matrix(self) -> None:
        d0: dict[str, Any] = {}
        d1: dict[str, Any] = {"model": "sub-m"}
        m1: dict[str, Any] = {
            "backend": "model_map",
            "backends": {
                "model_map": {
                    "default": "general",
                    "options": [
                        {
                            "name": "general",
                            "model": "lead-m",
                            "description": "General",
                            "provider": "openrouter",
                            "reasoning_effort": "high",
                        },
                        {
                            "name": "fast",
                            "model": "cheap-m",
                            "description": "Fast",
                            "provider": "openrouter",
                        },
                    ],
                }
            },
        }
        m5: dict[str, Any] = {
            "backend": "model_map",
            "backends": {
                "model_map": {
                    "options": [
                        {
                            "name": "fast",
                            "model": "cheap-m",
                            "description": "Fast",
                            "provider": "openrouter",
                        }
                    ]
                }
            },
        }
        p_cfg: dict[str, Any] = {"backend": "profile_routes"}

        pinned_msg = (
            "Member models is 'main', but delegation.model pins every subagent to sub-m. "
            "Members run on the subagent model. Clear delegation.model and delegation.provider "
            "(Settings \u25b8 Model \u25b8 Subagents) to follow the main model."
        )
        m1_info = (
            "Members run on route 'general' (lead-m, effort high); "
            "the effort comes from the route, not the main model."
        )
        m5_warn = (
            "Member models is 'main', but no model route runs the main model (lead-m). "
            "Members run on the Lead's model. Add a route with the main model or pick another setting."
        )
        routes_d_warn = (
            "Member models is 'routes', but delegation.backend is 'default'. "
            "Members run on the subagent model. Turn on model routes "
            "(hermes delegation config) and start a new session."
        )
        routes_p_warn = (
            "Member models is 'routes', but delegation.backend is 'profile_routes'. "
            "Members run on the subagent model. Turn on model routes "
            "(hermes delegation config) and start a new session."
        )

        cases: tuple[tuple[str, str, dict[str, Any], bool, str, str | None, str | None, bool], ...] = (
            ("subagents/D0", "subagents", d0, True, "subagents", None, None, False),
            ("subagents/D1", "subagents", d1, True, "subagents", None, None, False),
            ("subagents/M1", "subagents", m1, True, "subagents", None, "general", True),
            ("subagents/M5", "subagents", m5, True, "subagents", None, None, True),
            ("subagents/P", "subagents", p_cfg, True, "subagents", None, None, False),
            ("main/D0", "main", d0, True, "main_inherit", None, None, False),
            ("main/D1", "main", d1, False, "main_pinned", pinned_msg, None, False),
            ("main/M1", "main", m1, True, "main_route", m1_info, "general", True),
            ("main/M5", "main", m5, False, "main_no_route", m5_warn, None, True),
            ("routes/D0", "routes", d0, False, "routes_backend", routes_d_warn, None, False),
            ("routes/D1", "routes", d1, False, "routes_backend", routes_d_warn, None, False),
            ("routes/M1", "routes", m1, True, "routes", None, "general", True),
            ("routes/M5", "routes", m5, True, "routes", None, None, True),
            ("routes/P", "routes", p_cfg, False, "routes_backend", routes_p_warn, None, False),
        )
        expected_config_keys = {
            "independent_completions",
            "worktree_isolation",
            "allow_gateway_injection",
            "stall_minutes",
            "language",
            "hermes_language",
            "member_models",
        }
        for label, mode, delegation, avail, reason, message, default_route, model_routes in cases:
            with self.subTest(case=label):
                self.config = {
                    "model": {"default": "lead-m"},
                    "delegation": delegation,
                    "plugins": {"entries": {"swarm-board": {"settings": {"member_models": mode}}}},
                }
                body = self.get_ok("/health")
                self.assertNotIn("backend", body)
                self.assertEqual(set(body["config"]), expected_config_keys)
                self.assertEqual(body["config"]["member_models"], mode)
                self.assertEqual(body["member_models_effective"], mode)
                self.assertEqual(
                    (
                        body["member_models_available"],
                        body["member_models_reason"],
                        body["member_models_message"],
                        body["default_route"],
                    ),
                    (avail, reason, message, default_route),
                )
                self.assertIs(body["model_routes"], model_routes)

        # Stop-and-report rule for main on P: check 200, model_routes, and no message text only.
        with self.subTest(case="main/P"):
            self.config = {
                "model": {"default": "lead-m"},
                "delegation": p_cfg,
                "plugins": {"entries": {"swarm-board": {"settings": {"member_models": "main"}}}},
            }
            resp = self.get("/health")
            self.assertEqual(resp.status, 200)
            self.assertNotIn("backend", resp.body)
            self.assertEqual(resp.body["config"]["member_models"], "main")
            self.assertEqual(resp.body["member_models_effective"], "main")
            self.assertIsNone(resp.body["member_models_message"])
            self.assertIs(resp.body["model_routes"], False)

        for unreadable_label, reader in (
            ("unreadable-raises", lambda: (_ for _ in ()).throw(OSError("config.yaml unreadable"))),
            ("unreadable-none", lambda: None),
        ):
            with self.subTest(case=unreadable_label):
                ctx = ApiContext(db_path=self.db_path, config_reader=reader, clock=self.clock)
                resp = dispatch(ctx, "GET", "/health", {})
                self.assertEqual(resp.status, 200)
                self.assertNotIn("backend", resp.body)
                self.assertEqual(set(resp.body["config"]), expected_config_keys)
                self.assertEqual(resp.body["config"]["member_models"], "auto")
                self.assertEqual(
                    (
                        resp.body["member_models_effective"],
                        resp.body["member_models_available"],
                        resp.body["member_models_reason"],
                        resp.body["member_models_message"],
                        resp.body["default_route"],
                        resp.body["member_models_values"],
                    ),
                    (None, None, None, None, None, None),
                )
                self.assertIsNone(resp.body["model_routes"])

    def test_health_member_models_auto_effective_matrix(self) -> None:
        m1: dict[str, Any] = {
            "backend": "model_map",
            "backends": {
                "model_map": {
                    "default": "general",
                    "options": [
                        {
                            "name": "general",
                            "model": "lead-m",
                            "description": "General",
                            "provider": "openrouter",
                            "reasoning_effort": "high",
                        },
                        {
                            "name": "fast",
                            "model": "cheap-m",
                            "description": "Fast",
                            "provider": "openrouter",
                        },
                    ],
                }
            },
        }
        m5: dict[str, Any] = {
            "backend": "model_map",
            "backends": {
                "model_map": {
                    "options": [
                        {
                            "name": "fast",
                            "model": "cheap-m",
                            "description": "Fast",
                            "provider": "openrouter",
                        }
                    ]
                }
            },
        }
        expected_config_keys = {
            "independent_completions",
            "worktree_isolation",
            "allow_gateway_injection",
            "stall_minutes",
            "language",
            "hermes_language",
            "member_models",
        }
        auto_cases: tuple[tuple[str, Any, dict[str, Any] | None, str, str, str | None, bool], ...] = (
            ("auto/M1", "auto", m1, "routes", "routes", "general", True),
            ("auto/M5", "auto", m5, "routes", "routes", None, True),
            ("auto/M1-upper", "auto", {**m1, "backend": " Model_Map "}, "routes", "routes", "general", True),
            ("auto/D0-absent", "auto", {}, "subagents", "subagents", None, False),
            ("auto/D-default", "auto", {"backend": "default"}, "subagents", "subagents", None, False),
            ("auto/D-missing-section", "auto", None, "subagents", "subagents", None, False),
            ("auto/P", "auto", {"backend": "profile_routes"}, "subagents", "subagents", None, False),
            ("unset/M1", None, m1, "routes", "routes", "general", True),
            ("unset/M5", None, m5, "routes", "routes", None, True),
            ("unset/D0", None, {}, "subagents", "subagents", None, False),
            ("unset/P", None, {"backend": "profile_routes"}, "subagents", "subagents", None, False),
            ("invalid/M1", "bogus", m1, "routes", "routes", "general", True),
            ("invalid-int/D0", 123, {}, "subagents", "subagents", None, False),
        )
        for label, raw_mode, delegation_opt, eff, reason, default_route, model_routes in auto_cases:
            with self.subTest(case=label):
                cfg: dict[str, Any] = {"model": {"default": "lead-m"}}
                if delegation_opt is not None:
                    cfg["delegation"] = delegation_opt
                if raw_mode is not None:
                    cfg["plugins"] = {"entries": {"swarm-board": {"settings": {"member_models": raw_mode}}}}
                self.config = cfg
                body = self.get_ok("/health")
                self.assertNotIn("backend", body)
                self.assertEqual(set(body["config"]), expected_config_keys)
                self.assertNotIn("member_models_effective", body["config"])
                self.assertEqual(body["config"]["member_models"], "auto")
                self.assertEqual(
                    (
                        body["member_models_effective"],
                        body["member_models_available"],
                        body["member_models_reason"],
                        body["member_models_message"],
                        body["default_route"],
                        body["member_models_values"],
                    ),
                    (eff, True, reason, None, default_route, None),
                )
                self.assertIs(body["model_routes"], model_routes)

    def test_health_reports_migrated_user_version_on_first_call(self) -> None:
        def seed_v1(path: Path, *, state: str) -> None:
            path.parent.mkdir(parents=True, exist_ok=True)
            conn = sqlite3.connect(str(path), isolation_level=None)
            try:
                conn.execute("PRAGMA foreign_keys = ON")
                for stmt in _SCHEMA_V1_STATEMENTS:
                    conn.execute(stmt)
                conn.execute(
                    "INSERT INTO swarms (id, title, goal, plan_json, state, lead_session_id, "
                    "lead_conversation_id, surface, profile, head_seq, rev, created_at, updated_at, "
                    "closed_at) VALUES ('sw_v1', 'V1 Swarm', 'goal', '{}', ?, 'lead-1', 'conv-1', "
                    "'cli', 'default', 0, 1, 100, 101, ?)",
                    (state, 101 if state == "closed" else None),
                )
                conn.execute(
                    "INSERT INTO members (swarm_id, name, role, option_hint, workspace_policy, "
                    "owned_paths_json, brief_seq, run_state, subagent_id, child_session_id, "
                    "killed_at, created_at, updated_at) VALUES "
                    "('sw_v1', 'coordinator', 'coordinator', NULL, 'inherit', '[]', NULL, 'running', "
                    "NULL, NULL, NULL, 100, 100), "
                    "('sw_v1', 'impl-1', 'worker', 'fast', 'inherit', '[]', NULL, 'stopped', "
                    "'sa-1', 'cs-1', NULL, 100, 101)"
                )
                conn.execute(
                    "INSERT INTO member_runs (swarm_id, member, subagent_id, child_session_id, "
                    "delegation_id, started_at, ended_at, end_status, ended_with_unread, "
                    "summary_redacted) VALUES ('sw_v1', 'impl-1', 'sa-1', 'cs-1', 'del-1', 100, 101, "
                    "'completed', 0, NULL)"
                )
                conn.execute("PRAGMA user_version = 1")
            finally:
                conn.close()

        seed_v1(self.db_path, state="active")
        self.assertEqual(SwarmDB(self.db_path).inspect_health().user_version, 1)

        body = self.get_ok("/health")
        self.assertEqual(body["db"]["user_version"], 10)
        self.assertEqual(_on_disk(self.db_path)[0], 10)

        closed_path = Path(self._tmpdir.name) / "plugin-data" / "swarm-board" / "closed-v1.db"
        seed_v1(closed_path, state="closed")
        closed_ctx = ApiContext(db_path=closed_path, config_reader=lambda: self.config, clock=self.clock)
        closed_resp = dispatch(closed_ctx, "GET", "/health", {})
        self.assertEqual(closed_resp.status, 200, closed_resp.body)
        self.assertEqual(closed_resp.body["db"]["user_version"], 1)
        self.assertEqual(_on_disk(closed_path)[0], 1)


def _on_disk(path: Path) -> tuple[int, str, int]:
    """(user_version, journal_mode, permission bits) of a database file, read without changing it."""
    conn = sqlite3.connect(str(path))
    try:
        version = int(conn.execute("PRAGMA user_version").fetchone()[0])
        mode = str(conn.execute("PRAGMA journal_mode").fetchone()[0]).lower()
    finally:
        conn.close()
    return version, mode, stat.S_IMODE(path.stat().st_mode)


def _keep_journal_mode(path: Path) -> None:
    """A policy that leaves the file in its current mode, as Hermes does when it refuses WAL."""
    _ = path


class TestRoutesInDeleteMode(_ApiCase):
    """The API works on a database Hermes' policy left in DELETE mode, and never converts it."""

    def board(self) -> SwarmBoard:
        if getattr(self, "_board", None) is None:
            db = SwarmDB(self.db_path, journal_policy=_keep_journal_mode)
            self._board = SwarmBoard(db, clock=self.clock)
        return self._board

    def test_every_get_route_leaves_a_schema_current_delete_database_unchanged(self) -> None:
        swarm_id = self.seed_swarm()
        self.start(swarm_id, "impl-1")
        self.post(swarm_id, "impl-1", "hello @coordinator")
        self.db_path.chmod(0o644)
        self.assertEqual(_on_disk(self.db_path), (10, "delete", 0o644))

        for path in (
            "/health",
            "/swarms",
            f"/swarms/{swarm_id}",
            f"/swarms/{swarm_id}/messages",
            f"/swarms/{swarm_id}/raw",
            "/activity",
        ):
            self.get_ok(path)
            self.assertEqual(_on_disk(self.db_path), (10, "delete", 0o644), path)

    def test_health_reports_the_delete_mode_on_disk_as_a_value(self) -> None:
        self.seed_swarm()
        self.assertEqual(
            self.get_ok("/health")["db"],
            {
                "exists": True,
                "journal_mode": "delete",
                "foreign_keys": True,
                "user_version": 10,
                "active_swarms": 1,
                "total_swarms": 1,
            },
        )

    def test_the_context_policy_runs_only_when_a_read_initialises_the_database(self) -> None:
        seen: list[Path] = []
        ctx = ApiContext(db_path=self.db_path, clock=self.clock, journal_policy=seen.append)
        self.assertEqual(dispatch(ctx, "GET", "/health", {}).body["db"]["exists"], False)
        self.assertFalse(self.db_path.exists())

        self.db_path.parent.mkdir(parents=True)
        self.db_path.touch(mode=0o600)  # exists but was never initialised
        self.assertEqual(dispatch(ctx, "GET", "/health", {}).status, 200)
        self.assertEqual(seen, [])

        self.assertEqual(dispatch(ctx, "GET", "/swarms", {}).body["swarms"], [])
        self.assertEqual(seen, [self.db_path])
        self.assertEqual(_on_disk(self.db_path), (10, "delete", 0o600))


class TestRouting(_ApiCase):
    def test_write_methods_are_not_allowed_anywhere(self) -> None:
        self.seed_swarm()
        for method in ("POST", "PUT", "PATCH", "DELETE"):
            for path in ("/health", "/swarms", "/activity"):
                resp = dispatch(self.ctx(), method, path, {})
                self.assertEqual(resp.status, 405, (method, path))
                self.assertEqual(resp.body["error"]["code"], "method_not_allowed")

    def test_unknown_path_is_404(self) -> None:
        resp = self.get("/nope")
        self.assertEqual((resp.status, resp.body["error"]["code"]), (404, "not_found"))

    def test_profile_query_parameter_is_tolerated(self) -> None:
        self.seed_swarm()
        self.assertEqual(self.get_ok("/health", profile="work")["ok"], True)
        self.assertEqual(len(self.get_ok("/swarms", profile="work")["swarms"]), 1)


class TestSwarmListRoute(_ApiCase):
    def test_missing_database_lists_nothing_without_creating_it(self) -> None:
        body = self.get_ok("/swarms")
        self.assertEqual((body["swarms"], body["unchanged"]), ([], False))
        self.assertFalse(self.db_path.exists())

    def test_lists_swarm_summaries_newest_first(self) -> None:
        first = self.seed_swarm("lead-1")
        self.clock.advance(5)
        second = self.seed_swarm("lead-2", members=("solo",))
        self.clock.advance(5)
        self.start(first, "impl-1")
        body = self.get_ok("/swarms")
        self.assertEqual([s["id"] for s in body["swarms"]], [first, second])
        summary = body["swarms"][0]
        self.assertEqual(
            {k: summary[k] for k in ("title", "state", "head_seq", "running_count", "member_count")},
            {
                "title": "Swarm of lead-1",
                "state": "active",
                "head_seq": 0,
                "running_count": 1,
                "member_count": 2,
            },
        )
        self.assertEqual((summary["stalled"], summary["needs_attention"]), (False, 0))
        self.assertEqual(set(summary), {
            "id", "title", "state", "lead_session_id", "head_seq", "rev", "running_count", "member_count",
            "stalled", "reason", "next_actor", "needs_you", "stall_episode", "lead_ended",
            "lead_session_title",
            "open_decisions", "needs_attention", "failed_members", "created_at", "updated_at", "closed_at",
        })  # fmt: skip

    def test_state_filter(self) -> None:
        active = self.seed_swarm("lead-1")
        closed = self.seed_swarm("lead-2")
        self.board().close_swarm(closed)
        self.assertEqual([s["id"] for s in self.get_ok("/swarms", state="active")["swarms"]], [active])
        self.assertEqual([s["id"] for s in self.get_ok("/swarms", state="closed")["swarms"]], [closed])
        self.assertEqual(len(self.get_ok("/swarms", state="all")["swarms"]), 2)
        resp = self.get("/swarms", state="paused")
        self.assertEqual((resp.status, resp.body["error"]["code"]), (400, "bad_request"))

    def test_rev_token_round_trips_to_unchanged(self) -> None:
        swarm_id = self.seed_swarm()
        token = self.get_ok("/swarms")["rev"]
        self.assertEqual(self.get_ok("/swarms", rev=token), {"rev": token, "unchanged": True})
        self.post(swarm_id, COORDINATOR_NAME, "kickoff")
        changed = self.get_ok("/swarms", rev=token)
        self.assertEqual(changed["unchanged"], False)
        self.assertNotEqual(changed["rev"], token)

    def test_rev_token_changes_when_a_swarm_becomes_stalled(self) -> None:
        self.seed_swarm()
        token = self.get_ok("/swarms")["rev"]
        self.clock.advance(10 * 60)
        body = self.get_ok("/swarms", rev=token)
        self.assertEqual((body["unchanged"], body["swarms"][0]["stalled"]), (False, True))


class _SeededSwarmCase(_ApiCase):
    def setUp(self) -> None:
        super().setUp()
        self.swarm_id = self.seed_swarm()

    def post_many(self, count: int) -> None:
        for i in range(count):
            self.post(self.swarm_id, COORDINATOR_NAME, f"note {i + 1}")


class TestSwarmDetailRoute(_SeededSwarmCase):
    def test_unknown_swarm_is_404(self) -> None:
        resp = self.get("/swarms/sw_missing")
        self.assertEqual((resp.status, resp.body["error"]["code"]), (404, "not_found"))

    def test_missing_database_is_404_without_creating_it(self) -> None:
        self.db_path = Path(self._tmpdir.name) / "other" / "swarm.db"
        self.assertEqual(self.get(f"/swarms/{self.swarm_id}").status, 404)
        self.assertFalse(self.db_path.parent.exists())

    def test_full_snapshot(self) -> None:
        self.start(self.swarm_id, "impl-1")
        self.post(self.swarm_id, "impl-1", "[done] routes shipped")
        body = self.get_ok(f"/swarms/{self.swarm_id}")
        self.assertEqual(
            {k: body[k] for k in ("id", "unchanged", "mode", "head_seq", "has_more")},
            {"id": self.swarm_id, "unchanged": False, "mode": "full", "head_seq": 1, "has_more": False},
        )
        self.assertEqual(body["rev"], body["swarm"]["rev"])
        self.assertEqual(body["plan"], {"tasks": {"impl-1": "routes"}, "threads": ["api"]})
        self.assertNotIn("plan", body["swarm"])
        self.assertEqual((body["swarm"]["goal"], body["swarm"]["state"]), ("Ship the API", "active"))
        statuses = {m["name"]: (m["status"], m["rule"]) for m in body["overview"]["members"]}
        self.assertEqual(
            statuses,
            {
                COORDINATOR_NAME: ("working", "run_active"),
                "impl-1": ("done", "latest_post_done"),
                "impl-2": ("queued", "awaiting_start"),
            },
        )
        self.assertEqual(
            body["overview"]["counts"],
            {"done": 1, "review": 0, "working": 0, "needs_attention": 0, "idle": 0, "queued": 1},
        )
        self.assertEqual(body["stall"]["stalled"], False)
        self.assertEqual([m["name"] for m in body["members"]], [COORDINATOR_NAME, "impl-1", "impl-2"])
        self.assertEqual([(r["member"], r["ended_at"]) for r in body["runs"]], [("impl-1", None)])
        self.assertEqual([(m["seq"], m["author"]) for m in body["messages"]], [(1, "impl-1")])

    def test_counts_have_an_idle_key_and_leave_the_lead_out(self) -> None:
        self.start(self.swarm_id, "impl-1")
        self.board().finish_member_run("cs-impl-1")
        body = self.get_ok(f"/swarms/{self.swarm_id}")
        impl = next(m for m in body["overview"]["members"] if m["name"] == "impl-1")
        self.assertEqual((impl["status"], impl["rule"]), ("idle", "run_ended"))
        # The Lead's coordinator Member is running, yet `working` stays 0.
        self.assertEqual(
            body["overview"]["counts"],
            {"done": 0, "review": 0, "working": 0, "needs_attention": 0, "idle": 1, "queued": 1},
        )

    def test_closed_swarm_reads_the_lead_idle_and_counts_both_members_done(self) -> None:
        swarm = self.board().create_swarm(
            SwarmSpec(
                title="Closed",
                lead_session_id="lead-2",
                lead_conversation_id="conv-lead-2",
                members=(
                    MemberSpec(name="coll-1", brief="Collect the logs."),
                    MemberSpec(name="rev-1", role="verifier", brief="Verify the logs."),
                ),
            )
        )
        swarm_id = swarm.id
        for name in ("coll-1", "rev-1"):
            self.start(swarm_id, name)
            self.post(swarm_id, name, f"[done] {name} finished")
            self.board().finish_member_run(f"cs-{name}")
        self.board().close_swarm(swarm_id)
        body = self.get_ok(f"/swarms/{swarm_id}")
        self.assertEqual(body["swarm"]["state"], "closed")
        self.assertEqual(
            {m["name"]: (m["run_state"], m["status"], m["rule"]) for m in body["overview"]["members"]},
            {
                COORDINATOR_NAME: ("running", "idle", "swarm_closed"),
                "coll-1": ("stopped", "done", "latest_post_done"),
                "rev-1": ("stopped", "done", "latest_post_done"),
            },
        )
        self.assertEqual(
            body["overview"]["counts"],
            {"done": 2, "review": 0, "working": 0, "needs_attention": 0, "idle": 0, "queued": 0},
        )

    def test_full_delta_and_unchanged_answers_carry_the_overview_facts(self) -> None:
        self.start(self.swarm_id, "impl-1")
        self.post(self.swarm_id, "impl-1", "Should the routes return 404 or 410?")
        self.board().finish_member_run("cs-impl-1")
        self.clock.advance(10 * 60)

        def facts(body: dict[str, Any]) -> dict[str, tuple[str, list[str], str | None]]:
            return {
                m["name"]: (m["status"], m["waiting_on"], m["last_post_preview"])
                for m in body["overview"]["members"]
                if m["name"] != COORDINATOR_NAME
            }

        expected = {
            "impl-1": ("needs_attention", [COORDINATOR_NAME], "Should the routes return 404 or 410?"),
            "impl-2": ("queued", [], None),
        }
        full = self.get_ok(f"/swarms/{self.swarm_id}")
        self.assertEqual((full["mode"], facts(full)), ("full", expected))
        unchanged = self.get_ok(f"/swarms/{self.swarm_id}", rev=str(full["rev"]), since=str(full["head_seq"]))
        self.assertEqual((unchanged["unchanged"], facts(unchanged)), (True, expected))
        self.post(self.swarm_id, "impl-2", "x" * 130)
        delta = self.get_ok(f"/swarms/{self.swarm_id}", rev=str(full["rev"]), since=str(full["head_seq"]))
        self.assertEqual(
            (delta["mode"], facts(delta)),
            ("delta", {**expected, "impl-2": ("queued", [], "x" * 120)}),
        )

    def test_tail_returns_the_newest_posts_and_caps_at_200(self) -> None:
        self.post_many(205)
        body = self.get_ok(f"/swarms/{self.swarm_id}", tail="2")
        self.assertEqual(([m["seq"] for m in body["messages"]], body["has_more"]), ([204, 205], True))
        capped = self.get_ok(f"/swarms/{self.swarm_id}", tail="1000")
        self.assertEqual(len(capped["messages"]), 200)
        self.assertEqual((capped["messages"][0]["seq"], capped["has_more"]), (6, True))
        default = self.get_ok(f"/swarms/{self.swarm_id}")
        self.assertEqual(len(default["messages"]), 200)

    def test_matching_rev_is_a_no_op_that_keeps_time_derived_state_fresh(self) -> None:
        rev = self.get_ok(f"/swarms/{self.swarm_id}")["rev"]
        body = self.get_ok(f"/swarms/{self.swarm_id}", rev=str(rev))
        self.assertEqual(
            {k: body[k] for k in ("id", "rev", "unchanged")},
            {"id": self.swarm_id, "rev": rev, "unchanged": True},
        )
        self.assertNotIn("messages", body)
        self.assertFalse(body["stall"]["stalled"])
        self.clock.advance(10 * 60)
        later = self.get_ok(f"/swarms/{self.swarm_id}", rev=str(rev))
        self.assertEqual((later["unchanged"], later["stall"]["stalled"]), (True, True))

    def test_every_detail_answer_carries_the_time_of_the_server(self) -> None:
        """The pane reads it as ``last_activity_at + idle_seconds``, to tell a fresh post from an old one."""
        self.post_many(1)
        self.clock.advance(91)
        path = f"/swarms/{self.swarm_id}"
        full = self.get_ok(path)
        delta = self.get_ok(path, since="0")
        unchanged = self.get_ok(path, rev=str(full["rev"]), since="1")
        self.assertEqual([b.get("mode") for b in (full, delta, unchanged)], ["full", "delta", None])
        for body in (full, delta, unchanged):
            stall = body["stall"]
            self.assertEqual(stall["last_activity_at"] + stall["idle_seconds"], int(self.clock.now))

    def test_since_returns_a_delta_of_newer_posts(self) -> None:
        self.post_many(2)
        first = self.get_ok(f"/swarms/{self.swarm_id}")
        self.post_many(1)
        self.post(self.swarm_id, COORDINATOR_NAME, "@impl-1 go")
        body = self.get_ok(f"/swarms/{self.swarm_id}", rev=str(first["rev"]), since=str(first["head_seq"]))
        self.assertEqual(
            {k: body[k] for k in ("id", "unchanged", "mode", "head_seq", "has_more")},
            {"id": self.swarm_id, "unchanged": False, "mode": "delta", "head_seq": 4, "has_more": False},
        )
        self.assertGreater(body["rev"], first["rev"])
        self.assertEqual([m["seq"] for m in body["messages"]], [3, 4])
        impl = next(m for m in body["overview"]["members"] if m["name"] == "impl-1")
        self.assertEqual(impl["unread_mentions"], 1)
        self.assertIn("stall", body)
        full = self.get_ok(f"/swarms/{self.swarm_id}")
        self.assertEqual(set(body), set(full))
        self.assertEqual({k: body[k] for k in ("swarm", "plan", "members", "runs")}, {
            k: full[k] for k in ("swarm", "plan", "members", "runs")
        })  # fmt: skip

    def test_delta_pages_forward_through_a_backlog_larger_than_tail(self) -> None:
        self.post_many(250)
        first = self.get_ok(f"/swarms/{self.swarm_id}", since="0")
        self.assertEqual(
            (first["mode"], len(first["messages"]), first["messages"][-1]["seq"], first["has_more"]),
            ("delta", 200, 200, True),
        )
        rest = self.get_ok(f"/swarms/{self.swarm_id}", rev=str(first["rev"]), since="200")
        self.assertEqual(rest["unchanged"], False)
        self.assertEqual(
            ([m["seq"] for m in rest["messages"]], rest["has_more"]), (list(range(201, 251)), False)
        )

    def test_roster_change_after_the_client_rev_reaches_a_since_poll(self) -> None:
        first = self.get_ok(f"/swarms/{self.swarm_id}")
        self.board().enlist_members(self.swarm_id, (MemberSpec(name="impl-3"),))
        body = self.get_ok(f"/swarms/{self.swarm_id}", rev=str(first["rev"]), since=str(first["head_seq"]))
        self.assertEqual((body["unchanged"], body["messages"]), (False, []))
        self.assertIn("impl-3", [m["name"] for m in body.get("members", [])])
        self.assertIn("impl-3", [m["name"] for m in body["overview"]["members"]])

    def test_current_rev_and_since_at_head_is_unchanged(self) -> None:
        self.post_many(3)
        first = self.get_ok(f"/swarms/{self.swarm_id}")
        body = self.get_ok(f"/swarms/{self.swarm_id}", rev=str(first["rev"]), since=str(first["head_seq"]))
        self.assertEqual(
            {k: body[k] for k in ("id", "rev", "unchanged")},
            {"id": self.swarm_id, "rev": first["rev"], "unchanged": True},
        )
        self.assertEqual(
            set(body),
            {"id", "rev", "unchanged", "overview", "stall", "stall_episode", "lead_ended", "open_decisions"},
        )

    def test_since_beyond_head_falls_back_to_full_snapshot(self) -> None:
        self.post_many(1)
        body = self.get_ok(f"/swarms/{self.swarm_id}", since="50")
        self.assertEqual(body["mode"], "full")

    def test_invalid_query_values_are_400(self) -> None:
        for query in ({"rev": "x"}, {"since": "-1"}, {"tail": "-5"}, {"tail": "many"}):
            resp = self.get(f"/swarms/{self.swarm_id}", **query)
            self.assertEqual((resp.status, resp.body["error"]["code"]), (400, "bad_request"), query)

    def test_detail_members_planned_routes_in_auto_mode(self) -> None:
        swarm = self.board().create_swarm(
            SwarmSpec(
                title="Auto planned routes",
                lead_session_id="lead-auto",
                lead_conversation_id="conv-auto",
                members=(
                    MemberSpec(name="m-fast", option_hint="fast"),
                    MemberSpec(name="m-unknown", option_hint="nope"),
                    MemberSpec(name="m-none"),
                ),
            )
        )
        m1: dict[str, Any] = {
            "backend": "model_map",
            "backends": {
                "model_map": {
                    "default": "general",
                    "options": [
                        {
                            "name": "general",
                            "model": "lead-m",
                            "description": "General",
                            "provider": "openrouter",
                        },
                        {
                            "name": "fast",
                            "model": "cheap-m",
                            "description": "Fast",
                            "provider": "openrouter",
                        },
                    ],
                }
            },
        }
        m5: dict[str, Any] = {
            "backend": "model_map",
            "backends": {
                "model_map": {
                    "options": [
                        {
                            "name": "fast",
                            "model": "cheap-m",
                            "description": "Fast",
                            "provider": "openrouter",
                        }
                    ]
                }
            },
        }
        routed: dict[str, str | None] = {
            COORDINATOR_NAME: None,
            "m-fast": "fast",
            "m-unknown": None,
            "m-none": None,
        }
        all_none: dict[str, str | None] = {
            COORDINATOR_NAME: None,
            "m-fast": None,
            "m-unknown": None,
            "m-none": None,
        }

        cases: tuple[tuple[str, Mapping[str, Any] | None, dict[str, str | None]], ...] = (
            (
                "auto/model_map-default",
                {
                    "delegation": m1,
                    "plugins": {"entries": {"swarm-board": {"settings": {"member_models": "auto"}}}},
                },
                routed,
            ),
            ("unset/model_map-default", {"delegation": m1}, routed),
            (
                "auto/model_map-no-default",
                {
                    "delegation": m5,
                    "plugins": {"entries": {"swarm-board": {"settings": {"member_models": "auto"}}}},
                },
                routed,
            ),
            (
                "auto/default-backend",
                {
                    "delegation": {"backend": "default"},
                    "plugins": {"entries": {"swarm-board": {"settings": {"member_models": "auto"}}}},
                },
                all_none,
            ),
            ("unset/absent-backend", {"delegation": {}}, all_none),
            (
                "auto/profile_routes",
                {
                    "delegation": {"backend": "profile_routes"},
                    "plugins": {"entries": {"swarm-board": {"settings": {"member_models": "auto"}}}},
                },
                all_none,
            ),
            ("unreadable", None, all_none),
        )
        for label, cfg, expected in cases:
            with self.subTest(case=label):
                self.config = cfg
                body = self.get_ok(f"/swarms/{swarm.id}")
                self.assertEqual({m["name"]: m["option"] for m in body["members"]}, expected)


class TestMessagesRoute(_SeededSwarmCase):
    def test_backward_pagination(self) -> None:
        self.post_many(5)
        page = self.get_ok(f"/swarms/{self.swarm_id}/messages", limit="2")
        self.assertEqual(
            ([m["seq"] for m in page["messages"]], page["has_more"], page["next_before_seq"]),
            ([4, 5], True, 4),
        )
        page = self.get_ok(f"/swarms/{self.swarm_id}/messages", limit="2", before_seq="4")
        self.assertEqual(([m["seq"] for m in page["messages"]], page["next_before_seq"]), ([2, 3], 2))
        page = self.get_ok(f"/swarms/{self.swarm_id}/messages", limit="2", before_seq="2")
        self.assertEqual(
            ([m["seq"] for m in page["messages"]], page["has_more"], page["next_before_seq"]),
            ([1], False, None),
        )
        self.assertEqual((page["head_seq"], page["id"]), (5, self.swarm_id))

    def test_default_page_is_the_newest_100(self) -> None:
        self.post_many(101)
        page = self.get_ok(f"/swarms/{self.swarm_id}/messages")
        self.assertEqual(
            (len(page["messages"]), page["messages"][0]["seq"], page["has_more"]), (100, 2, True)
        )

    def test_reading_messages_never_advances_cursors(self) -> None:
        self.post(self.swarm_id, COORDINATOR_NAME, "@impl-1 ping")
        rev = self.get_ok(f"/swarms/{self.swarm_id}")["rev"]
        self.get_ok(f"/swarms/{self.swarm_id}/messages")
        self.assertEqual(self.get_ok(f"/swarms/{self.swarm_id}", rev=str(rev))["unchanged"], True)

    def test_concurrent_commit_never_splits_one_page(self) -> None:
        self.post_many(1)
        real_connect = sqlite3.connect
        pending: list[Callable[[], None]] = []

        class _CommitBeforeMessagesQuery:
            """Real connection; fires the pending write right before a `FROM messages` read."""

            _conn: sqlite3.Connection

            def __init__(self, conn: sqlite3.Connection) -> None:
                object.__setattr__(self, "_conn", conn)

            def __getattr__(self, name: str) -> Any:
                return getattr(self._conn, name)

            def __setattr__(self, name: str, value: Any) -> None:
                setattr(self._conn, name, value)

            def execute(self, sql: str, params: Any = ()) -> sqlite3.Cursor:
                if pending and "FROM messages" in sql:
                    pending.pop()()
                return self._conn.execute(sql, params)

        def connect(*args: Any, **kwargs: Any) -> Any:
            return _CommitBeforeMessagesQuery(real_connect(*args, **kwargs))

        with mock.patch.object(sqlite3, "connect", connect):
            pending.append(lambda: self.post(self.swarm_id, COORDINATOR_NAME, "landed mid-read"))
            page = self.get_ok(f"/swarms/{self.swarm_id}/messages")
        self.assertEqual(pending, [])
        self.assertEqual(page["head_seq"], 1)
        self.assertEqual([m["seq"] for m in page["messages"]], [1])
        self.assertEqual(self.get_ok(f"/swarms/{self.swarm_id}/messages")["head_seq"], 2)

    def test_bounds_and_404(self) -> None:
        for query in ({"limit": "0"}, {"limit": "101"}, {"before_seq": "0"}, {"before_seq": "x"}):
            resp = self.get(f"/swarms/{self.swarm_id}/messages", **query)
            self.assertEqual(resp.status, 400, query)
        self.assertEqual(self.get("/swarms/sw_missing/messages").status, 404)


class TestRawExportRoute(_SeededSwarmCase):
    def test_raw_export_contains_every_table_for_the_swarm(self) -> None:
        self.start(self.swarm_id, "impl-1")
        self.post_many(3)
        self.board().finish_member_run("cs-impl-1")
        body = self.get_ok(f"/swarms/{self.swarm_id}/raw")
        self.assertEqual(
            set(body),
            {"id", "exported_at", "swarm", "plan", "members", "runs", "cursors", "messages", "audit_events"},
        )
        self.assertEqual(body["exported_at"], T0)
        self.assertEqual([m["seq"] for m in body["messages"]], [1, 2, 3])
        self.assertEqual(len(body["cursors"]), 3)
        self.assertEqual(
            [e["action"] for e in body["audit_events"]], ["swarm_start", "run_start", "run_stop"]
        )
        self.assertNotIn(str(self.db_path), str(body))

    def test_unknown_swarm_is_404(self) -> None:
        self.assertEqual(self.get("/swarms/sw_missing/raw").status, 404)


class TestActivityRoute(_SeededSwarmCase):
    def test_lists_sanitized_history_newest_first(self) -> None:
        other = self.seed_swarm("lead-2")
        self.board().kill_member(self.swarm_id, "impl-2")
        body = self.get_ok("/activity")
        self.assertEqual(
            [(e["swarm_id"], e["action"]) for e in body["events"]],
            [(self.swarm_id, "kill"), (other, "swarm_start"), (self.swarm_id, "swarm_start")],
        )
        kill = body["events"][0]
        self.assertEqual(set(kill), {"id", "swarm_id", "at", "actor", "action", "detail"})
        self.assertEqual(kill["detail"], {"member": "impl-2", "previous_state": "planned"})

    def test_swarm_filter_limit_and_404(self) -> None:
        other = self.seed_swarm("lead-2")
        body = self.get_ok("/activity", swarm_id=other, limit="1")
        self.assertEqual([e["swarm_id"] for e in body["events"]], [other])
        for limit in ("0", "201", "x"):
            self.assertEqual(self.get("/activity", limit=limit).status, 400, limit)
        self.assertEqual(self.get("/activity", swarm_id="sw_missing").status, 404)

    def test_missing_database_has_no_history_and_is_not_created(self) -> None:
        self.db_path = Path(self._tmpdir.name) / "other" / "swarm.db"
        self.assertEqual(self.get_ok("/activity")["events"], [])
        self.assertFalse(self.db_path.parent.exists())


SHIM_PATH = REPO_ROOT / "dashboard" / "plugin_api.py"
SHIM_MODULE = "hermes_dashboard_plugin_swarm-board"


class _FakeRouter:
    """Records every route registration, whatever the method, so write routes cannot hide."""

    def __init__(self, **_: object) -> None:
        self.routes: list[tuple[str, str, Callable[..., Any]]] = []

    def _record(self, method: str, path: str) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
        def decorator(fn: Callable[..., Any]) -> Callable[..., Any]:
            self.routes.append((method, path, fn))
            return fn

        return decorator

    def get(self, path: str, **_: object) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
        return self._record("GET", path)

    def post(self, path: str, **_: object) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
        return self._record("POST", path)

    def put(self, path: str, **_: object) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
        return self._record("PUT", path)

    def patch(self, path: str, **_: object) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
        return self._record("PATCH", path)

    def delete(self, path: str, **_: object) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
        return self._record("DELETE", path)

    def api_route(
        self, path: str, methods: list[str] | None = None, **_: object
    ) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
        return self._record(",".join(methods or ["?"]), path)


class _FakeHTTPException(Exception):
    def __init__(self, status_code: int, detail: Any = None) -> None:
        super().__init__(status_code, detail)
        self.status_code = status_code
        self.detail = detail


class _FakeRequest:
    def __init__(self, query_params: Mapping[str, str]) -> None:
        self.query_params = query_params


def _fake_query(default: Any = None, **_: object) -> Any:
    return default


class _ShimCase(_ApiCase):
    """Loads dashboard/plugin_api.py the way Hermes does, with fake FastAPI and Hermes modules."""

    plugin_root = REPO_ROOT

    def setUp(self) -> None:
        super().setUp()
        self.home = Path(self._tmpdir.name)
        self.db_path = self.home / "plugin-data" / "swarm-board" / "swarm.db"
        self.plugin_db_calls: list[tuple[str, str, bool, str]] = []
        # The profile Hermes bound for the request, and each profile's loaded config.
        self.profile = "default"
        self.profile_configs: dict[str, dict[str, Any]] = {}
        self.config_error: Exception | None = None
        self.config_loads: list[str] = []

    def fake_modules(
        self, *, with_fastapi: bool = True, real_hermes_config: bool = False
    ) -> dict[str, ModuleType | None]:
        home = self.home
        calls = self.plugin_db_calls

        def load_config_readonly() -> dict[str, Any]:
            """Hermes' loader: the bound profile's config, its shared cache returned uncopied."""
            self.config_loads.append(self.profile)
            if self.config_error is not None:
                raise self.config_error
            return self.profile_configs.setdefault(self.profile, {})

        def plugin_data_dir(name: str) -> Path:
            path = home / "plugin-data" / name
            path.mkdir(parents=True, exist_ok=True)
            return path

        def plugin_db(name: str, filename: str = "data.db") -> sqlite3.Connection:
            """Like Hermes refusing WAL: opens (and would create) the file, sets no journal mode."""
            path = plugin_data_dir(name) / filename
            existed = path.exists()
            conn = sqlite3.connect(str(path))
            calls.append((name, filename, existed, str(conn.execute("PRAGMA database_list").fetchone()[2])))
            return conn

        def module(name: str, **attrs: Any) -> ModuleType:
            mod = ModuleType(name)
            for key, value in attrs.items():
                setattr(mod, key, value)
            return mod

        storage = module("plugins.plugin_storage", plugin_data_dir=plugin_data_dir, plugin_db=plugin_db)
        config = module("hermes_cli.config", load_config_readonly=load_config_readonly)
        modules: dict[str, ModuleType | None] = {
            "plugins": module("plugins", __path__=[], plugin_storage=storage),
            "plugins.plugin_storage": storage,
            "hermes_cli": module("hermes_cli", __path__=[], config=config),
            "hermes_cli.config": config,
            "yaml": None,  # Hermes does not declare PyYAML: the shim must work without it
            # No session store: under Hermes' runtime the real one would open the ambient profile's.
            "persistence_assembly": None,
        }
        if real_hermes_config:
            del modules["hermes_cli"], modules["hermes_cli.config"], modules["persistence_assembly"]
        if with_fastapi:
            modules["fastapi"] = module(
                "fastapi",
                APIRouter=_FakeRouter,
                HTTPException=_FakeHTTPException,
                Query=_fake_query,
                Request=_FakeRequest,
            )
        return modules

    def load_shim(self) -> ModuleType:
        spec = importlib.util.spec_from_file_location(
            SHIM_MODULE, self.plugin_root / "dashboard" / "plugin_api.py"
        )
        assert spec is not None and spec.loader is not None
        module = importlib.util.module_from_spec(spec)
        sys.modules[SHIM_MODULE] = module
        spec.loader.exec_module(module)
        return module

    def run_shim(
        self, fn: Callable[[ModuleType], Any], *, with_fastapi: bool = True, real_hermes_config: bool = False
    ) -> Any:
        if real_hermes_config:  # Hermes' own modules resolve the ambient home unless this test binds its own
            self.assertEqual(os.environ.get("HERMES_HOME"), str(self.home))
        fakes = self.fake_modules(with_fastapi=with_fastapi, real_hermes_config=real_hermes_config)
        with mock.patch.dict(sys.modules, fakes):
            return fn(self.load_shim())

    def route(self, shim: ModuleType, path: str) -> Callable[..., Any]:
        routes: list[tuple[str, str, Callable[..., Any]]] = shim.router.routes
        matches = [fn for method, p, fn in routes if p == path and method == "GET"]
        self.assertEqual(len(matches), 1, path)
        return matches[0]


class TestDashboardShim(_ShimCase):
    def test_manifest_matches_the_spike_contract(self) -> None:
        manifest = json.loads((REPO_ROOT / "dashboard" / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(
            manifest,
            {
                "name": "swarm-board",
                "version": "1.0.0-beta.2",
                "tab": {"path": "/swarm-board", "hidden": True},
                "api": "plugin_api.py",
            },
        )

    def test_only_synchronous_routes_and_one_write_are_registered(self) -> None:
        routes = self.run_shim(lambda shim: list(shim.router.routes))
        self.assertEqual(
            [(method, path) for method, path, _ in routes if method != "GET"],
            [("POST", "/swarms/{swarm_id}/decisions/answers")],
        )
        self.assertTrue(
            {
                "/health",
                "/swarms",
                "/swarms/{swarm_id}",
                "/swarms/{swarm_id}/messages",
                "/swarms/{swarm_id}/raw",
                "/activity",
            }.issubset({path for _, path, _ in routes})
        )
        for _, path, fn in routes:
            self.assertFalse(inspect.iscoroutinefunction(fn), path)
        tree = ast.parse(SHIM_PATH.read_text(encoding="utf-8"))
        self.assertFalse([n for n in ast.walk(tree) if isinstance(n, ast.AsyncFunctionDef)])

    def test_the_two_requests_of_a_poll_name_their_round(self) -> None:
        def asked(shim: ModuleType) -> list[Any]:
            with mock.patch.object(shim, "_serve") as serve:
                self.route(shim, "/swarms")(state="active", poll="p.1")
                self.route(shim, "/swarms/{swarm_id}")("sw_1", poll="p.1")
            return [(path, query["round"]) for path, query in (call.args for call in serve.call_args_list)]

        self.assertEqual(self.run_shim(asked), [("/swarms", "p.1"), ("/swarms/sw_1", "p.1")])

    def test_module_holds_only_the_router_and_one_import_of_the_handlers(self) -> None:
        def globals_after_requests(shim: ModuleType) -> tuple[dict[str, Any], dict[str, Any], set[str]]:
            before = dict(vars(shim))
            modules_before = set(sys.modules)
            self.route(shim, "/health")()
            self.route(shim, "/swarms")()
            leftovers = {name for name in set(sys.modules) - modules_before if "swarm_board" in name}
            return before, dict(vars(shim)), leftovers

        before, after, new_modules = self.run_shim(globals_after_requests)
        self.assertEqual(before.keys(), after.keys())
        self.assertTrue(all(before[k] is after[k] for k in before))
        self.assertEqual(len({name.split(".")[0] for name in new_modules}), 1)
        mutable = [
            name
            for name, value in after.items()
            if not name.startswith("__")
            and not isinstance(value, (ModuleType, type, str, int, Path, tuple, frozenset, type(None)))
            and not callable(value)
        ]
        self.assertEqual(mutable, ["router", "_handlers"])

    def test_health_through_the_shim_never_creates_the_database(self) -> None:
        body = self.run_shim(lambda shim: self.route(shim, "/health")(profile="other"))
        self.assertEqual((body["ok"], body["db"]["exists"]), (True, False))
        self.assertFalse(self.db_path.exists())
        self.assertEqual(self.plugin_db_calls, [])

    def test_shim_initialises_through_plugin_db_on_the_same_existing_file(self) -> None:
        self.db_path.parent.mkdir(parents=True)
        self.db_path.touch(mode=0o600)  # exists but was never initialised

        def health_then_list(shim: ModuleType) -> tuple[Any, Any]:
            return self.route(shim, "/health")(), self.route(shim, "/swarms")()

        health, listing = self.run_shim(health_then_list)
        self.assertEqual((health["ok"], listing["swarms"]), (True, []))
        self.assertEqual(
            [(n, f, ex, str(Path(p).resolve())) for n, f, ex, p in self.plugin_db_calls],
            [("swarm-board", "swarm.db", True, str(self.db_path.resolve()))],
        )
        self.assertEqual(_on_disk(self.db_path), (10, "delete", 0o600))

    def test_swarm_routes_read_the_active_profile_database(self) -> None:
        swarm_id = self.seed_swarm()

        def calls(shim: ModuleType) -> tuple[Any, ...]:
            return (
                self.route(shim, "/swarms")(state="active", profile="other"),
                self.route(shim, "/swarms/{swarm_id}")(swarm_id=swarm_id, profile="other"),
                self.route(shim, "/swarms/{swarm_id}/messages")(swarm_id=swarm_id, limit="5"),
                self.route(shim, "/swarms/{swarm_id}/raw")(swarm_id=swarm_id),
                self.route(shim, "/activity")(swarm_id=swarm_id, limit="10"),
            )

        listing, detail, messages, raw, activity = self.run_shim(calls)
        self.assertEqual([s["id"] for s in listing["swarms"]], [swarm_id])
        self.assertEqual((detail["mode"], detail["id"]), ("full", swarm_id))
        self.assertEqual(messages["messages"], [])
        self.assertEqual(raw["id"], swarm_id)
        self.assertEqual([e["action"] for e in activity["events"]], ["swarm_start"])

    def test_handler_errors_become_http_exceptions(self) -> None:
        self.seed_swarm()

        def failing(shim: ModuleType) -> list[tuple[int, Any]]:
            seen: list[tuple[int, Any]] = []
            calls: list[tuple[str, dict[str, str]]] = [
                ("/swarms/{swarm_id}", {"swarm_id": "sw_missing"}),
                ("/activity", {"limit": "999"}),
            ]
            for path, kwargs in calls:
                with self.assertRaises(_FakeHTTPException) as caught:
                    self.route(shim, path)(**kwargs)
                seen.append((caught.exception.status_code, caught.exception.detail["code"]))
            return seen

        self.assertEqual(self.run_shim(failing), [(404, "not_found"), (400, "bad_request")])

    def test_catch_all_forwards_new_paths_and_query_strings(self) -> None:
        swarm_id = self.seed_swarm()
        body = self.run_shim(
            lambda shim: self.route(shim, "/{path:path}")(
                path=f"swarms/{swarm_id}/messages", request=_FakeRequest({"limit": "1"})
            )
        )
        self.assertEqual((body["id"], body["limit"]), (swarm_id, 1))

    @staticmethod
    def settings(**values: Any) -> dict[str, Any]:
        return {
            "delegation": {"independent_completions": True},
            "plugins": {"entries": {"swarm-board": {"settings": values}}},
        }

    def test_health_and_list_use_the_bound_profile_settings_without_pyyaml(self) -> None:
        self.seed_swarm()  # idle since T0: stalled under the 10-minute default
        self.profile = "work"
        self.profile_configs["work"] = self.settings(language="pt-BR", stall_minutes=10_000_000)

        def health_and_list(shim: ModuleType) -> tuple[Any, Any]:
            return self.route(shim, "/health")(profile="work"), self.route(shim, "/swarms")(profile="work")

        health, listing = self.run_shim(health_and_list)
        config = health["config"]
        self.assertEqual(
            (config["language"], config["stall_minutes"], config["independent_completions"]),
            ("pt-BR", 10_000_000, True),
        )
        self.assertEqual([s["stalled"] for s in listing["swarms"]], [False])

    def test_each_request_reads_the_profile_hermes_bound_for_it_and_never_changes_it(self) -> None:
        swarm_id = self.seed_swarm()
        self.profile_configs["a"] = self.settings(language="pt-BR", stall_minutes=3)
        self.profile_configs["b"] = self.settings(language="en", stall_minutes=7)
        pristine = copy.deepcopy(self.profile_configs)

        def as_profile(shim: ModuleType, profile: str) -> tuple[str, int]:
            self.profile = profile
            config = self.route(shim, "/health")()["config"]
            self.route(shim, "/swarms")()
            self.route(shim, "/swarms/{swarm_id}")(swarm_id=swarm_id)
            return config["language"], config["stall_minutes"]

        seen = self.run_shim(lambda shim: [as_profile(shim, p) for p in ("a", "b", "a")])
        self.assertEqual(seen, [("pt-BR", 3), ("en", 7), ("pt-BR", 3)])
        self.assertEqual(set(self.config_loads), {"a", "b"})
        self.assertEqual(self.profile_configs, pristine)

    def test_an_unreadable_config_falls_back_to_defaults(self) -> None:
        for error in (ModuleNotFoundError("No module named 'hermes_cli'"), RuntimeError("bad config")):
            with self.subTest(error=error):
                self.config_error = error
                body = self.run_shim(lambda shim: self.route(shim, "/health")())
                self.assertEqual(
                    body["config"],
                    {
                        "independent_completions": None,
                        "worktree_isolation": None,
                        "allow_gateway_injection": None,
                        "stall_minutes": 10,
                        "language": "auto",
                        "hermes_language": None,
                        "member_models": "auto",
                    },
                )
                self.assertIsNone(body["member_models_effective"])

    def test_health_reports_each_profiles_display_language_without_mutating_configs(self) -> None:
        self.profile_configs["a"] = {"display": {"language": " pt-BR "}}
        self.profile_configs["b"] = {"display": {"language": "en"}}
        pristine = copy.deepcopy(self.profile_configs)

        def hermes_lang_for(shim: ModuleType, profile: str) -> Any:
            self.profile = profile
            config = self.route(shim, "/health")()["config"]
            self.assertIn("hermes_language", config)
            return config["hermes_language"]

        seen = self.run_shim(lambda shim: [hermes_lang_for(shim, p) for p in ("a", "b", "a")])
        self.assertEqual(seen, ["pt-BR", "en", "pt-BR"])
        self.assertEqual(set(self.config_loads), {"a", "b"})
        self.assertEqual(self.profile_configs, pristine)


class TestDashboardShimHotReload(_ShimCase):
    def test_each_request_runs_the_handlers_currently_on_disk(self) -> None:
        copy = Path(self._tmpdir.name) / "installed"
        shutil.copytree(REPO_ROOT / "swarm_board", copy / "swarm_board")
        shutil.copytree(REPO_ROOT / "dashboard", copy / "dashboard")
        shutil.copy(REPO_ROOT / "plugin.yaml", copy / "plugin.yaml")
        self.plugin_root = copy
        handlers = copy / "swarm_board" / "api" / "handlers.py"

        def two_requests(shim: ModuleType) -> tuple[str, str]:
            first = self.route(shim, "/health")()["plugin"]
            source = handlers.read_text(encoding="utf-8")
            handlers.write_text(
                source.replace('PLUGIN_NAME = "swarm-board"', 'PLUGIN_NAME = "swarm-board-reinstalled"'),
                encoding="utf-8",
            )
            return first, self.route(shim, "/health")()["plugin"]

        self.assertEqual(self.run_shim(two_requests), ("swarm-board", "swarm-board-reinstalled"))


@unittest.skipUnless(
    importlib.util.find_spec("hermes_cli") is not None, "Hermes' config loader is only in Hermes' runtime"
)
class TestDashboardShimWithRealHermesConfig(_ShimCase):
    """Hermes' own read-only loader behind the shim, on a real config.yaml under /var/tmp.

    Hermes' loader may save its own backup copy next to the profile; these tests are about
    config.yaml itself.
    """

    def serve(self) -> tuple[Any, Any]:
        def health_and_list(shim: ModuleType) -> tuple[Any, Any]:
            return self.route(shim, "/health")(), self.route(shim, "/swarms")()

        with mock.patch.dict(os.environ, {"HERMES_HOME": str(self.home)}):
            result: tuple[Any, Any] = self.run_shim(health_and_list, real_hermes_config=True)
            return result

    def test_routes_read_config_yaml_and_leave_its_bytes_and_mtime_alone(self) -> None:
        self.seed_swarm()  # idle since T0: stalled under the 10-minute default
        config_path = self.home / "config.yaml"
        config_path.write_text(
            "plugins:\n  entries:\n    swarm-board:\n      settings:\n"
            "        language: pt-BR\n        stall_minutes: 10000000\n",
            encoding="utf-8",
        )
        os.utime(config_path, ns=(T0 * 10**9, T0 * 10**9))  # a rewrite shows even within one clock tick
        before = (config_path.read_bytes(), config_path.stat().st_mtime_ns)
        health, listing = self.serve()
        self.assertEqual((config_path.read_bytes(), config_path.stat().st_mtime_ns), before)
        config = health["config"]
        self.assertEqual((config["language"], config["stall_minutes"]), ("pt-BR", 10_000_000))
        self.assertEqual([s["stalled"] for s in listing["swarms"]], [False])

    def test_a_missing_config_yaml_stays_missing(self) -> None:
        health, _ = self.serve()
        self.assertFalse((self.home / "config.yaml").exists())
        self.assertEqual((health["config"]["language"], health["config"]["stall_minutes"]), ("auto", 10))


@unittest.skipUnless(importlib.util.find_spec("fastapi") is not None, "FastAPI is only in Hermes' runtime")
class TestDashboardShimWithRealFastAPI(_ShimCase):
    def test_router_exposes_get_routes_and_the_one_post(self) -> None:
        def methods(shim: ModuleType) -> list[tuple[str, set[str], bool]]:
            return [
                (route.path, set(route.methods), inspect.iscoroutinefunction(route.endpoint))
                for route in shim.router.routes
            ]

        routes = self.run_shim(methods, with_fastapi=False)
        self.assertTrue(routes)
        for path, route_methods, is_async in routes:
            allowed = {"POST"} if path == "/swarms/{swarm_id}/decisions/answers" else {"GET", "HEAD"}
            self.assertTrue(route_methods <= allowed, (path, route_methods))
            self.assertFalse(is_async, path)

    @unittest.skipUnless(importlib.util.find_spec("httpx") is not None, "TestClient needs httpx")
    def test_http_status_codes_through_a_real_app(self) -> None:
        swarm_id = self.seed_swarm()

        def requests(shim: ModuleType) -> list[tuple[int, Any]]:
            fastapi = importlib.import_module("fastapi")
            testclient = importlib.import_module("fastapi.testclient")
            app = fastapi.FastAPI()
            app.include_router(shim.router, prefix="/api/plugins/swarm-board")
            client = testclient.TestClient(app)
            base = "/api/plugins/swarm-board"
            responses = [
                client.get(f"{base}/health", params={"profile": "other"}),
                client.get(f"{base}/swarms/{swarm_id}", params={"profile": "other", "tail": "5"}),
                client.get(f"{base}/swarms/sw_missing"),
                client.get(f"{base}/swarms/{swarm_id}/messages", params={"limit": "500"}),
                client.post(f"{base}/health"),
            ]
            return [(r.status_code, r.json()) for r in responses]

        health, detail, missing, bad_limit, post = self.run_shim(requests, with_fastapi=False)
        self.assertEqual((health[0], health[1]["ok"]), (200, True))
        self.assertEqual((detail[0], detail[1]["mode"]), (200, "full"))
        self.assertEqual((missing[0], missing[1]["detail"]["code"]), (404, "not_found"))
        self.assertEqual((bad_limit[0], bad_limit[1]["detail"]["code"]), (400, "bad_request"))
        self.assertEqual(post[0], 405)


if __name__ == "__main__":
    unittest.main()
