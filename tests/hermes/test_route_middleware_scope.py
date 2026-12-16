"""Scope and fail-open tests for the Member models dispatch middleware."""

from __future__ import annotations

import argparse
import io
import json
import sqlite3
import threading
from collections.abc import Callable, Mapping
from contextlib import redirect_stdout
from dataclasses import dataclass, field
from typing import Any
from unittest import mock

from swarm_board import register
from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core import SwarmBoard, SwarmDB
from swarm_board.hermes.tools import marker
from tests.hermes.fake_ctx import FakePluginContext
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase


@dataclass
class _CountingConfigCtx(FakePluginContext):
    reads: list[str] = field(default_factory=list)

    @property
    def swarm_board_config_reader(self) -> Callable[[], Mapping[str, Any]]:
        parent = super().swarm_board_config_reader

        def read() -> Mapping[str, Any]:
            self.reads.append("config")
            return parent()

        return read

    def get_config(self, key: str, default: Any = None) -> Any:
        self.reads.append(key)
        return super().get_config(key, default)


class _NoMiddlewareCtx(FakePluginContext):
    @property
    def register_middleware(self) -> Any:
        raise AttributeError("register_middleware")


class _RaisingMiddlewareCtx(FakePluginContext):
    def register_middleware(self, kind: str, callback: Any) -> None:
        raise RuntimeError("middleware boom")


class TestRouteMiddlewareScope(HookTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.ctx.config = {"model": {"default": "lead-m"}}

    def _start(self, members: list[dict[str, Any]]) -> str:
        res = self.ctx.call_as_lead(
            "swarm_admin", {"action": "start", "title": "Scope", "members": members}, session_id=LEAD
        )
        self.assertTrue(res["ok"], res)
        return str(res["swarm_id"])

    def _apply(
        self, args: Any, *, tool: str = "delegate_task", ctx: FakePluginContext | None = None, **ids: Any
    ) -> tuple[Any, list[dict[str, str]]]:
        base = {"session_id": LEAD, "conversation_id": LEAD_CONV, "task_id": "lead-turn-uuid"}
        return (ctx or self.ctx).apply_tool_request(tool, args, **{**base, **ids})

    def _assert_unchanged(self, args: Any, *, ctx: FakePluginContext | None = None, **kw: Any) -> None:
        ctx = ctx or self.ctx
        before = json.dumps(args, sort_keys=False)
        after, trace = self._apply(args, ctx=ctx, **kw)
        self.assertEqual((trace, json.dumps(after, sort_keys=False)), ([], before))
        self.assertEqual(ctx.tool_request_returns, [None])

    def test_only_active_swarm_live_member_tasks_change_and_json_tasks_work(self) -> None:
        sid = self._start([{"name": "impl-1", "role": "worker"}, {"name": "dead-1", "role": "worker"}])
        self.ctx.call_as_lead("swarm_admin", {"action": "kill", "member": "dead-1"}, session_id=LEAD)
        other = self.start_swarm(lead="other-lead", conv="other-conv")
        rest = [
            {"goal": "Unmarked", "option": "fast", "extra": 1},
            {"goal": f"{marker(other, 'impl-1')} Other", "option": "fast"},
            {"goal": f"{marker(sid, 'dead-1')} Killed", "option": "fast"},
            {"goal": f"{marker(sid, 'coordinator')} Lead", "option": "fast"},
            {"goal": f"{marker(sid, 'ghost-1')} Unknown", "option": "fast"},
        ]
        goal = f"{marker(sid, 'impl-1')} Build"
        first = {"goal": goal, "option": "fast", "k": 1}
        args: dict[str, Any] = {"action": "spawn", "top": {"z": 1, "a": 2}, "tasks": [first, *rest]}
        out, trace = self._apply(args)
        self.assertEqual((len(trace), list(out), out["tasks"][0]), (1, list(args), {"goal": goal, "k": 1}))
        self.assertEqual(json.dumps(out["top"], sort_keys=False), json.dumps(args["top"]))
        self.assertEqual(json.dumps(out["tasks"][1:], sort_keys=False), json.dumps(rest))
        after_j, trace_j = self._apply({"tasks": json.dumps([{"goal": goal, "option": "fast"}])})
        self.assertEqual((len(trace_j), after_j["tasks"]), (1, [{"goal": goal}]))
        self._assert_unchanged({"tasks": json.dumps([{"goal": "No marker", "option": "fast"}])})

    def test_non_target_calls_are_unchanged_and_never_create_db(self) -> None:
        self._assert_unchanged({"tasks": [{"goal": "[swarm:sw_abcdef01 member:impl-1] W", "option": "fast"}]})
        self.assertEqual(list(self.root.iterdir()), [])
        tag = marker(self.start_swarm(), "impl-1")
        marked = {"tasks": [{"goal": tag, "option": "fast"}]}
        self.assertEqual(len(self._apply(marked)[1]), 1)
        self._assert_unchanged(marked, tool="terminal")
        for action in ("continue", "steer", "stop", "list"):
            self._assert_unchanged({"action": action, "message": f"{tag} hi", **marked})
        with mock.patch.object(self.ctx, "delegated_child", True):
            self._assert_unchanged(marked, task_id="sa-0-x")
        self._assert_unchanged(marked, task_id="sa-0-x")
        self._assert_unchanged(marked, session_id="other-lead")
        self._assert_unchanged({"goal": f"{tag} Legacy", "option": "fast"})

    def test_unmarked_call_does_zero_board_and_config_reads(self) -> None:
        self.start_swarm()
        counting = _CountingConfigCtx(db_path=self.db_path, config={"model": {"default": "lead-m"}})
        register(counting)
        with (
            mock.patch.object(SwarmDB, "__init__", return_value=None) as open_db,
            mock.patch.object(sqlite3, "connect") as connect,
            mock.patch.object(SwarmBoard, "get_active_swarm_for_lead") as active,
            mock.patch.object(SwarmBoard, "list_members") as members,
        ):
            self._assert_unchanged({"tasks": [{"goal": "Plain", "option": "fast"}]}, ctx=counting)
            self._assert_unchanged({"tasks": json.dumps([{"goal": "Plain"}])}, ctx=counting)
        for board_read in (open_db, connect, active, members):
            board_read.assert_not_called()
        self.assertEqual(counting.reads, [])

    def test_fail_open_on_config_db_resolver_and_malformed_args(self) -> None:
        tag = marker(self._start([{"name": "impl-1", "role": "worker", "brief": "SECRET_BRIEF"}]), "impl-1")
        marked = {"tasks": [{"goal": f"{tag} Work", "option": "fast"}]}
        self.ctx.config_error = RuntimeError("config boom")
        for mode in ("auto", "subagents", "main", "routes"):
            self.ctx.set_setting("member_models", mode)
            self._assert_unchanged(marked)
        self.ctx.config_error, self.ctx.config = None, {}
        self._assert_unchanged(marked)
        broken = FakePluginContext(db_path=self.root, config={"model": {"default": "lead-m"}})
        register(broken)
        self._assert_unchanged(marked, ctx=broken)
        self.ctx.config = {"model": {"default": "lead-m"}}
        self.ctx.set_setting("member_models", "main")
        with mock.patch("swarm_board.core.member_models.resolve_member_route", side_effect=RuntimeError) as p:
            self._assert_unchanged(marked)
        self.assertTrue(p.called)
        self.ctx.set_setting("member_models", "subagents")
        for bad in ("bad", 123, None, {"tasks": 42}, {"tasks": "not-json"}, {"tasks": '{"a": 1}'}):
            self._assert_unchanged(bad)
        for bad_t in (["x", 1], [{"goal": 99, "option": "fast"}], [{"goal": "Plain", "option": 123}]):
            self._assert_unchanged({"tasks": bad_t})
        for bad_opt in (123, "x" * 5000):
            after, trace = self._apply({"tasks": [{"goal": f"{tag} SECRET_GOAL", "option": bad_opt}]})
            t0, reason = after["tasks"][0], trace[0]["reason"]
            self.assertEqual((len(trace), trace[0]["source"], "option" in t0), (1, "swarm-board", False))
            self.assertTrue("invalid" in reason and len(reason) <= 300 and "\n" not in reason)
            self.assertFalse(any(leak in reason for leak in ("x" * 20, "SECRET_GOAL", "SECRET_BRIEF")))

    def _doctor(self, ctx: FakePluginContext, *extra: str) -> str:
        setup_fn, handler = ctx.cli_commands["swarm-board"]
        parser = argparse.ArgumentParser(prog="hermes swarm-board")
        setup_fn(parser)
        out = io.StringIO()
        with redirect_stdout(out):
            self.assertEqual(handler(parser.parse_args(["doctor", *extra])), 0)
        return out.getvalue()

    def test_register_with_middleware_is_inert_and_registers_once(self) -> None:
        inert = self.root / "inert"
        counting = _CountingConfigCtx(db_path=inert / "swarm.db")
        threads_before = {t.ident for t in threading.enumerate()}
        with (
            mock.patch.object(SwarmDB, "__init__", side_effect=AssertionError("db touched")),
            mock.patch.object(sqlite3, "connect", side_effect=AssertionError("sqlite touched")),
            mock.patch.object(threading, "Thread", side_effect=AssertionError("thread started")),
        ):
            register(counting)
        self.assertEqual((len(counting.middleware.get("tool_request", [])), counting.reads), (1, []))
        self.assertEqual((counting.unmodelled_attributes, inert.exists()), ([], False))
        self.assertEqual({t.ident for t in threading.enumerate()}, threads_before)

    def test_missing_or_raising_middleware_keeps_surfaces_and_doctor_warns(self) -> None:
        self.addCleanup(register, FakePluginContext(db_path=self.db_path))
        keys = ("tools", "hooks", "prompt_sections", "commands", "cli_commands", "skills")
        exp = tuple(set(getattr(self.ctx, k)) for k in keys)
        notice = (
            "  member_models_enforced: no "
            "(this Hermes has no plugin middleware; the mode is an instruction to the Lead only)"
        )
        for label, cls in (("missing", _NoMiddlewareCtx), ("raising", _RaisingMiddlewareCtx)):
            with self.subTest(ctx=label):
                d = cls(db_path=self.db_path, config={"model": {"default": "lead-m"}})
                register(d)
                self.assertEqual((tuple(set(getattr(d, k)) for k in keys), d.middleware), (exp, {}))
                lines = self._doctor(d).splitlines()
                idx = next(i for i, ln in enumerate(lines) if ln.startswith("  member_models_available:"))
                self.assertEqual(lines[idx + 1], notice)
                api = ApiContext(db_path=d.db_path, config_reader=d.swarm_board_config_reader, clock=d.clock)
                health = dispatch(api, "GET", "/health", {}).body
                health["db"]["path"] = str(d.db_path)
                health["legacy_compression"] = False
                self.assertEqual(json.loads(self._doctor(d, "--json")), health)
        register(FakePluginContext(db_path=self.db_path))
        self.assertNotIn("member_models_enforced:", self._doctor(self.ctx))

    def test_auto_scope_zero_io_unmarked_single_read_and_fail_open(self) -> None:
        mm_cfg: dict[str, Any] = {
            "model": {"default": "lead-m"},
            "delegation": {
                "backend": "model_map",
                "backends": {
                    "model_map": {
                        "default": "general",
                        "options": [
                            {
                                "name": "general",
                                "model": "lead-m",
                                "description": "general",
                                "provider": "openrouter",
                            },
                            {
                                "name": "fast",
                                "model": "cheap-m",
                                "description": "fast",
                                "provider": "openrouter",
                            },
                        ],
                    }
                },
            },
        }
        sid = self._start(
            [
                {"name": "impl-1", "role": "worker", "option": "fast"},
                {"name": "impl-3", "role": "worker"},
                {"name": "dead-1", "role": "worker", "option": "fast"},
            ]
        )
        self.ctx.call_as_lead("swarm_admin", {"action": "kill", "member": "dead-1"}, session_id=LEAD)
        other = self.start_swarm(lead="other-lead", conv="other-conv")

        # Unmarked calls under unset (auto) + model_map still do zero Board/config/setting reads.
        counting = _CountingConfigCtx(db_path=self.db_path, config=mm_cfg)
        register(counting)
        with (
            mock.patch.object(SwarmDB, "__init__", return_value=None) as open_db,
            mock.patch.object(sqlite3, "connect") as connect,
            mock.patch.object(SwarmBoard, "get_active_swarm_for_lead") as active,
            mock.patch.object(SwarmBoard, "list_members") as members,
        ):
            self._assert_unchanged({"tasks": [{"goal": "Plain", "option": "fast"}]}, ctx=counting)
        for board_read in (open_db, connect, active, members):
            board_read.assert_not_called()
        self.assertEqual(counting.reads, [])

        # Active live member fills option with auto (routes) trace using one config read;
        # unmarked, other-swarm, killed, coordinator, and ghost tasks remain untouched.
        rest = [
            {"goal": "Unmarked", "option": "bogus"},
            {"goal": f"{marker(other, 'impl-1')} Other", "option": "bogus"},
            {"goal": f"{marker(sid, 'dead-1')} Killed"},
            {"goal": f"{marker(sid, 'coordinator')} Lead", "option": "bogus"},
            {"goal": f"{marker(sid, 'ghost-1')} Unknown", "option": "bogus"},
        ]
        goal = f"{marker(sid, 'impl-1')} Build"
        out, trace = self._apply({"tasks": [{"goal": goal}, *rest]}, ctx=counting)
        self.assertEqual(out["tasks"][0], {"goal": goal, "option": "fast"})
        self.assertEqual(json.dumps(out["tasks"][1:], sort_keys=False), json.dumps(rest))
        self.assertEqual(
            trace,
            [{"source": "swarm-board", "reason": "Member models 'auto (routes)': @impl-1 none -> fast"}],
        )
        self.assertEqual(counting.reads, ["config", "member_models"])

        # Fail-open on empty config, raising config reader, and raising resolver under auto
        # (even when the marked task carries no option and the member has no hint).
        counting.config_error = RuntimeError("config boom")
        self._assert_unchanged({"tasks": [{"goal": goal}]}, ctx=counting)
        counting.config_error, counting.config = None, {}
        self._assert_unchanged({"tasks": [{"goal": goal}]}, ctx=counting)

        counting.config = mm_cfg
        no_hint_marked = {"tasks": [{"goal": f"{marker(sid, 'impl-3')} Work"}]}
        with mock.patch("swarm_board.core.member_models.resolve_member_route", side_effect=RuntimeError) as p:
            self._assert_unchanged(no_hint_marked, ctx=counting)
        self.assertEqual(p.call_count, 1)

        # Same registration switches live from model_map -> default without re-registering.
        counting.config = {"model": {"default": "lead-m"}, "delegation": {"backend": "default"}}
        out_sub, trace_sub = self._apply({"tasks": [{"goal": goal, "option": "fast"}]}, ctx=counting)
        self.assertEqual(out_sub["tasks"][0], {"goal": goal})
        self.assertEqual(
            trace_sub,
            [{"source": "swarm-board", "reason": "Member models 'auto (subagents)': @impl-1 fast -> none"}],
        )
