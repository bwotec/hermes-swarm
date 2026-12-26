"""Regression tests for middleware-settled routes, model identifier validation, and Run persistence.

Covers:
1. Pending middleware-settled routes scoped verbatim to profile storage (incl. trailing spaces).
2. Safe identifier validation for model, provider, and reasoning effort.
3. Short direct optional writes (zero threads, busy skip counter, synchronous list binding).
4. Over-budget dispatch audit clipping never erases a saved Run route.
"""

from __future__ import annotations

import json
import sqlite3
import sys
import threading
import time
import unittest
from collections.abc import Iterator
from contextlib import closing, contextmanager
from pathlib import Path
from types import ModuleType
from typing import Any, Literal
from unittest import mock

from swarm_board import register
from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core import MEMBER_DISPATCH_ACTION
from swarm_board.core.board import RUN_MODEL_ACTION, RUN_REQUEST_MODEL_ACTION
from swarm_board.hermes import hooks
from swarm_board.hermes.tools import marker
from tests.core.test_db import keep_journal_mode, on_disk_journal_mode
from tests.hermes.fake_ctx import (
    FakePluginContext,
    post_tool_call_payload,
    pre_api_request_payload,
    subagent_stop_payload,
)
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase, _background

LONG_SUBAGENT_ID = "s" * 3900
FOUR_BYTE_ROUTE = "\U0001f600" * 64
FOUR_BYTE_ROUTE_ALT = "\U0001f601" * 64


def _opt(name: str, model: str, *, provider: str = "example", effort: str = "high") -> dict[str, Any]:
    return {
        "name": name,
        "model": model,
        "description": f"{name} route",
        "provider": provider,
        "reasoning_effort": effort,
    }


def _routes_cfg(*options: dict[str, Any]) -> dict[str, Any]:
    return {
        "model": {"default": "model-lead-1", "provider": "example"},
        "delegation": {"backend": "model_map", "backends": {"model_map": {"options": list(options)}}},
        "plugins": {"entries": {"swarm-board": {"settings": {"member_models": "routes"}}}},
    }


def _optional_writes_skipped(case: unittest.TestCase) -> int:
    fn = getattr(hooks, "optional_writes_skipped", None)
    case.assertTrue(callable(fn), "hooks.optional_writes_skipped must exist")
    assert callable(fn)
    count = fn()
    case.assertIsInstance(count, int)
    assert isinstance(count, int)
    return count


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


def _clone_sqlite(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(src)) as src_conn, closing(sqlite3.connect(dst)) as dst_conn:
        src_conn.backup(dst_conn)


def _detail(db_path: Path, swarm_id: str, clock: Any) -> dict[str, Any]:
    api = ApiContext(db_path=db_path, config_reader=lambda: {}, clock=clock)
    resp = dispatch(api, "GET", f"/swarms/{swarm_id}", {})
    assert resp.status == 200, resp.body
    return resp.body


def _sql_run_options(db_path: Path, swarm_id: str, member: str) -> list[str | None]:
    with closing(sqlite3.connect(db_path)) as conn:
        rows = conn.execute(
            "SELECT requested_option FROM member_runs WHERE swarm_id = ? AND member = ? ORDER BY id ASC",
            (swarm_id, member),
        ).fetchall()
    return [str(r[0]) if r[0] is not None else None for r in rows]


def _sql_audit_rows(db_path: Path, swarm_id: str, action: str | None = None) -> list[dict[str, Any]]:
    with closing(sqlite3.connect(db_path)) as conn:
        if action is None:
            rows = conn.execute(
                "SELECT action, detail_redacted_json FROM audit_events WHERE swarm_id = ? ORDER BY id ASC",
                (swarm_id,),
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT action, detail_redacted_json FROM audit_events "
                "WHERE swarm_id = ? AND action = ? ORDER BY id ASC",
                (swarm_id, action),
            ).fetchall()
    return [{"action": str(r[0]), "detail": json.loads(str(r[1]))} for r in rows]


@contextmanager
def _hold_begin_immediate(
    db_path: Path,
    *,
    max_hold_s: float = 0.45,
    lock_mode: Literal["IMMEDIATE", "EXCLUSIVE"] = "IMMEDIATE",
) -> Iterator[tuple[threading.Event, threading.Event]]:
    """Hold a real SQLite BEGIN IMMEDIATE/EXCLUSIVE lock on a helper thread with a bounded timeout."""
    acquired = threading.Event()
    release = threading.Event()
    released = threading.Event()
    errors: list[BaseException] = []
    begin_stmt = "BEGIN EXCLUSIVE" if lock_mode == "EXCLUSIVE" else "BEGIN IMMEDIATE"

    def _holder() -> None:
        conn = sqlite3.connect(db_path, isolation_level=None, timeout=5.0)
        try:
            conn.execute(begin_stmt)
            acquired.set()
            release.wait(timeout=max_hold_s)
        except BaseException as exc:  # pragma: no cover - defensive test harness capture
            errors.append(exc)
            acquired.set()
        finally:
            released.set()
            try:
                if conn.in_transaction:
                    conn.execute("ROLLBACK")
            finally:
                conn.close()

    thread = threading.Thread(target=_holder, name=f"test-begin-{lock_mode.lower()}-holder", daemon=True)
    thread.start()
    try:
        if not acquired.wait(timeout=2.0):
            raise AssertionError(f"lock holder failed to acquire {begin_stmt}")
        if errors:
            raise errors[0]
        yield release, released
    finally:
        release.set()
        thread.join(timeout=2.0)


class TestPendingRouteStorageIsolation(HookTestCase):
    """Pending routes must be isolated per storage scope on shared imports."""

    def _two_identical_profiles(self) -> tuple[Path, Path, FakePluginContext, FakePluginContext, str]:
        db_a = self.root / "profile-a" / "swarm.db"
        db_b = self.root / "profile-b" / "swarm.db"
        ctx_a = FakePluginContext(
            db_path=db_a,
            profile_name="profile-a",
            config=_routes_cfg(_opt("fast", "model-fast-1")),
        )
        ctx_b = FakePluginContext(
            db_path=db_b,
            profile_name="profile-b",
            config=_routes_cfg(_opt("deep", "example/model-deep-2")),
        )
        register(ctx_a)
        register(ctx_b)
        started = ctx_a.call_as_lead(
            "swarm_admin",
            {
                "action": "start",
                "title": "Shared Board Identity",
                "members": [
                    {"name": "impl-1", "role": "worker"},
                    {"name": "impl-2", "role": "worker"},
                    {"name": "impl-3", "role": "worker"},
                    {"name": "impl-4", "role": "worker"},
                ],
            },
            session_id="lead-shared",
            conversation_id="conv-shared",
        )
        self.assertTrue(started["ok"], started)
        sid = str(started["swarm_id"])
        _clone_sqlite(db_a, db_b)
        return db_a, db_b, ctx_a, ctx_b, sid

    def _apply_route(self, ctx: FakePluginContext, sid: str, tasks: list[tuple[str, str]]) -> dict[str, Any]:
        payload_tasks = [{"goal": f"{marker(sid, member)} Work", "option": opt} for member, opt in tasks]
        args, _ = ctx.apply_tool_request(
            "delegate_task",
            {"tasks": payload_tasks},
            session_id="lead-shared",
            conversation_id="conv-shared",
            task_id="lead-turn",
        )
        assert isinstance(args, dict)
        return args

    def _route_state(self, db_path: Path, sid: str, member: str) -> tuple[str | None, bool]:
        sql_opts = _sql_run_options(db_path, sid, member)
        runs = [r for r in _detail(db_path, sid, self.ctx.clock)["runs"] if r["member"] == member]
        self.assertEqual(len(runs), 1, (db_path, member, runs))
        self.assertEqual(sql_opts, [runs[0]["requested_option"]])
        return runs[0]["requested_option"], bool(runs[0]["route_settled"])

    def test_shared_import_two_registrations_isolate_pending_routes_on_identical_ids(self) -> None:
        db_a, db_b, ctx_a, ctx_b, sid = self._two_identical_profiles()
        goal = f"{marker(sid, 'impl-1')} Work"

        # A settles `fast`, then B settles `deep` BEFORE either profile fires subagent_start.
        self._apply_route(ctx_a, sid, [("impl-1", "fast")])
        self._apply_route(ctx_b, sid, [("impl-1", "deep")])

        # Identical subagent_id and child_session_id across both profiles.
        self.spawn("sa-1", "cs-1", parent="lead-shared", goal=goal, ctx=ctx_a)
        self.spawn("sa-1", "cs-1", parent="lead-shared", goal=goal, ctx=ctx_b)

        self.assertEqual(self._route_state(db_a, sid, "impl-1"), ("fast", True))
        self.assertEqual(self._route_state(db_b, sid, "impl-1"), ("deep", True))

    def test_other_storage_cleanup_ambiguous_discard_and_eviction_never_clear_pending_route(self) -> None:
        db_a, _db_b, ctx_a, ctx_b, sid = self._two_identical_profiles()

        # (1) B's post_tool_call cleanup must never clear A's pending route for impl-2.
        self._apply_route(ctx_a, sid, [("impl-2", "fast")])
        ctx_b.fire(
            "post_tool_call",
            **post_tool_call_payload(
                session_id="lead-shared",
                conversation_id="conv-shared",
                tool_name="delegate_task",
                args={"tasks": [{"goal": f"{marker(sid, 'impl-2')} Work", "option": "deep"}]},
                result=json.dumps({"error": "rate limit"}),
            ),
        )
        self.spawn("sa-2", "cs-2", parent="lead-shared", goal=f"{marker(sid, 'impl-2')} Work", ctx=ctx_a)
        self.assertEqual(self._route_state(db_a, sid, "impl-2"), ("fast", True))

        # (2) B's ambiguous batch discard must never remove A's pending route for impl-3.
        self._apply_route(ctx_a, sid, [("impl-3", "fast")])
        self._apply_route(ctx_b, sid, [("impl-3", "deep"), ("impl-3", "deep")])
        self.spawn("sa-3", "cs-3", parent="lead-shared", goal=f"{marker(sid, 'impl-3')} Work", ctx=ctx_a)
        self.assertEqual(self._route_state(db_a, sid, "impl-3"), ("fast", True))

        # (3) B's LRU cache eviction must never evict A's pending route for impl-4.
        ctx_b.set_setting("max_live_members", 16)
        enlisted = ctx_b.call_as_lead(
            "swarm_admin",
            {
                "action": "enlist",
                "members": [{"name": f"ev-{i}", "role": "worker"} for i in range(1, 6)],
            },
            session_id="lead-shared",
            conversation_id="conv-shared",
        )
        self.assertTrue(enlisted["ok"], enlisted)
        with mock.patch.object(hooks, "_MAX_SETTLED_ROUTES", 4):
            self._apply_route(ctx_a, sid, [("impl-4", "fast")])
            self._apply_route(ctx_b, sid, [(f"ev-{i}", "deep") for i in range(1, 6)])
            self.spawn("sa-4", "cs-4", parent="lead-shared", goal=f"{marker(sid, 'impl-4')} Work", ctx=ctx_a)
        self.assertEqual(self._route_state(db_a, sid, "impl-4"), ("fast", True))


class TestTrailingWhitespaceStorageScope(HookTestCase):
    """R5 Review Probe A: literal storage scopes differing only by trailing whitespace stay distinct."""

    def _route_state(self, db_path: Path, sid: str, member: str) -> tuple[str | None, bool]:
        sql_opts = _sql_run_options(db_path, sid, member)
        runs = [r for r in _detail(db_path, sid, self.ctx.clock)["runs"] if r["member"] == member]
        self.assertEqual(len(runs), 1, (db_path, member, runs))
        self.assertEqual(sql_opts, [runs[0]["requested_option"]])
        return runs[0]["requested_option"], bool(runs[0]["route_settled"])

    def test_real_hermes_home_paths_differing_by_trailing_space_stay_isolated(self) -> None:
        home_a = self.root / "literal"
        home_b = self.root / "literal "
        active_home = [home_a]

        with mock.patch.dict(sys.modules, _hermes_home_modules(active_home)):
            ctx_a = FakePluginContext(
                db_path=self.root / "unused-a.db",
                hermes_storage=True,
                config=_routes_cfg(_opt("fast", "model-fast-1")),
            )
            ctx_b = FakePluginContext(
                db_path=self.root / "unused-b.db",
                hermes_storage=True,
                config=_routes_cfg(_opt("deep", "example/model-deep-2")),
            )
            register(ctx_a)
            register(ctx_b)

            active_home[0] = home_a
            started = ctx_a.call_as_lead(
                "swarm_admin",
                {
                    "action": "start",
                    "title": "Trailing Space Scope",
                    "members": [
                        {"name": "impl-1", "role": "worker"},
                        {"name": "impl-2", "role": "worker"},
                    ],
                },
                session_id="lead-shared",
                conversation_id="conv-shared",
            )
            self.assertTrue(started["ok"], started)
            sid = str(started["swarm_id"])
            db_a = home_a / "plugin-data" / "swarm-board" / "swarm.db"
            db_b = home_b / "plugin-data" / "swarm-board" / "swarm.db"
            self.assertTrue(db_a.is_file())
            self.assertFalse((self.root / "unused-a.db").exists())
            _clone_sqlite(db_a, db_b)

            active_home[0] = home_a
            scope_a = hooks._storage_scope(ctx_a)
            active_home[0] = home_b
            scope_b = hooks._storage_scope(ctx_b)
            self.assertNotEqual(scope_a, scope_b)
            self.assertEqual(scope_a, scope_b.strip())

            # (1) A settles `fast`, B settles `deep` before either spawns; identical Swarm/Lead/Member/child.
            goal1 = f"{marker(sid, 'impl-1')} Work 1"
            active_home[0] = home_a
            ctx_a.apply_tool_request(
                "delegate_task",
                {"tasks": [{"goal": goal1, "option": "fast"}]},
                session_id="lead-shared",
                conversation_id="conv-shared",
                task_id="lead-turn",
            )
            active_home[0] = home_b
            ctx_b.apply_tool_request(
                "delegate_task",
                {"tasks": [{"goal": goal1, "option": "deep"}]},
                session_id="lead-shared",
                conversation_id="conv-shared",
                task_id="lead-turn",
            )
            active_home[0] = home_a
            self.spawn("sa-1", "cs-1", parent="lead-shared", goal=goal1, ctx=ctx_a)
            active_home[0] = home_b
            self.spawn("sa-1", "cs-1", parent="lead-shared", goal=goal1, ctx=ctx_b)

            self.assertEqual(self._route_state(db_a, sid, "impl-1"), ("fast", True))
            self.assertEqual(self._route_state(db_b, sid, "impl-1"), ("deep", True))

            # (2) B's failed post_tool_call cleanup must never clear A's pending route for impl-2.
            goal2 = f"{marker(sid, 'impl-2')} Work 2"
            active_home[0] = home_a
            ctx_a.apply_tool_request(
                "delegate_task",
                {"tasks": [{"goal": goal2, "option": "fast"}]},
                session_id="lead-shared",
                conversation_id="conv-shared",
                task_id="lead-turn",
            )
            active_home[0] = home_b
            ctx_b.fire(
                "post_tool_call",
                **post_tool_call_payload(
                    session_id="lead-shared",
                    conversation_id="conv-shared",
                    tool_name="delegate_task",
                    args={"tasks": [{"goal": goal2, "option": "deep"}]},
                    result=json.dumps({"error": "rate limit"}),
                ),
            )
            active_home[0] = home_a
            self.spawn("sa-2", "cs-2", parent="lead-shared", goal=goal2, ctx=ctx_a)
            self.assertEqual(self._route_state(db_a, sid, "impl-2"), ("fast", True))

            # (3) Synchronous optional pre_api_request writes also isolate home_a vs home_b verbatim.
            active_home[0] = home_a
            ctx_a.fire(
                "pre_api_request",
                **pre_api_request_payload(
                    session_id="cs-1", task_id="sa-1", model="model-home-a", provider="example"
                ),
            )
            active_home[0] = home_b
            ctx_b.fire(
                "pre_api_request",
                **pre_api_request_payload(
                    session_id="cs-1", task_id="sa-1", model="model-home-b", provider="example"
                ),
            )

        run_a = next(r for r in _detail(db_a, sid, self.ctx.clock)["runs"] if r["member"] == "impl-1")
        run_b = next(r for r in _detail(db_b, sid, self.ctx.clock)["runs"] if r["member"] == "impl-1")
        self.assertEqual((run_a["model"], run_b["model"]), ("model-home-a", "model-home-b"))

    def test_settled_route_cache_helpers_preserve_trailing_whitespace_and_ignore_empty_scope(self) -> None:
        sess = f"sess-ws-{id(self)}"
        sw = "sw_0123456789ab"
        try:
            hooks.remember_settled_routes("scope", sess, sw, {"impl-1": "fast"})
            hooks.remember_settled_routes("scope ", sess, sw, {"impl-1": "deep"})
            hooks.clear_settled_routes("scope ", sess, [(sw, "impl-1")])
            self.assertIsNone(hooks.take_settled_route("scope ", sess, sw, "impl-1"))
            kept = hooks.take_settled_route("scope", sess, sw, "impl-1")
            self.assertIsNotNone(kept)
            assert kept is not None
            self.assertEqual(kept.option, "fast")

            hooks.remember_settled_routes("scope", sess, sw, {"impl-2": "fast"})
            hooks.remember_settled_routes("scope ", sess, sw, {"impl-2": "deep"})
            plain = hooks.take_settled_route("scope", sess, sw, "impl-2")
            trailing = hooks.take_settled_route("scope ", sess, sw, "impl-2")
            self.assertIsNotNone(plain)
            self.assertIsNotNone(trailing)
            assert plain is not None and trailing is not None
            self.assertEqual((plain.option, trailing.option), ("fast", "deep"))

            for bad_scope in ("", None, 123):
                bad: Any = bad_scope
                hooks.remember_settled_routes(bad, sess, sw, {"impl-3": "fast"})
                self.assertIsNone(hooks.take_settled_route(bad, sess, sw, "impl-3"))
                hooks.clear_settled_routes(bad, sess, [(sw, "impl-3")])
        finally:
            hooks.clear_settled_routes("scope", sess, [(sw, "impl-1"), (sw, "impl-2")])
            hooks.clear_settled_routes("scope ", sess, [(sw, "impl-1"), (sw, "impl-2")])


class TestSafeModelMetadataIdentifiers(HookTestCase):
    """Safe identifier enforcement across request, sync report, list report, and reads."""

    UNSAFE_STRINGS: tuple[tuple[str, str], ...] = (
        ("url_query", "https://host.invalid/v1?k=1"),
        ("url_scheme", "http://host.invalid"),
        ("bearer", "Bearer fake-token-123"),
        ("api_key", "api_key=secret"),
        ("newline", "bad\nval"),
        ("nul", "bad\x00val"),
    )

    def _start_many(self, count: int) -> str:
        self.ctx.set_setting("max_live_members", max(8, count + 2))
        started = self.ctx.call_as_lead(
            "swarm_admin",
            {
                "action": "start",
                "title": "Safe Metadata",
                "members": [{"name": f"wk-{i}", "role": "worker"} for i in range(1, count + 1)],
            },
            session_id=LEAD,
            conversation_id=LEAD_CONV,
        )
        self.assertTrue(started["ok"], started)
        return str(started["swarm_id"])

    def _api_surfaces(self, sid: str) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
        api = ApiContext(db_path=self.db_path, config_reader=lambda: {}, clock=self.ctx.clock)
        detail = dispatch(api, "GET", f"/swarms/{sid}", {})
        raw = dispatch(api, "GET", f"/swarms/{sid}/raw", {})
        activity = dispatch(api, "GET", "/activity", {"swarm_id": sid, "limit": "200"})
        self.assertEqual((detail.status, raw.status, activity.status), (200, 200, 200))
        return detail.body, raw.body, activity.body

    def _assert_no_unsafe_leaks(self, sid: str, needles: tuple[str, ...]) -> None:
        detail, raw, activity = self._api_surfaces(sid)
        with closing(sqlite3.connect(self.db_path)) as conn:
            sql_blob = "\n".join(
                str(r[0])
                for r in conn.execute(
                    "SELECT detail_redacted_json FROM audit_events WHERE swarm_id = ?", (sid,)
                ).fetchall()
            )
        surfaces = (
            ("sqlite.audit_events", sql_blob),
            ("GET /swarms/<id>", json.dumps(detail)),
            ("GET /swarms/<id>/raw", json.dumps(raw)),
            ("GET /activity", json.dumps(activity)),
        )
        for surface_name, blob in surfaces:
            for needle in needles:
                self.assertNotIn(needle, blob, f"leaked {needle!r} in {surface_name}")

    def _fire_path(
        self,
        path: str,
        sid: str,
        member: str,
        sa: str,
        cs: str,
        *,
        model: str,
        provider: str,
        effort: str,
    ) -> None:
        self.spawn(sa, cs, parent=LEAD, goal=f"{marker(sid, member)} Work")
        if path == "request":
            self.ctx.fire(
                "pre_api_request",
                **pre_api_request_payload(
                    session_id=cs,
                    task_id=sa,
                    model=model,
                    provider=provider,
                    body={"reasoning_effort": effort},
                ),
            )
            return
        if path == "sync":
            self.ctx.fire(
                "post_tool_call",
                **post_tool_call_payload(
                    session_id=LEAD,
                    conversation_id=LEAD_CONV,
                    tool_name="delegate_task",
                    args={"tasks": [{"goal": f"{marker(sid, member)} Work"}]},
                    result=json.dumps(
                        {
                            "delegation_id": f"d-{sa}",
                            "results": [
                                {
                                    "task_index": 0,
                                    "subagent_id": sa,
                                    "status": "completed",
                                    "model": model,
                                    "route": {
                                        "provider": provider,
                                        "model": model,
                                        "reasoning_effort": effort,
                                    },
                                }
                            ],
                        }
                    ),
                ),
            )
            return
        self.ctx.fire(
            "post_tool_call",
            **post_tool_call_payload(
                session_id=LEAD,
                conversation_id=LEAD_CONV,
                tool_name="delegate_task",
                args={"action": "list"},
                result=json.dumps(
                    {
                        "action": "list",
                        "count": 1,
                        "subagents": [
                            {
                                "subagent_id": sa,
                                "model": model,
                                "provider": provider,
                                "reasoning_effort": effort,
                                "status": "running",
                            }
                        ],
                    }
                ),
            ),
        )

    def test_unsafe_model_provider_and_effort_dropped_across_request_sync_and_list_paths(self) -> None:
        # 3 paths x (6 unsafe + 1 over-length) x 3 fields = 63 Runs.
        sid = self._start_many(64)
        idx = 0
        expected: dict[str, tuple[str | None, str | None, str | None]] = {}
        for path in ("request", "sync", "list"):
            for _, bad in (*self.UNSAFE_STRINGS, ("overlen", "x" * 201)):
                idx += 1
                m_name = f"wk-{idx}"
                self._fire_path(
                    path, sid, m_name, f"sa-{idx}", f"cs-{idx}", model=bad, provider="example", effort="high"
                )
                expected[m_name] = (None, None, None)
            for _, bad in (*self.UNSAFE_STRINGS, ("overlen", "p" * 65)):
                idx += 1
                m_name = f"wk-{idx}"
                self._fire_path(
                    path,
                    sid,
                    m_name,
                    f"sa-{idx}",
                    f"cs-{idx}",
                    model="example/model-deep-2",
                    provider=bad,
                    effort="high",
                )
                expected[m_name] = ("example/model-deep-2", None, "high")
            for _, bad in (*self.UNSAFE_STRINGS, ("overlen", "e" * 17)):
                idx += 1
                m_name = f"wk-{idx}"
                self._fire_path(
                    path,
                    sid,
                    m_name,
                    f"sa-{idx}",
                    f"cs-{idx}",
                    model="model-general-3-high",
                    provider="example",
                    effort=bad,
                )
                expected[m_name] = ("model-general-3-high", "example", None)

        detail, _, _ = self._api_surfaces(sid)
        actual = {r["member"]: (r["model"], r["provider"], r["reasoning_effort"]) for r in detail["runs"]}
        self.assertEqual(actual, expected)
        self._assert_no_unsafe_leaks(
            sid,
            ("host.invalid", "fake-token-123", "api_key=secret", "bad\\nval", "bad\\u0000val"),
        )

    def test_preexisting_unsafe_audit_rows_are_filtered_from_detail_raw_and_activity(self) -> None:
        sid = self._start_many(2)
        self.spawn("sa-1", "cs-1", parent=LEAD, goal=f"{marker(sid, 'wk-1')} Work")
        self.spawn("sa-2", "cs-2", parent=LEAD, goal=f"{marker(sid, 'wk-2')} Work")
        runs = _detail(self.db_path, sid, self.ctx.clock)["runs"]
        run1_id, run2_id = int(runs[0]["id"]), int(runs[1]["id"])
        now = int(self.ctx.clock())
        with closing(sqlite3.connect(self.db_path)) as conn:
            conn.execute(
                "INSERT INTO audit_events (swarm_id, at, actor, action, detail_redacted_json) "
                "VALUES (?, ?, ?, ?, ?)",
                (
                    sid,
                    now,
                    "wk-1",
                    RUN_MODEL_ACTION,
                    json.dumps(
                        {
                            "run_id": run1_id,
                            "subagent_id": "sa-1",
                            "model": "https://host.invalid/v1?k=1",
                            "provider": "example",
                            "reasoning_effort": "high",
                        }
                    ),
                ),
            )
            conn.execute(
                "INSERT INTO audit_events (swarm_id, at, actor, action, detail_redacted_json) "
                "VALUES (?, ?, ?, ?, ?)",
                (
                    sid,
                    now,
                    "wk-2",
                    RUN_REQUEST_MODEL_ACTION,
                    json.dumps(
                        {
                            "run_id": run2_id,
                            "subagent_id": "sa-2",
                            "model": "example/model-deep-2",
                            "provider": "Bearer fake-token-123",
                            "reasoning_effort": "api_key=secret",
                        }
                    ),
                ),
            )
            conn.commit()

        detail, raw, activity = self._api_surfaces(sid)
        by_member = {r["member"]: (r["model"], r["provider"], r["reasoning_effort"]) for r in detail["runs"]}
        self.assertEqual(
            by_member, {"wk-1": (None, None, None), "wk-2": ("example/model-deep-2", None, None)}
        )
        for surface_name, payload in (("detail", detail), ("raw", raw), ("activity", activity)):
            blob = json.dumps(payload)
            for needle in ("host.invalid", "fake-token-123", "api_key=secret"):
                self.assertNotIn(needle, blob, f"pre-existing unsafe {needle!r} leaked via {surface_name}")

    def test_ordinary_and_max_length_identifiers_preserved_verbatim(self) -> None:
        long_ordinary = "example/model-long-name-with-many-parts-20261213-extended-thinking-xhigh"
        cases: tuple[tuple[str, str, str, str], ...] = (
            ("request", "example/model-deep-2", "example", "high"),
            ("request", "model-general-3-high", "local", "xhigh"),
            ("request", long_ordinary, "example-1.0_a", "medium"),
            ("sync", "example/model-deep-2", "example", "high"),
            ("sync", long_ordinary, "example", "low"),
            ("sync", "ollama/qwen3:32b@2026+v1.2", "local", "none"),
            ("list", "model-general-3-high", "example", "high"),
            ("request", "m" * 200, "p" * 64, "e" * 16),
        )
        sid = self._start_many(len(cases))
        expected: dict[str, tuple[str, str, str]] = {}
        for idx, (path, model, provider, effort) in enumerate(cases, start=1):
            member = f"wk-{idx}"
            self._fire_path(
                path, sid, member, f"sa-{idx}", f"cs-{idx}", model=model, provider=provider, effort=effort
            )
            expected[member] = (model, provider, effort)

        detail, _, _ = self._api_surfaces(sid)
        actual = {r["member"]: (r["model"], r["provider"], r["reasoning_effort"]) for r in detail["runs"]}
        self.assertEqual(actual, expected)


class TestShortDirectOptionalWrites(HookTestCase):
    """Short direct optional writes with zero threads, busy skip counter, and no DB creation."""

    def _list_call(
        self, ctx: FakePluginContext, subagent_id: str, model: str, *, lead: str = LEAD
    ) -> list[Any]:
        return ctx.fire(
            "post_tool_call",
            **post_tool_call_payload(
                session_id=lead,
                conversation_id=LEAD_CONV,
                tool_name="delegate_task",
                args={"action": "list"},
                result=json.dumps(
                    {
                        "action": "list",
                        "count": 1,
                        "subagents": [{"subagent_id": subagent_id, "model": model, "status": "running"}],
                    }
                ),
            ),
        )

    def test_background_writer_deleted_and_missing_or_empty_db_starts_no_thread_or_policy(self) -> None:
        for removed in (
            "flush_metadata_writes",
            "metadata_writes_dropped",
            "_MetadataWriter",
            "_METADATA_WRITER",
            "_enqueue_list_model_reports",
        ):
            self.assertFalse(
                hasattr(hooks, removed), f"background writer remnant hooks.{removed} still exists"
            )
        _optional_writes_skipped(self)

        def fail_policy(_: Path) -> None:
            raise AssertionError("journal_policy must not run on optional writes")

        # (1) Missing DB: zero files/dirs created, zero policy calls, zero threads.
        inert_dir = self.root / "inert-profile"
        fresh_ctx = FakePluginContext(db_path=inert_dir / "swarm.db", journal_policy=fail_policy)
        threads_before = {t.ident for t in threading.enumerate()}
        with mock.patch.object(threading, "Thread", side_effect=AssertionError("thread started")):
            register(fresh_ctx)
            self.assertEqual(
                fresh_ctx.fire("pre_api_request", **pre_api_request_payload(session_id="no-db-child")),
                [None],
            )
            self.assertEqual(self._list_call(fresh_ctx, "sa-x", "model-fast-1"), [None])
        self.assertEqual({t.ident for t in threading.enumerate()}, threads_before)
        self.assertFalse(inert_dir.exists())

        # (2) Empty 0-byte DB file: stays 0 bytes, zero policy calls, zero threads.
        empty_dir = self.root / "empty-profile"
        empty_dir.mkdir(parents=True, exist_ok=True)
        empty_db = empty_dir / "swarm.db"
        empty_db.write_bytes(b"")
        empty_ctx = FakePluginContext(db_path=empty_db, journal_policy=fail_policy)
        with mock.patch.object(threading, "Thread", side_effect=AssertionError("thread started")):
            register(empty_ctx)
            self.assertEqual(self._list_call(empty_ctx, "sa-empty", "model-fast-1"), [None])
        self.assertEqual({t.ident for t in threading.enumerate()}, threads_before)
        self.assertEqual(empty_db.stat().st_size, 0)

        # (3) Armed pre_api_request on 0-byte or deleted DB: no DDL, policy, or thread.
        vanished_db = self.root / "vanished-profile" / "swarm.db"
        vanished_ctx = FakePluginContext(db_path=vanished_db)
        register(vanished_ctx)
        started = vanished_ctx.call_as_lead(
            "swarm_admin",
            {
                "action": "start",
                "title": "Vanished",
                "members": [
                    {"name": "impl-1", "role": "worker"},
                    {"name": "impl-2", "role": "worker"},
                ],
            },
            session_id=LEAD,
            conversation_id=LEAD_CONV,
        )
        self.assertTrue(started["ok"], started)
        v_sid = str(started["swarm_id"])
        self.spawn("sa-e", "cs-e", parent=LEAD, goal=f"{marker(v_sid, 'impl-1')} Work", ctx=vanished_ctx)
        self.spawn("sa-m", "cs-m", parent=LEAD, goal=f"{marker(v_sid, 'impl-2')} Work", ctx=vanished_ctx)
        vanished_ctx.journal_policy = fail_policy
        for suffix in ("", "-wal", "-shm"):
            sidecar = Path(f"{vanished_db}{suffix}")
            if sidecar.exists():
                sidecar.unlink()
        vanished_db.write_bytes(b"")

        with mock.patch.object(threading, "Thread", side_effect=AssertionError("thread started")):
            self.assertEqual(
                vanished_ctx.fire(
                    "pre_api_request",
                    **pre_api_request_payload(session_id="cs-e", task_id="sa-e", model="model-fast-1"),
                ),
                [None],
            )
            self.assertEqual(vanished_db.stat().st_size, 0)
            vanished_db.unlink()
            self.assertEqual(
                vanished_ctx.fire(
                    "pre_api_request",
                    **pre_api_request_payload(session_id="cs-m", task_id="sa-m", model="model-fast-1"),
                ),
                [None],
            )
            self.assertFalse(vanished_db.exists())
        self.assertEqual({t.ident for t in threading.enumerate()}, threads_before)

    def test_held_write_lock_skips_optional_writes_shortly_without_threads_and_recovers(self) -> None:
        sid = self.start_swarm()
        self.spawn("sa-1", "cs-1", parent=LEAD, goal=f"{marker(sid, 'impl-1')} Work 1")
        self.spawn("sa-2", "cs-2", parent=LEAD, goal=f"{marker(sid, 'rev-1')} Work 2")

        skipped_fn = getattr(hooks, "optional_writes_skipped", None)
        skipped_before = int(skipped_fn()) if callable(skipped_fn) else None

        with _hold_begin_immediate(self.db_path, max_hold_s=0.6) as (release, released):
            threads_during = {t.ident for t in threading.enumerate()}
            with mock.patch.object(threading, "Thread", side_effect=AssertionError("thread started")):
                t0 = time.monotonic()
                pre_res = self.ctx.fire(
                    "pre_api_request",
                    **pre_api_request_payload(
                        session_id="cs-1",
                        task_id="sa-1",
                        model="model-fast-1",
                        provider="example",
                        body={"reasoning_effort": "high"},
                    ),
                )
                elapsed_pre_ms = (time.monotonic() - t0) * 1000.0
                held_after_pre = not released.is_set()

                t1 = time.monotonic()
                list_res = self._list_call(self.ctx, "sa-2", "example/model-deep-2")
                elapsed_list_ms = (time.monotonic() - t1) * 1000.0
                held_after_list = not released.is_set()
            self.assertEqual({t.ident for t in threading.enumerate()}, threads_during)
            release.set()

        self.assertEqual((pre_res, list_res), ([None], [None]))
        self.assertLess(elapsed_pre_ms, 200.0, f"pre_api_request blocked {elapsed_pre_ms:.1f} ms")
        self.assertTrue(held_after_pre, "BEGIN IMMEDIATE expired before pre_api_request returned")
        self.assertLess(
            elapsed_list_ms, 200.0, f"list-report post_tool_call blocked {elapsed_list_ms:.1f} ms"
        )
        self.assertTrue(held_after_list, "BEGIN IMMEDIATE expired before list-report post_tool_call returned")

        skipped_after = _optional_writes_skipped(self)
        self.assertIsNotNone(skipped_before)
        assert skipped_before is not None
        self.assertEqual(skipped_after - skipped_before, 2)
        self.assertEqual(_sql_audit_rows(self.db_path, sid, RUN_REQUEST_MODEL_ACTION), [])
        self.assertEqual(_sql_audit_rows(self.db_path, sid, RUN_MODEL_ACTION), [])

        # After lock release: new Run pre_api_request and list report write synchronously with zero threads.
        self.ctx.fire(
            "subagent_stop", **subagent_stop_payload(parent_session_id=LEAD, child_session_id="cs-1")
        )
        threads_after = {t.ident for t in threading.enumerate()}
        with mock.patch.object(threading, "Thread", side_effect=AssertionError("thread started")):
            self.spawn("sa-3", "cs-3", parent=LEAD, goal=f"{marker(sid, 'impl-1')} Work 3")
            self.assertEqual(
                self.ctx.fire(
                    "pre_api_request",
                    **pre_api_request_payload(
                        session_id="cs-3",
                        task_id="sa-3",
                        model="model-after-lock",
                        provider="example",
                        body={"reasoning_effort": "medium"},
                    ),
                ),
                [None],
            )
            req_rows = _sql_audit_rows(self.db_path, sid, RUN_REQUEST_MODEL_ACTION)
            self.assertEqual(len(req_rows), 1, req_rows)
            self.assertEqual(
                (req_rows[0]["detail"]["subagent_id"], req_rows[0]["detail"]["model"]),
                ("sa-3", "model-after-lock"),
            )
            run_sa3 = next(
                r for r in _detail(self.db_path, sid, self.ctx.clock)["runs"] if r["subagent_id"] == "sa-3"
            )
            self.assertEqual(
                (run_sa3["model"], run_sa3["provider"], run_sa3["reasoning_effort"]),
                ("model-after-lock", "example", "medium"),
            )

            self.assertEqual(self._list_call(self.ctx, "sa-2", "list-after-lock"), [None])
            rep_rows = _sql_audit_rows(self.db_path, sid, RUN_MODEL_ACTION)
            self.assertEqual(len(rep_rows), 1, rep_rows)
            self.assertEqual(
                (rep_rows[0]["detail"]["subagent_id"], rep_rows[0]["detail"]["model"]),
                ("sa-2", "list-after-lock"),
            )
            run_sa2 = next(
                r for r in _detail(self.db_path, sid, self.ctx.clock)["runs"] if r["subagent_id"] == "sa-2"
            )
            self.assertEqual(
                (run_sa2["model"], run_sa2["provider"], run_sa2["reasoning_effort"]),
                ("list-after-lock", None, None),
            )
        self.assertEqual({t.ident for t in threading.enumerate()}, threads_after)
        self.assertEqual(_optional_writes_skipped(self), skipped_after)

    def test_delete_mode_held_locks_skip_shortly_without_threads_or_journal_policy(self) -> None:
        delete_db = self.root / "delete-mode" / "swarm.db"
        del_ctx = FakePluginContext(db_path=delete_db, journal_policy=keep_journal_mode)
        register(del_ctx)
        started = del_ctx.call_as_lead(
            "swarm_admin",
            {
                "action": "start",
                "title": "Delete Mode Short Wait",
                "members": [{"name": f"wk-{i}", "role": "worker"} for i in range(1, 6)],
            },
            session_id=LEAD,
            conversation_id=LEAD_CONV,
        )
        self.assertTrue(started["ok"], started)
        sid = str(started["swarm_id"])
        for i in range(1, 6):
            self.spawn(
                f"sa-{i}", f"cs-{i}", parent=LEAD, goal=f"{marker(sid, f'wk-{i}')} Work {i}", ctx=del_ctx
            )
        self.assertEqual(on_disk_journal_mode(delete_db), "delete")

        def fail_policy(_: Path) -> None:
            raise AssertionError("journal_policy must not run on optional writes")

        del_ctx.journal_policy = fail_policy

        lock_cases: tuple[tuple[Literal["IMMEDIATE", "EXCLUSIVE"], int, int], ...] = (
            ("IMMEDIATE", 1, 2),
            ("EXCLUSIVE", 3, 4),
        )
        for mode, req_i, list_i in lock_cases:
            with self.subTest(lock_mode=mode):
                skipped_fn = getattr(hooks, "optional_writes_skipped", None)
                skipped_before = int(skipped_fn()) if callable(skipped_fn) else None
                with _hold_begin_immediate(delete_db, max_hold_s=0.6, lock_mode=mode) as (release, released):
                    threads_during = {t.ident for t in threading.enumerate()}
                    with mock.patch.object(threading, "Thread", side_effect=AssertionError("thread started")):
                        t0 = time.monotonic()
                        pre_res = del_ctx.fire(
                            "pre_api_request",
                            **pre_api_request_payload(
                                session_id=f"cs-{req_i}",
                                task_id=f"sa-{req_i}",
                                model=f"delete-req-{req_i}",
                                provider="example",
                                body={"reasoning_effort": "high"},
                            ),
                        )
                        elapsed_pre_ms = (time.monotonic() - t0) * 1000.0
                        held_after_pre = not released.is_set()

                        t1 = time.monotonic()
                        list_res = self._list_call(del_ctx, f"sa-{list_i}", f"delete-list-{list_i}")
                        elapsed_list_ms = (time.monotonic() - t1) * 1000.0
                        held_after_list = not released.is_set()
                    self.assertEqual({t.ident for t in threading.enumerate()}, threads_during)
                    release.set()

                self.assertEqual((pre_res, list_res), ([None], [None]))
                self.assertLess(
                    elapsed_pre_ms, 200.0, f"DELETE {mode} pre_api_request took {elapsed_pre_ms:.1f} ms"
                )
                self.assertTrue(held_after_pre)
                self.assertLess(elapsed_list_ms, 200.0, f"DELETE {mode} list took {elapsed_list_ms:.1f} ms")
                self.assertTrue(held_after_list)
                skipped_after = _optional_writes_skipped(self)
                self.assertIsNotNone(skipped_before)
                assert skipped_before is not None
                self.assertEqual(skipped_after - skipped_before, 2)
                self.assertEqual(_sql_audit_rows(delete_db, sid, RUN_REQUEST_MODEL_ACTION), [])
                self.assertEqual(_sql_audit_rows(delete_db, sid, RUN_MODEL_ACTION), [])

        threads_after = {t.ident for t in threading.enumerate()}
        with mock.patch.object(threading, "Thread", side_effect=AssertionError("thread started")):
            self.assertEqual(
                del_ctx.fire(
                    "pre_api_request",
                    **pre_api_request_payload(
                        session_id="cs-5",
                        task_id="sa-5",
                        model="delete-req-ok",
                        provider="example",
                        body={"reasoning_effort": "high"},
                    ),
                ),
                [None],
            )
            self.assertEqual(self._list_call(del_ctx, "sa-4", "delete-list-ok"), [None])
        self.assertEqual({t.ident for t in threading.enumerate()}, threads_after)
        self.assertEqual(on_disk_journal_mode(delete_db), "delete")
        runs = {
            r["member"]: (r["model"], r["provider"], r["reasoning_effort"])
            for r in _detail(delete_db, sid, del_ctx.clock)["runs"]
        }
        self.assertEqual(runs["wk-5"], ("delete-req-ok", "example", "high"))
        self.assertEqual(runs["wk-4"], ("delete-list-ok", None, None))


class TestLateListReportBinding(HookTestCase):
    """R5 Review Probe C: action='list' binds synchronously to D1 and never poisons a continued D2."""

    def _run_listed_continue(
        self,
        ctx: FakePluginContext,
        sid: str,
        member: str,
        sa: str,
        cs: str,
        *,
        d2_effort: str | None,
        delegation_id: str,
    ) -> None:
        goal = f"{marker(sid, member)} Work"
        self.spawn(sa, cs, parent="lead-b", goal=goal, ctx=ctx)
        ctx.fire(
            "pre_api_request",
            **pre_api_request_payload(
                session_id=cs,
                task_id=sa,
                model="deep-m-xhigh",
                provider="example",
                body={"reasoning_effort": "high"},
            ),
        )
        ctx.fire(
            "post_tool_call",
            **post_tool_call_payload(
                session_id="lead-b",
                conversation_id="conv-b",
                tool_name="delegate_task",
                args={"action": "list"},
                result=json.dumps(
                    {
                        "action": "list",
                        "count": 1,
                        "subagents": [{"subagent_id": sa, "model": "deep-m-xhigh", "status": "running"}],
                    }
                ),
            ),
        )
        ctx.fire(
            "subagent_stop",
            **subagent_stop_payload(
                parent_session_id="lead-b", child_session_id=cs, child_status="completed"
            ),
        )
        self.spawn(sa, cs, parent="lead-b", goal=goal, ctx=ctx)
        ctx.fire(
            "post_tool_call",
            **post_tool_call_payload(
                session_id="lead-b",
                conversation_id="conv-b",
                tool_name="delegate_task",
                args={"action": "continue", "subagent_id": sa, "message": "part 2"},
                result=_background(delegation_id, [sa]),
            ),
        )
        if d2_effort is not None:
            ctx.fire(
                "pre_api_request",
                **pre_api_request_payload(
                    session_id=cs,
                    task_id=sa,
                    model="deep-m-xhigh",
                    provider="example",
                    body={"reasoning_effort": d2_effort},
                ),
            )
            d2_status = "completed"
        else:
            d2_status = "interrupted"
        ctx.fire(
            "subagent_stop",
            **subagent_stop_payload(parent_session_id="lead-b", child_session_id=cs, child_status=d2_status),
        )

    def test_list_report_binds_synchronously_to_d1_and_never_poisons_continued_d2(self) -> None:
        db_a = self.root / "storage-a" / "swarm.db"
        db_b = self.root / "storage-b" / "swarm.db"
        ctx_a = FakePluginContext(db_path=db_a, profile_name="storage-a")
        ctx_b = FakePluginContext(db_path=db_b, profile_name="storage-b")
        register(ctx_a)
        register(ctx_b)

        started_a = ctx_a.call_as_lead(
            "swarm_admin",
            {
                "action": "start",
                "title": "Locked Storage A",
                "members": [{"name": "impl-1", "role": "worker"}],
            },
            session_id="lead-a",
            conversation_id="conv-a",
        )
        self.assertTrue(started_a["ok"], started_a)
        sid_a = str(started_a["swarm_id"])
        self.spawn("sa-a", "cs-a", parent="lead-a", goal=f"{marker(sid_a, 'impl-1')} Hold A", ctx=ctx_a)

        started_b = ctx_b.call_as_lead(
            "swarm_admin",
            {
                "action": "start",
                "title": "Unlocked Storage B",
                "members": [
                    {"name": "impl-1", "role": "worker"},
                    {"name": "impl-2", "role": "worker"},
                ],
            },
            session_id="lead-b",
            conversation_id="conv-b",
        )
        self.assertTrue(started_b["ok"], started_b)
        sid_b = str(started_b["swarm_id"])

        with _hold_begin_immediate(db_a, max_hold_s=1.5) as (release, _):
            # Fire an optional write on locked storage A: on ab8974f the shared writer parks here,
            # while on Fix Round 5 storage A skips in ~50 ms and storage B writes synchronously.
            ctx_a.fire(
                "pre_api_request",
                **pre_api_request_payload(
                    session_id="cs-a", task_id="sa-a", model="model-a", provider="example"
                ),
            )
            # Sub-case 1: D1 listed -> stopped -> continued D2 interrupted with NO API request.
            self._run_listed_continue(
                ctx_b, sid_b, "impl-1", "sa-1", "cs-1", d2_effort=None, delegation_id="d-cont-1"
            )
            # Sub-case 2: D1 listed -> stopped -> continued D2 sends pre_api_request with effort="low".
            self._run_listed_continue(
                ctx_b, sid_b, "impl-2", "sa-2", "cs-2", d2_effort="low", delegation_id="d-cont-2"
            )
            release.set()

        detail_b = _detail(db_b, sid_b, ctx_b.clock)
        impl1_runs = [r for r in detail_b["runs"] if r["member"] == "impl-1"]
        impl2_runs = [r for r in detail_b["runs"] if r["member"] == "impl-2"]
        self.assertEqual((len(impl1_runs), len(impl2_runs)), (2, 2))
        d1_1, d2_1 = impl1_runs
        d1_2, d2_2 = impl2_runs
        d1_1_id, d2_1_id = int(d1_1["id"]), int(d2_1["id"])
        d1_2_id, d2_2_id = int(d1_2["id"]), int(d2_2["id"])

        run_model_rows = _sql_audit_rows(db_b, sid_b, RUN_MODEL_ACTION)
        run_model_ids = [int(row["detail"]["run_id"]) for row in run_model_rows]
        self.assertEqual(run_model_ids, [d1_1_id, d1_2_id], run_model_rows)
        self.assertNotIn(d2_1_id, run_model_ids)
        self.assertNotIn(d2_2_id, run_model_ids)

        self.assertEqual(
            (d1_1["model"], d1_1["provider"], d1_1["reasoning_effort"]), ("deep-m-xhigh", None, None)
        )
        self.assertEqual((d2_1["model"], d2_1["provider"], d2_1["reasoning_effort"]), (None, None, None))
        self.assertEqual(d2_1["end_status"], "interrupted")

        self.assertEqual(
            (d1_2["model"], d1_2["provider"], d1_2["reasoning_effort"]), ("deep-m-xhigh", None, None)
        )
        self.assertEqual(
            (d2_2["model"], d2_2["provider"], d2_2["reasoning_effort"]), ("deep-m-xhigh", "example", "low")
        )


class TestOverBudgetAuditPreservesRoute(HookTestCase):
    """Clipping an over-budget dispatch audit detail must never erase a saved Run route."""

    def test_over_budget_dispatch_audit_preserves_settled_route_while_explicit_none_clears(self) -> None:
        self.ctx.config = _routes_cfg(
            _opt(FOUR_BYTE_ROUTE, "example/model-deep-2"),
            _opt(FOUR_BYTE_ROUTE_ALT, "model-fast-1"),
            _opt("deep", "example/model-deep-2"),
        )
        started = self.ctx.call_as_lead(
            "swarm_admin",
            {
                "action": "start",
                "title": "Long ID Audit Clip",
                "members": [
                    {"name": "impl-1", "role": "worker", "option": FOUR_BYTE_ROUTE},
                    {"name": "impl-2", "role": "worker", "option": "deep"},
                    {"name": "impl-3", "role": "worker", "option": FOUR_BYTE_ROUTE},
                ],
            },
            session_id=LEAD,
            conversation_id=LEAD_CONV,
        )
        self.assertTrue(started["ok"], started)
        sid = str(started["swarm_id"])

        # Triage Section D: 3,900-char subagent_id + 64-char 4-byte UTF-8 route.
        goal1 = f"{marker(sid, 'impl-1')} Work"
        final_args1, _ = self.ctx.apply_tool_request(
            "delegate_task",
            {"tasks": [{"goal": goal1}]},
            session_id=LEAD,
            conversation_id=LEAD_CONV,
            task_id="lead-turn-1",
        )
        self.assertEqual(final_args1["tasks"][0]["option"], FOUR_BYTE_ROUTE)
        self.spawn(LONG_SUBAGENT_ID, "cs-long", parent=LEAD, goal=goal1)

        # Before acknowledgement: Run holds 64-char route and run_start carries route_settled=True.
        self.assertEqual(_sql_run_options(self.db_path, sid, "impl-1"), [FOUR_BYTE_ROUTE])
        starts = _sql_audit_rows(self.db_path, sid, "run_start")
        self.assertTrue(starts[0]["detail"].get("route_settled") is True, starts[0])

        # Acknowledgement clips "option" from over-budget audit detail yet preserves Run route.
        self.ctx.fire(
            "post_tool_call",
            **post_tool_call_payload(
                session_id=LEAD,
                conversation_id=LEAD_CONV,
                tool_name="delegate_task",
                args=final_args1,
                result=_background("deleg_long", [LONG_SUBAGENT_ID]),
            ),
        )
        dispatch_events = [
            row["detail"]
            for row in _sql_audit_rows(self.db_path, sid, MEMBER_DISPATCH_ACTION)
            if row["detail"].get("member") == "impl-1"
        ]
        self.assertEqual(
            dispatch_events,
            [{"member": "impl-1", "subagent_id": LONG_SUBAGENT_ID, "delegation_id": "deleg_long"}],
        )
        self.assertEqual(_sql_run_options(self.db_path, sid, "impl-1"), [FOUR_BYTE_ROUTE])
        run1 = next(r for r in _detail(self.db_path, sid, self.ctx.clock)["runs"] if r["member"] == "impl-1")
        self.assertEqual((run1["requested_option"], run1["route_settled"]), (FOUR_BYTE_ROUTE, True))

        # Over-budget final option override updates the Run even when clipped from the audit event.
        long_id_override = "u" * 3900
        goal3 = f"{marker(sid, 'impl-3')} Work"
        self.ctx.apply_tool_request(
            "delegate_task",
            {"tasks": [{"goal": goal3}]},
            session_id=LEAD,
            conversation_id=LEAD_CONV,
            task_id="lead-turn-3",
        )
        self.spawn(long_id_override, "cs-override", parent=LEAD, goal=goal3)
        self.assertEqual(_sql_run_options(self.db_path, sid, "impl-3"), [FOUR_BYTE_ROUTE])
        self.ctx.fire(
            "post_tool_call",
            **post_tool_call_payload(
                session_id=LEAD,
                conversation_id=LEAD_CONV,
                tool_name="delegate_task",
                args={"tasks": [{"goal": goal3, "option": FOUR_BYTE_ROUTE_ALT}]},
                result=_background("deleg_override", [long_id_override]),
            ),
        )
        self.assertEqual(_sql_run_options(self.db_path, sid, "impl-3"), [FOUR_BYTE_ROUTE_ALT])

        # Explicit no-route (option absent) still clears a settled provisional route.
        long_id_clear = "t" * 3900
        goal2 = f"{marker(sid, 'impl-2')} Work"
        self.ctx.apply_tool_request(
            "delegate_task",
            {"tasks": [{"goal": goal2}]},
            session_id=LEAD,
            conversation_id=LEAD_CONV,
            task_id="lead-turn-2",
        )
        self.spawn(long_id_clear, "cs-clear", parent=LEAD, goal=goal2)
        self.assertEqual(_sql_run_options(self.db_path, sid, "impl-2"), ["deep"])
        self.ctx.fire(
            "post_tool_call",
            **post_tool_call_payload(
                session_id=LEAD,
                conversation_id=LEAD_CONV,
                tool_name="delegate_task",
                args={"tasks": [{"goal": goal2}]},
                result=_background("deleg_clear", [long_id_clear]),
            ),
        )
        self.assertEqual(_sql_run_options(self.db_path, sid, "impl-2"), [None])
        run2 = next(r for r in _detail(self.db_path, sid, self.ctx.clock)["runs"] if r["member"] == "impl-2")
        self.assertEqual((run2["requested_option"], run2["route_settled"]), (None, True))


if __name__ == "__main__":
    unittest.main()
