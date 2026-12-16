"""Hook and middleware tests for early route binding and reported Run model persistence."""

from __future__ import annotations

import json
import sqlite3
import unittest
from typing import Any
from unittest import mock

from swarm_board import register
from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core import MEMBER_DISPATCH_ACTION, MemberDispatch
from swarm_board.hermes.tools import marker
from tests.hermes.fake_ctx import (
    FakePluginContext,
    post_tool_call_payload,
    pre_api_request_payload,
    pre_llm_call_payload,
    subagent_start_payload,
    subagent_stop_payload,
)
from tests.hermes.test_hooks import HookTestCase, _background


def _opt(
    name: str,
    model: str,
    *,
    provider: str = "openrouter",
    effort: str | None = None,
) -> dict[str, Any]:
    entry: dict[str, Any] = {
        "name": name,
        "model": model,
        "description": f"{name} route",
        "provider": provider,
    }
    if effort is not None:
        entry["reasoning_effort"] = effort
    return entry


def _mmap(options: list[dict[str, Any]], default: str | None = None) -> dict[str, Any]:
    settings: dict[str, Any] = {"options": options, **({"default": default} if default else {})}
    return {"backend": "model_map", "backends": {"model_map": settings}}


MM = _mmap(
    [
        _opt("general", "lead-m", effort="medium"),
        _opt("fast", "cheap-m", effort="low"),
        _opt("deep", "deep-m", effort="high"),
        _opt("research", "gpt-6.3-astra", effort="high"),
    ],
    default="general",
)


class TestRouteAndModelHooks(HookTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.lead = f"lead-rm-{self._testMethodName}"
        self.ctx.fire("pre_llm_call", **{**pre_llm_call_payload(session_id=self.lead), "model": "lead-m"})
        started = self.ctx.call_as_lead(
            "swarm_admin",
            {
                "action": "start",
                "title": "Route and Model",
                "members": [
                    {"name": "impl-1", "role": "worker", "option": "fast"},
                    {"name": "impl-2", "role": "worker", "option": "deep"},
                    {"name": "impl-3", "role": "worker"},
                    {"name": "impl-4", "role": "worker", "option": "research"},
                ],
            },
            session_id=self.lead,
            conversation_id=self.lead,
        )
        self.assertTrue(started["ok"], started)
        self.sid = str(started["swarm_id"])
        self._set_mode("routes", MM)

    def _set_mode(self, mode: str, delegation: dict[str, Any], *, model: str = "lead-m") -> None:
        self.ctx.config = {"model": {"default": model, "provider": "openrouter"}, "delegation": delegation}
        self.ctx.set_setting("member_models", mode)

    def _goal(self, member: str) -> str:
        return f"{marker(self.sid, member)} Work for {member}"

    def _task(self, member: str, *opt: Any) -> dict[str, Any]:
        task: dict[str, Any] = {"goal": self._goal(member)}
        if opt:
            task["option"] = opt[0]
        return task

    def _apply(self, tasks: list[dict[str, Any]]) -> tuple[dict[str, Any], list[dict[str, str]]]:
        return self.ctx.apply_tool_request(
            "delegate_task",
            {"tasks": tasks},
            session_id=self.lead,
            conversation_id=self.lead,
            task_id="lead-turn-uuid",
        )

    def _post_del(self, args: Any, result: Any) -> None:
        self.ctx.fire(
            "post_tool_call",
            **post_tool_call_payload(
                session_id=self.lead,
                conversation_id=self.lead,
                tool_name="delegate_task",
                args=args,
                result=result,
            ),
        )

    def _stop(self, child_session_id: str) -> None:
        self.ctx.fire(
            "subagent_stop",
            **subagent_stop_payload(parent_session_id=self.lead, child_session_id=child_session_id),
        )

    def _pre_api(self, child_session_id: str, **kwargs: Any) -> list[Any]:
        return self.ctx.fire(
            "pre_api_request", **pre_api_request_payload(session_id=child_session_id, **kwargs)
        )

    def _run_models(self, member: str) -> list[tuple[Any, ...]]:
        return [
            (r["model"], r["provider"], r["reasoning_effort"])
            for r in self._detail()["runs"]
            if r["member"] == member
        ]

    def _detail(self) -> dict[str, Any]:
        api = ApiContext(
            db_path=self.db_path,
            config_reader=self.ctx.swarm_board_config_reader,
            clock=self.ctx.clock,
        )
        resp = dispatch(api, "GET", f"/swarms/{self.sid}", {})
        self.assertEqual(resp.status, 200, resp.body)
        return resp.body

    def _run_options(self, member: str) -> list[str | None]:
        return [r.requested_option for r in self.core().list_member_runs(self.sid, member=member)]

    def test_middleware_settled_route_and_explicit_none_land_at_subagent_start(self) -> None:
        # Middleware rewrites none -> fast (impl-1), keeps already-valid deep unchanged
        # (impl-2), and settles explicit no-route (impl-3). All three are visible at subagent_start
        # BEFORE post_tool_call fires.
        args1, trace1 = self._apply([self._task("impl-1")])
        self.assertEqual((args1["tasks"][0]["option"], len(trace1)), ("fast", 1))
        self.spawn("sa-1", "cs-1", parent=self.lead, goal=args1["tasks"][0]["goal"])
        self.assertEqual(self._run_options("impl-1"), ["fast"])

        args2, trace2 = self._apply([self._task("impl-2", "deep")])
        self.assertEqual(trace2, [])
        self.spawn("sa-2", "cs-2", parent=self.lead, goal=args2["tasks"][0]["goal"])
        self.assertEqual(self._run_options("impl-2"), ["deep"])

        args3, trace3 = self._apply([self._task("impl-3")])
        self.assertEqual(trace3, [])
        self.spawn("sa-3", "cs-3", parent=self.lead, goal=args3["tasks"][0]["goal"])
        self.assertEqual(self._run_options("impl-3"), [None])

        # Without middleware (impl-4 spawns directly), route_settled stays False.
        self.spawn("sa-4", "cs-4", parent=self.lead, goal=self._goal("impl-4"))
        self.assertEqual(self._run_options("impl-4"), [None])

        runs = {r["member"]: (r["requested_option"], r["route_settled"]) for r in self._detail()["runs"]}
        self.assertEqual(
            runs,
            {
                "impl-1": ("fast", True),
                "impl-2": ("deep", True),
                "impl-3": (None, True),
                "impl-4": (None, False),
            },
        )

    def test_post_tool_call_overrides_middleware_route_and_guards_later_dispatch_and_continue(self) -> None:
        # Middleware fast -> subagent_start has fast -> post_tool_call deep replaces it.
        args1, _ = self._apply([self._task("impl-1")])
        self.spawn("sa-1", "cs-1", parent=self.lead, goal=args1["tasks"][0]["goal"])
        self.assertEqual(self._run_options("impl-1"), ["fast"])

        self._post_del({"tasks": [self._task("impl-1", "deep")]}, _background("d-1", ["sa-1"]))
        self.assertEqual(self._run_options("impl-1"), ["deep"])

        # Later dispatches for the same subagent must NOT overwrite the recorded option.
        self._post_del({"tasks": [self._task("impl-1", "general")]}, _background("d-2", ["sa-1"]))
        self.assertEqual(self._run_options("impl-1"), ["deep"])
        self.core().record_member_dispatches(self.sid, [MemberDispatch("impl-1", "sa-1", "d-3", "fast")])
        self.assertEqual(self._run_options("impl-1"), ["deep"])

        # Middleware deep -> final args strip option -> post_tool_call clears Run to None.
        args2, _ = self._apply([self._task("impl-2")])
        self.spawn("sa-2", "cs-2", parent=self.lead, goal=args2["tasks"][0]["goal"])
        self.assertEqual(self._run_options("impl-2"), ["deep"])
        self._post_del({"tasks": [self._task("impl-2")]}, _background("d-strip", ["sa-2"]))
        self.assertEqual(self._run_options("impl-2"), [None])

        # Continue Run on same subagent_id never takes a middleware-settled route.
        self._stop("cs-1")
        self._apply([self._task("impl-1")])
        self.spawn("sa-1", "cs-1", parent=self.lead, goal=self._goal("impl-1"))
        impl1_runs = [r for r in self._detail()["runs"] if r["member"] == "impl-1"]
        self.assertEqual(
            [(r["requested_option"], r["route_settled"]) for r in impl1_runs],
            [("deep", True), (None, False)],
        )

    def test_failed_post_tool_call_and_ambiguous_batch_never_leak_settled_routes(self) -> None:
        self._apply([self._task("impl-1")])
        self._post_del({"tasks": [self._task("impl-1", "fast")]}, json.dumps({"error": "rate limit"}))
        self.spawn("sa-1", "cs-1", parent=self.lead, goal=self._goal("impl-1"))
        run1 = next(r for r in self._detail()["runs"] if r["member"] == "impl-1")
        self.assertEqual((run1["requested_option"], run1["route_settled"]), (None, False))

        self._apply([self._task("impl-2", "fast"), self._task("impl-2", "deep")])
        self.spawn("sa-2", "cs-2", parent=self.lead, goal=self._goal("impl-2"))
        run2 = next(r for r in self._detail()["runs"] if r["member"] == "impl-2")
        self.assertEqual((run2["requested_option"], run2["route_settled"]), (None, False))

    def test_post_tool_call_captures_reported_model_from_sync_results_idempotently(self) -> None:
        for idx, name in enumerate(("impl-1", "impl-2", "impl-3"), start=1):
            self.spawn(f"sa-{idx}", f"cs-{idx}", parent=self.lead, goal=self._goal(name))
            self._stop(f"cs-{idx}")

        sync_args = {
            "tasks": [
                self._task("impl-1", "research"),
                self._task("impl-2"),
                self._task("impl-3", "deep"),
                {"goal": f"{marker(self.sid, 'ghost')} Refused"},
            ]
        }
        sync_result = json.dumps(
            {
                "delegation_id": "deleg_sync",
                "results": [
                    {
                        "task_index": 0,
                        "subagent_id": "sa-1",
                        "status": "completed",
                        "summary": "ok",
                        "model": "gpt-6.3-astra",
                        "route": {
                            "backend": "model_map",
                            "label": "research",
                            "provider": "openrouter",
                            "model": "gpt-6.3-astra",
                            "reasoning_effort": "high",
                            "service_tier": None,
                        },
                    },
                    {
                        "task_index": 1,
                        "subagent_id": "sa-2",
                        "status": "completed",
                        "summary": "ok",
                        "model": "claude-sonnet-4-6",
                    },
                    {
                        "task_index": 2,
                        "subagent_id": "sa-3",
                        "status": "failed",
                        "summary": None,
                        "error": "rate_limit",
                        "route": {
                            "backend": "model_map",
                            "provider": "anthropic",
                            "model": "claude-fallback",
                            "reasoning_effort": "medium",
                            "fallback_activated": True,
                        },
                    },
                    {
                        "task_index": 3,
                        "status": "error",
                        "summary": None,
                        "error": "refused",
                        "route": {"backend": "model_map", "refused": True},
                    },
                ],
            }
        )
        self._post_del(sync_args, sync_result)

        before_dup = self.dump()
        self._post_del(sync_args, sync_result)
        self.assertEqual(self.dump(), before_dup)

        dispatches = {
            e.detail["member"]: e.detail
            for e in self.core().list_audit_events(swarm_id=self.sid, order="asc")
            if e.action == MEMBER_DISPATCH_ACTION
        }
        self.assertEqual(
            dispatches["impl-1"],
            {"member": "impl-1", "subagent_id": "sa-1", "delegation_id": "deleg_sync", "option": "research"},
        )
        self.assertEqual(
            dispatches["impl-2"],
            {"member": "impl-2", "subagent_id": "sa-2", "delegation_id": "deleg_sync"},
        )

        runs = {
            r["member"]: (r["model"], r["provider"], r["reasoning_effort"]) for r in self._detail()["runs"]
        }
        self.assertEqual(
            runs,
            {
                "impl-1": ("gpt-6.3-astra", "openrouter", "high"),
                "impl-2": ("claude-sonnet-4-6", None, None),
                "impl-3": ("claude-fallback", "anthropic", "medium"),
            },
        )

    def test_post_tool_call_captures_reported_model_from_list_and_sync_continue(self) -> None:
        self.spawn("sa-1", "cs-1", parent=self.lead, goal=self._goal("impl-1"))
        self._stop("cs-1")
        self._post_del(
            {"tasks": [self._task("impl-1", "research")]},
            json.dumps(
                {
                    "delegation_id": "d-1",
                    "results": [
                        {
                            "task_index": 0,
                            "subagent_id": "sa-1",
                            "status": "completed",
                            "model": "gpt-6.3-astra",
                            "route": {
                                "backend": "model_map",
                                "provider": "openrouter",
                                "model": "gpt-6.3-astra",
                                "reasoning_effort": "high",
                            },
                        }
                    ],
                }
            ),
        )
        self.spawn("sa-4", "cs-4", parent=self.lead, goal=self._goal("impl-4"))

        # action="list" captures model-only report for running sa-4 AND preserves sa-1 provider/effort.
        list_result = json.dumps(
            {
                "action": "list",
                "count": 2,
                "subagents": [
                    {"subagent_id": "sa-4", "model": "live-listed-model", "status": "running"},
                    {"subagent_id": "sa-1", "model": "gpt-6.3-astra", "status": "completed"},
                ],
            }
        )
        self._post_del({"action": "list"}, list_result)
        before_dup = self.dump()
        self._post_del({"action": "list"}, list_result)
        self.assertEqual(self.dump(), before_dup)

        # Sync continue result (no spawn markers in args) records reported model on the continued Run.
        self.spawn("sa-1", "cs-1", parent=self.lead, goal=self._goal("impl-1"))
        self._stop("cs-1")
        self._post_del(
            {"action": "continue", "subagent_id": "sa-1", "message": "finish"},
            json.dumps(
                {
                    "delegation_id": "deleg_cont",
                    "results": [
                        {
                            "task_index": 0,
                            "subagent_id": "sa-1",
                            "status": "completed",
                            "summary": "done",
                            "model": "claude-opus-4-6",
                            "route": {
                                "backend": "model_map",
                                "provider": "anthropic",
                                "model": "claude-opus-4-6",
                                "reasoning_effort": "medium",
                            },
                        }
                    ],
                }
            ),
        )

        detail_runs = self._detail()["runs"]
        impl1_runs = [
            (r["model"], r["provider"], r["reasoning_effort"]) for r in detail_runs if r["member"] == "impl-1"
        ]
        impl4_run = next(r for r in detail_runs if r["member"] == "impl-4")
        self.assertEqual(
            impl1_runs,
            [("gpt-6.3-astra", "openrouter", "high"), ("claude-opus-4-6", "anthropic", "medium")],
        )
        self.assertEqual(
            (impl4_run["model"], impl4_run["provider"], impl4_run["reasoning_effort"]),
            ("live-listed-model", None, None),
        )

    def test_run_model_bounds_drop_invalid_values_and_accept_max_length(self) -> None:
        for idx, name in enumerate(("impl-1", "impl-2", "impl-3"), start=1):
            self.spawn(f"sa-{idx}", f"cs-{idx}", parent=self.lead, goal=self._goal(name))
            self._stop(f"cs-{idx}")

        max_model, max_provider, max_effort = "m" * 200, "p" * 64, "e" * 16
        sync_args = {
            "tasks": [
                self._task("impl-1", "fast"),
                self._task("impl-2", "fast"),
                self._task("impl-3", "fast"),
            ]
        }
        raw_result = (
            '{"delegation_id": "deleg_bounds", "results": ['
            f'{{"task_index": 0, "subagent_id": "sa-1", "status": "completed", "model": "{max_model}", '
            f'"route": {{"provider": "{max_provider}", "reasoning_effort": "{max_effort}"}}}}, '
            '{"task_index": 1, "subagent_id": "sa-2", "status": "completed", '
            f'"model": "{"x" * 201}", "route": {{"provider": "openrouter", "reasoning_effort": "high"}}}}, '
            '{"task_index": 2, "subagent_id": "sa-3", "status": "completed", '
            '"model": "ok-model", "route": {"provider": "bad\\nprov", "reasoning_effort": "high\\ud800"}}'
            "]}"
        )
        self._post_del(sync_args, json.loads(raw_result))

        runs = {
            r["member"]: (r["model"], r["provider"], r["reasoning_effort"]) for r in self._detail()["runs"]
        }
        self.assertEqual(
            runs,
            {
                "impl-1": (max_model, max_provider, max_effort),
                "impl-2": (None, None, None),
                "impl-3": ("ok-model", None, None),
            },
        )

    def test_main_mode_live_lead_model_recorded_on_first_pre_api_request_and_survives_config_changes(
        self,
    ) -> None:
        # setUp remembered live Lead model "lead-m" via pre_llm_call; config has "configured-lead".
        self._set_mode("main", {}, model="configured-lead")

        # Path 1: middleware settles explicit no-route at subagent_start; model stays None until 1st request.
        args1, _ = self._apply([self._task("impl-1", "fast")])
        self.spawn("sa-1", "cs-1", parent=self.lead, goal=args1["tasks"][0]["goal"])
        self.assertEqual(self._run_models("impl-1"), [(None, None, None)])

        self._pre_api("cs-1", model="lead-m", provider="openrouter", body={"reasoning_effort": "medium"})
        self.assertEqual(self._run_models("impl-1"), [("lead-m", "openrouter", "medium")])
        self._post_del(args1, _background("d-main-1", ["sa-1"]))
        self.assertEqual(self._run_models("impl-1"), [("lead-m", "openrouter", "medium")])

        # Path 2: spawn without prior middleware; provider="auto" normalizes to None.
        self.spawn("sa-2", "cs-2", parent=self.lead, goal=self._goal("impl-2"))
        self._pre_api("cs-2", model="lead-m", provider="auto", body={})
        self._post_del({"tasks": [self._task("impl-2")]}, _background("d-main-2", ["sa-2"]))
        self.assertEqual(self._run_models("impl-2"), [("lead-m", None, None)])

        # Later config changes must not alter either Run's recorded model, and members[] omits configured_*.
        self._set_mode("main", {}, model="later-lead")
        self.assertEqual(self._run_models("impl-1"), [("lead-m", "openrouter", "medium")])
        self.assertEqual(self._run_models("impl-2"), [("lead-m", None, None)])
        for row in self._detail()["members"]:
            for removed in ("configured_model", "configured_provider", "configured_reasoning_effort"):
                self.assertNotIn(removed, row)

    def test_pre_api_request_records_first_request_only_and_ignores_lead_unmapped_and_second_request(
        self,
    ) -> None:
        # Empty tracker: Lead's own request and unmapped non-Swarm child open zero DB connections.
        before_idle = self.dump()
        with mock.patch.object(sqlite3, "connect", side_effect=AssertionError("sqlite opened")):
            self.assertEqual(
                self._pre_api(self.lead, model="lead-m", platform="cli", task_id="lead-turn"),
                [None],
            )
            self.assertEqual(
                self._pre_api("non-swarm-child", model="other-m", task_id="sa-other"),
                [None],
            )
        self.assertEqual(self.dump(), before_idle)

        # Spawn mapped child impl-1: pre-request Run has settled route and no model yet.
        args1, _ = self._apply([self._task("impl-1")])
        self.spawn("sa-1", "cs-1", parent=self.lead, goal=args1["tasks"][0]["goal"])
        run1 = next(r for r in self._detail()["runs"] if r["member"] == "impl-1")
        self.assertEqual(
            (
                run1["requested_option"],
                run1["route_settled"],
                run1["model"],
                run1["provider"],
                run1["reasoning_effort"],
            ),
            ("fast", True, None, None, None),
        )

        # Even with a pending child tracked, Lead & unmapped sessions still exit O(1) with zero DB opens.
        before_unmapped = self.dump()
        with mock.patch.object(sqlite3, "connect", side_effect=AssertionError("sqlite opened")):
            self.assertEqual(
                self._pre_api(self.lead, model="lead-m", platform="cli", task_id="lead-turn"),
                [None],
            )
            self.assertEqual(
                self._pre_api("non-swarm-child", model="other-m", task_id="sa-other"),
                [None],
            )
        self.assertEqual(self.dump(), before_unmapped)

        # First request of mapped child records exactly one run_request_model audit event.
        self.assertEqual(
            self._pre_api(
                "cs-1",
                model="cheap-m",
                provider="openrouter",
                body={"reasoning_effort": "low"},
                task_id="sa-1",
            ),
            [None],
        )
        req_events = [
            e
            for e in self.core().list_audit_events(swarm_id=self.sid, order="asc")
            if e.action == "run_request_model"
        ]
        self.assertEqual(len(req_events), 1)
        self.assertEqual(req_events[0].actor, "impl-1")
        self.assertEqual(
            req_events[0].detail,
            {
                "run_id": run1["id"],
                "subagent_id": "sa-1",
                "model": "cheap-m",
                "provider": "openrouter",
                "reasoning_effort": "low",
            },
        )
        self.assertEqual(self._run_models("impl-1"), [("cheap-m", "openrouter", "low")])

        # Second request of the same mapped child is ignored with zero DB opens and zero writes.
        before_second = self.dump()
        with mock.patch.object(sqlite3, "connect", side_effect=AssertionError("sqlite opened")):
            self.assertEqual(
                self._pre_api(
                    "cs-1",
                    model="different-second-m",
                    provider="anthropic",
                    body={"reasoning_effort": "high"},
                    task_id="sa-1",
                    api_call_count=2,
                ),
                [None],
            )
        self.assertEqual(self.dump(), before_second)
        self.assertEqual(self._run_models("impl-1"), [("cheap-m", "openrouter", "low")])

        # Stopped child that never made an API request is cleared from pending tracker (no DB opens).
        self.spawn("sa-2", "cs-2", parent=self.lead, goal=self._goal("impl-2"))
        self._stop("cs-2")
        before_late = self.dump()
        with mock.patch.object(sqlite3, "connect", side_effect=AssertionError("sqlite opened")):
            self.assertEqual(self._pre_api("cs-2", model="late-after-stop", task_id="sa-2"), [None])
        self.assertEqual(self.dump(), before_late)
        self.assertEqual(self._run_models("impl-2"), [(None, None, None)])

    def test_pre_api_request_precedence_reported_beats_request_as_unit_and_continue_rerecords(self) -> None:
        for idx, name in enumerate(("impl-1", "impl-2", "impl-3"), start=1):
            self.spawn(f"sa-{idx}", f"cs-{idx}", parent=self.lead, goal=self._goal(name))
            self._pre_api(
                f"cs-{idx}",
                model="first-req-m",
                provider="openrouter",
                body={"reasoning_effort": "high"},
                task_id=f"sa-{idx}",
            )

        # Model-only action="list" overrides run_request_model as a unit for both different and same model.
        self._post_del(
            {"action": "list"},
            json.dumps(
                {
                    "action": "list",
                    "count": 2,
                    "subagents": [
                        {"subagent_id": "sa-1", "model": "reported-only-m", "status": "running"},
                        {"subagent_id": "sa-2", "model": "first-req-m", "status": "running"},
                    ],
                }
            ),
        )
        self.assertEqual(self._run_models("impl-1"), [("reported-only-m", None, None)])
        self.assertEqual(self._run_models("impl-2"), [("first-req-m", None, None)])

        # Full sync report beats run_request_model on Run 1.
        self._stop("cs-3")
        self._post_del(
            {"tasks": [self._task("impl-3", "deep")]},
            json.dumps(
                {
                    "delegation_id": "d-3",
                    "results": [
                        {
                            "task_index": 0,
                            "subagent_id": "sa-3",
                            "status": "completed",
                            "model": "final-reported-m",
                            "route": {
                                "provider": "anthropic",
                                "model": "final-reported-m",
                                "reasoning_effort": "low",
                            },
                        }
                    ],
                }
            ),
        )
        self.assertEqual(self._run_models("impl-3"), [("final-reported-m", "anthropic", "low")])

        # Continue on sa-3 / cs-3 creates Run 2 and re-arms first pre_api_request (ignoring 2nd request).
        self.spawn("sa-3", "cs-3", parent=self.lead, goal=self._goal("impl-3"))
        self.assertEqual(
            self._run_models("impl-3"), [("final-reported-m", "anthropic", "low"), (None, None, None)]
        )
        self._pre_api(
            "cs-3",
            model="resumed-first-m",
            provider="openai",
            body={"reasoning_effort": "xhigh"},
            task_id="sa-3",
        )
        self.assertEqual(
            self._run_models("impl-3"),
            [("final-reported-m", "anthropic", "low"), ("resumed-first-m", "openai", "xhigh")],
        )
        before_resumed_second = self.dump()
        with mock.patch.object(sqlite3, "connect", side_effect=AssertionError("sqlite opened")):
            self._pre_api(
                "cs-3",
                model="resumed-second-ignored",
                provider="google",
                body={"reasoning_effort": "low"},
                task_id="sa-3",
                api_call_count=2,
            )
        self.assertEqual(self.dump(), before_resumed_second)

    def test_pre_api_request_extracts_effort_across_api_modes_and_handles_malformed_request(self) -> None:
        cases: tuple[tuple[str, dict[str, Any], tuple[str | None, str | None, str | None]], ...] = (
            (
                "chat_reasoning_effort",
                {
                    "model": "m1",
                    "provider": "openai",
                    "api_mode": "chat_completions",
                    "body": {"reasoning_effort": "high"},
                },
                ("m1", "openai", "high"),
            ),
            (
                "chat_reasoning_disabled_wins",
                {
                    "model": "m2",
                    "provider": "openai",
                    "api_mode": "chat_completions",
                    "body": {"reasoning": {"enabled": False, "effort": "high"}},
                },
                ("m2", "openai", "none"),
            ),
            (
                "chat_extra_body_reasoning",
                {
                    "model": "m3",
                    "provider": "openrouter",
                    "api_mode": "chat_completions",
                    "body": {"extra_body": {"reasoning": {"effort": "medium"}}},
                },
                ("m3", "openrouter", "medium"),
            ),
            (
                "chat_extra_body_reasoning_effort",
                {
                    "model": "m4",
                    "provider": "custom",
                    "api_mode": "chat_completions",
                    "body": {"extra_body": {"reasoning_effort": "low"}},
                },
                ("m4", "custom", "low"),
            ),
            (
                "chat_gemini_thinking_level",
                {
                    "model": "gemini-4-neon-xhigh",
                    "provider": "vertex",
                    "api_mode": "chat_completions",
                    "body": {"extra_body": {"google": {"thinking_config": {"thinking_level": "HIGH"}}}},
                },
                ("gemini-4-neon-xhigh", "vertex", "high"),
            ),
            (
                "chat_gemini_thinking_off",
                {
                    "model": "gemini-2.5-flash",
                    "provider": "vertex",
                    "api_mode": "chat_completions",
                    "body": {
                        "extra_body": {
                            "google": {"thinking_config": {"include_thoughts": False, "thinking_budget": 0}}
                        }
                    },
                },
                ("gemini-2.5-flash", "vertex", "none"),
            ),
            (
                "chat_extra_body_thinking_disabled",
                {
                    "model": "deepseek-r1",
                    "provider": "deepseek",
                    "api_mode": "chat_completions",
                    "body": {"extra_body": {"thinking": {"type": "disabled"}}},
                },
                ("deepseek-r1", "deepseek", "none"),
            ),
            (
                "chat_extra_body_think_false",
                {
                    "model": "local-qwen",
                    "provider": "custom",
                    "api_mode": "chat_completions",
                    "body": {"extra_body": {"think": False}},
                },
                ("local-qwen", "custom", "none"),
            ),
            (
                "chat_openrouter_verbosity",
                {
                    "model": "anthropic/claude-opus-4-6",
                    "provider": "openrouter",
                    "api_mode": "chat_completions",
                    "body": {"verbosity": "high"},
                },
                ("anthropic/claude-opus-4-6", "openrouter", "high"),
            ),
            (
                "chat_non_openrouter_verbosity_ignored",
                {
                    "model": "gpt-5",
                    "provider": "openai",
                    "api_mode": "chat_completions",
                    "body": {"verbosity": "high"},
                },
                ("gpt-5", "openai", None),
            ),
            (
                "codex_responses_reasoning",
                {
                    "model": "gpt-5.2-codex",
                    "provider": "openai-codex",
                    "api_mode": "codex_responses",
                    "body": {"reasoning": {"effort": "xhigh"}},
                },
                ("gpt-5.2-codex", "openai-codex", "xhigh"),
            ),
            (
                "anthropic_output_config_effort",
                {
                    "model": "claude-opus-4-6-high",
                    "provider": "anthropic",
                    "api_mode": "anthropic_messages",
                    "body": {"output_config": {"effort": "max"}},
                },
                ("claude-opus-4-6-high", "anthropic", "max"),
            ),
            (
                "anthropic_thinking_disabled",
                {
                    "model": "claude-sonnet-4-6",
                    "provider": "anthropic",
                    "api_mode": "anthropic_messages",
                    "body": {"thinking": {"type": "disabled"}},
                },
                ("claude-sonnet-4-6", "anthropic", "none"),
            ),
            (
                "anthropic_legacy_budget_no_guess",
                {
                    "model": "claude-sonnet-4-6",
                    "provider": "anthropic",
                    "api_mode": "anthropic_messages",
                    "body": {"thinking": {"type": "enabled", "budget_tokens": 8192}},
                },
                ("claude-sonnet-4-6", "anthropic", None),
            ),
            (
                "bedrock_claude_effort",
                {
                    "model": "anthropic.claude-opus-4-6",
                    "provider": "bedrock",
                    "api_mode": "bedrock_converse",
                    "body": {"additionalModelRequestFields": {"output_config": {"effort": "high"}}},
                },
                ("anthropic.claude-opus-4-6", "bedrock", "high"),
            ),
            (
                "bedrock_nova_enabled_effort",
                {
                    "model": "amazon.nova-2-pro",
                    "provider": "bedrock",
                    "api_mode": "bedrock_converse",
                    "body": {
                        "additionalModelRequestFields": {
                            "reasoningConfig": {"type": "enabled", "maxReasoningEffort": "medium"}
                        }
                    },
                },
                ("amazon.nova-2-pro", "bedrock", "medium"),
            ),
            (
                "bedrock_nova_disabled",
                {
                    "model": "amazon.nova-2-pro",
                    "provider": "bedrock",
                    "api_mode": "bedrock_converse",
                    "body": {"additionalModelRequestFields": {"reasoningConfig": {"type": "disabled"}}},
                },
                ("amazon.nova-2-pro", "bedrock", "none"),
            ),
            (
                "flat_request_fallback_and_auto_provider",
                {
                    "model": "flat-m",
                    "provider": "AUTO",
                    "api_mode": "",
                    "request": {"reasoning_effort": "low"},
                },
                ("flat-m", None, "low"),
            ),
            (
                "malformed_request_none",
                {"model": "mal-none", "provider": "openrouter", "request": None},
                ("mal-none", "openrouter", None),
            ),
            (
                "malformed_request_str",
                {"model": "mal-str", "provider": "openrouter", "request": "not-a-dict"},
                ("mal-str", "openrouter", None),
            ),
            (
                "malformed_request_truncated",
                {
                    "model": "mal-trunc",
                    "provider": "openrouter",
                    "request": {"_truncated": True, "original_type": "dict", "preview": "{..."},
                },
                ("mal-trunc", "openrouter", None),
            ),
            (
                "malformed_request_non_mapping_body",
                {
                    "model": "mal-body",
                    "provider": "openrouter",
                    "request": {"method": "POST", "body": ["bad"]},
                },
                ("mal-body", "openrouter", None),
            ),
            (
                "malformed_nested_reasoning_and_extra",
                {
                    "model": "mal-nested",
                    "provider": "openrouter",
                    "body": {"reasoning": "not-a-dict", "extra_body": 42},
                },
                ("mal-nested", "openrouter", None),
            ),
            (
                "malformed_effort_int_and_bool",
                {"model": "mal-int", "provider": "openrouter", "body": {"reasoning": {"effort": 99}}},
                ("mal-int", "openrouter", None),
            ),
            (
                "malformed_effort_bool_rejected",
                {"model": "mal-bool", "provider": "openrouter", "body": {"reasoning_effort": True}},
                ("mal-bool", "openrouter", None),
            ),
            (
                "malformed_effort_control_char",
                {"model": "mal-cc", "provider": "openrouter", "body": {"reasoning_effort": "bad\neffort"}},
                ("mal-cc", "openrouter", None),
            ),
            (
                "malformed_effort_surrogate",
                {"model": "mal-surr", "provider": "openrouter", "body": {"reasoning_effort": "high\ud800"}},
                ("mal-surr", "openrouter", None),
            ),
            (
                "malformed_provider_control_char",
                {"model": "mal-prov", "provider": "bad\x00prov", "body": {"reasoning_effort": "high"}},
                ("mal-prov", None, "high"),
            ),
            (
                "invalid_model_overlong_skips_write",
                {"model": "x" * 257, "provider": "openrouter", "body": {"reasoning_effort": "high"}},
                (None, None, None),
            ),
        )

        for idx, (label, kwargs, expected) in enumerate(cases, start=1):
            with self.subTest(case=label):
                sa, cs = f"sa-case-{idx}", f"cs-case-{idx}"
                self.spawn(sa, cs, parent=self.lead, goal=self._goal("impl-1"))
                self.assertEqual(self._pre_api(cs, task_id=sa, **kwargs), [None])
                self._stop(cs)
                runs = [r for r in self._detail()["runs"] if r["subagent_id"] == sa]
                self.assertEqual(len(runs), 1)
                self.assertEqual(
                    (runs[0]["model"], runs[0]["provider"], runs[0]["reasoning_effort"]), expected
                )

    def test_pre_api_request_multi_profile_isolation_in_one_process(self) -> None:
        db_a = self.root / "profile-a" / "swarm.db"
        db_b = self.root / "profile-b" / "swarm.db"
        ctx_a = FakePluginContext(db_path=db_a, profile_name="profile-a")
        ctx_b = FakePluginContext(db_path=db_b, profile_name="profile-b")
        register(ctx_a)
        register(ctx_b)

        def start_profile(ctx: FakePluginContext, lead: str, title: str) -> str:
            res = ctx.call_as_lead(
                "swarm_admin",
                {
                    "action": "start",
                    "title": title,
                    "members": [
                        {"name": "impl-1", "role": "worker"},
                        {"name": "impl-2", "role": "worker"},
                    ],
                },
                session_id=lead,
                conversation_id=f"conv-{lead}",
            )
            self.assertTrue(res["ok"], res)
            return str(res["swarm_id"])

        sid_a = start_profile(ctx_a, "lead-shared", "Profile A")
        sid_b = start_profile(ctx_b, "lead-shared", "Profile B")

        # Worst-case collision: identical lead, member, subagent_id, and child_session_id across two profiles,
        # plus an A-only child session.
        ctx_a.fire(
            "subagent_start",
            **subagent_start_payload(
                parent_session_id="lead-shared",
                child_subagent_id="sa-1",
                child_session_id="cs-shared",
                child_goal=f"{marker(sid_a, 'impl-1')} Work A1",
            ),
        )
        ctx_a.fire(
            "subagent_start",
            **subagent_start_payload(
                parent_session_id="lead-shared",
                child_subagent_id="sa-only-a",
                child_session_id="cs-only-a",
                child_goal=f"{marker(sid_a, 'impl-2')} Work A2",
            ),
        )
        ctx_b.fire(
            "subagent_start",
            **subagent_start_payload(
                parent_session_id="lead-shared",
                child_subagent_id="sa-1",
                child_session_id="cs-shared",
                child_goal=f"{marker(sid_b, 'impl-1')} Work B1",
            ),
        )

        def detail_of(db_path: Any, sid: str) -> dict[str, Any]:
            resp = dispatch(
                ApiContext(db_path=db_path, config_reader=lambda: {}, clock=self.ctx.clock),
                "GET",
                f"/swarms/{sid}",
                {},
            )
            self.assertEqual(resp.status, 200, resp.body)
            return resp.body

        b_before = detail_of(db_b, sid_b)

        # Firing pre_api_request on profile A writes ONLY to profile A's DB and never touches profile B.
        ctx_a.fire(
            "pre_api_request",
            **pre_api_request_payload(
                session_id="cs-shared",
                model="model-profile-a",
                provider="openrouter",
                body={"reasoning_effort": "high"},
                task_id="sa-1",
            ),
        )
        ctx_a.fire(
            "pre_api_request",
            **pre_api_request_payload(
                session_id="cs-only-a",
                model="model-only-a",
                provider="google",
                body={"reasoning_effort": "medium"},
                task_id="sa-only-a",
            ),
        )
        self.assertEqual(detail_of(db_b, sid_b), b_before)
        a_runs = {
            r["member"]: (r["model"], r["provider"], r["reasoning_effort"])
            for r in detail_of(db_a, sid_a)["runs"]
        }
        self.assertEqual(
            a_runs,
            {
                "impl-1": ("model-profile-a", "openrouter", "high"),
                "impl-2": ("model-only-a", "google", "medium"),
            },
        )

        # Profile B seeing profile A's child session opens zero DBs and writes nothing.
        with mock.patch.object(sqlite3, "connect", side_effect=AssertionError("sqlite opened")):
            ctx_b.fire(
                "pre_api_request",
                **pre_api_request_payload(session_id="cs-only-a", model="leak-attempt", task_id="sa-only-a"),
            )
        self.assertEqual(detail_of(db_b, sid_b), b_before)

        # Profile B's own child writes ONLY to profile B's DB; profile A stays untouched.
        a_before = detail_of(db_a, sid_a)
        ctx_b.fire(
            "pre_api_request",
            **pre_api_request_payload(
                session_id="cs-shared",
                model="model-profile-b",
                provider="anthropic",
                body={"reasoning_effort": "low"},
                task_id="sa-1",
            ),
        )
        self.assertEqual(detail_of(db_a, sid_a), a_before)
        b_runs = {
            r["member"]: (r["model"], r["provider"], r["reasoning_effort"])
            for r in detail_of(db_b, sid_b)["runs"]
        }
        self.assertEqual(b_runs, {"impl-1": ("model-profile-b", "anthropic", "low")})

        # Single-registration scope isolation: switching ctx_a's db_path cannot leak into db_b.
        ctx_a.fire(
            "subagent_start",
            **subagent_start_payload(
                parent_session_id="lead-shared",
                child_subagent_id="sa-scope",
                child_session_id="cs-scope",
                child_goal=f"{marker(sid_a, 'impl-1')} Work scope",
            ),
        )
        b_before_scope = detail_of(db_b, sid_b)
        ctx_a.db_path = db_b
        try:
            with mock.patch.object(sqlite3, "connect", side_effect=AssertionError("sqlite opened")):
                ctx_a.fire(
                    "pre_api_request",
                    **pre_api_request_payload(
                        session_id="cs-scope", model="cross-scope-leak", task_id="sa-scope"
                    ),
                )
        finally:
            ctx_a.db_path = db_a
        self.assertEqual(detail_of(db_b, sid_b), b_before_scope)

    def test_post_tool_call_records_bracketed_route_model_and_enforces_bracket_bounds(self) -> None:
        # Bracketed model ids from delegate_task route results land in run_model History
        # and Run detail (which feeds the Members row), while bounds and unsafe inputs remain enforced.
        with self.subTest(case="issue_route_bracketed"):
            self.spawn("sa-br", "cs-br", parent=self.lead, goal=self._goal("impl-1"))
            self._stop("cs-br")
            self._post_del(
                {"tasks": [self._task("impl-1", "code")]},
                json.dumps(
                    {
                        "delegation_id": "deleg_bracket",
                        "results": [
                            {
                                "task_index": 0,
                                "subagent_id": "sa-br",
                                "status": "completed",
                                "summary": "ok",
                                "route": {
                                    "backend": "model_map",
                                    "label": "code",
                                    "model": "claude-opus-5-5[1m]",
                                    "reasoning_effort": "high",
                                },
                            }
                        ],
                    }
                ),
            )
            detail = self._detail()
            member_row = next(m for m in detail["members"] if m["name"] == "impl-1")
            run_row = next(r for r in detail["runs"] if r["subagent_id"] == "sa-br")
            self.assertEqual(
                (
                    member_row["subagent_id"],
                    member_row["dispatch_recorded"],
                    member_row["dispatch_option"],
                ),
                ("sa-br", True, "code"),
            )
            self.assertEqual(run_row["requested_option"], "code")
            self.assertEqual(
                (run_row["model"], run_row["provider"], run_row["reasoning_effort"]),
                ("claude-opus-5-5[1m]", None, "high"),
            )
            run_model_events = [
                e
                for e in self.core().list_audit_events(swarm_id=self.sid, order="asc")
                if e.action == "run_model" and e.detail.get("subagent_id") == "sa-br"
            ]
            self.assertEqual(len(run_model_events), 1)
            self.assertEqual(run_model_events[0].actor, "impl-1")
            self.assertEqual(
                run_model_events[0].detail,
                {
                    "run_id": run_row["id"],
                    "subagent_id": "sa-br",
                    "model": "claude-opus-5-5[1m]",
                    "reasoning_effort": "high",
                },
            )

        max_bracketed = f"{'m' * 196}[1m]"
        overlong_bracketed = f"{'m' * 197}[1m]"
        cases: tuple[tuple[str, str, str, str, tuple[str | None, str | None, str | None]], ...] = (
            (
                "max_len_200_with_brackets",
                max_bracketed,
                "openrouter",
                "high",
                (max_bracketed, "openrouter", "high"),
            ),
            ("overlong_201_with_brackets", overlong_bracketed, "openrouter", "high", (None, None, None)),
            ("brackets_with_whitespace", "claude-opus-5-5 [1m]", "openrouter", "high", (None, None, None)),
            ("brackets_with_newline", "claude-opus-5-5[1m]\n", "openrouter", "high", (None, None, None)),
            ("brackets_with_nul", "claude-opus-5-5[1m]\x00", "openrouter", "high", (None, None, None)),
            (
                "brackets_with_url_scheme",
                "https://host.invalid/m[1m]",
                "openrouter",
                "high",
                (None, None, None),
            ),
            (
                "brackets_dropped_from_provider_and_effort",
                "claude-opus-5-5[1m]",
                "bad[1]",
                "high[1]",
                ("claude-opus-5-5[1m]", None, None),
            ),
        )
        for idx, (label, model, provider, effort, expected) in enumerate(cases, start=1):
            with self.subTest(case=label):
                sa, cs = f"sa-br-{idx}", f"cs-br-{idx}"
                self.spawn(sa, cs, parent=self.lead, goal=self._goal("impl-2"))
                self._stop(cs)
                self._post_del(
                    {"tasks": [self._task("impl-2", "code")]},
                    json.dumps(
                        {
                            "delegation_id": f"deleg_br_{idx}",
                            "results": [
                                {
                                    "task_index": 0,
                                    "subagent_id": sa,
                                    "status": "completed",
                                    "route": {
                                        "backend": "model_map",
                                        "label": "code",
                                        "provider": provider,
                                        "model": model,
                                        "reasoning_effort": effort,
                                    },
                                }
                            ],
                        }
                    ),
                )
                run_row = next(r for r in self._detail()["runs"] if r["subagent_id"] == sa)
                self.assertEqual(
                    (run_row["model"], run_row["provider"], run_row["reasoning_effort"]), expected
                )
                sa_events = [
                    e
                    for e in self.core().list_audit_events(swarm_id=self.sid, order="asc")
                    if e.action == "run_model" and e.detail.get("subagent_id") == sa
                ]
                if expected[0] is None:
                    self.assertEqual(sa_events, [])
                else:
                    self.assertEqual(len(sa_events), 1)
                    self.assertEqual(
                        (
                            sa_events[0].detail.get("model"),
                            sa_events[0].detail.get("provider"),
                            sa_events[0].detail.get("reasoning_effort"),
                        ),
                        expected,
                    )

    def test_pre_api_request_records_bracketed_run_request_model(self) -> None:
        # Bracketed model ids arriving on the first child API request land in run_request_model
        # History and Run detail, while unsafe bracketed ids and bracketed provider/effort are still rejected.
        with self.subTest(case="first_request_bracketed"):
            args1, _ = self._apply([self._task("impl-1")])
            self.spawn("sa-req-br", "cs-req-br", parent=self.lead, goal=args1["tasks"][0]["goal"])
            self.assertEqual(
                self._pre_api(
                    "cs-req-br",
                    model="claude-opus-5-5[1m]",
                    provider="anthropic",
                    api_mode="anthropic_messages",
                    body={"output_config": {"effort": "high"}},
                    task_id="sa-req-br",
                ),
                [None],
            )
            detail = self._detail()
            member_row = next(m for m in detail["members"] if m["name"] == "impl-1")
            run_row = next(r for r in detail["runs"] if r["subagent_id"] == "sa-req-br")
            self.assertEqual(member_row["subagent_id"], "sa-req-br")
            self.assertEqual(
                (run_row["model"], run_row["provider"], run_row["reasoning_effort"]),
                ("claude-opus-5-5[1m]", "anthropic", "high"),
            )
            req_events = [
                e
                for e in self.core().list_audit_events(swarm_id=self.sid, order="asc")
                if e.action == "run_request_model" and e.detail.get("subagent_id") == "sa-req-br"
            ]
            self.assertEqual(len(req_events), 1)
            self.assertEqual(req_events[0].actor, "impl-1")
            self.assertEqual(
                req_events[0].detail,
                {
                    "run_id": run_row["id"],
                    "subagent_id": "sa-req-br",
                    "model": "claude-opus-5-5[1m]",
                    "provider": "anthropic",
                    "reasoning_effort": "high",
                },
            )

        req_cases: tuple[tuple[str, str, str, str, tuple[str | None, str | None, str | None]], ...] = (
            ("overlong_201_with_brackets", f"{'m' * 197}[1m]", "anthropic", "high", (None, None, None)),
            ("brackets_with_whitespace", "claude-opus-5-5 [1m]", "anthropic", "high", (None, None, None)),
            (
                "brackets_with_url_scheme",
                "https://host.invalid/m[1m]",
                "anthropic",
                "high",
                (None, None, None),
            ),
            (
                "brackets_dropped_from_provider_and_effort",
                "claude-opus-5-5[1m]",
                "bad[1]",
                "high[1]",
                ("claude-opus-5-5[1m]", None, None),
            ),
        )
        for idx, (label, model, provider, effort, expected) in enumerate(req_cases, start=1):
            with self.subTest(case=label):
                sa, cs = f"sa-req-br-{idx}", f"cs-req-br-{idx}"
                self.spawn(sa, cs, parent=self.lead, goal=self._goal("impl-2"))
                self.assertEqual(
                    self._pre_api(
                        cs,
                        model=model,
                        provider=provider,
                        body={"reasoning_effort": effort},
                        task_id=sa,
                    ),
                    [None],
                )
                self._stop(cs)
                run_row = next(r for r in self._detail()["runs"] if r["subagent_id"] == sa)
                self.assertEqual(
                    (run_row["model"], run_row["provider"], run_row["reasoning_effort"]), expected
                )
                sa_events = [
                    e
                    for e in self.core().list_audit_events(swarm_id=self.sid, order="asc")
                    if e.action == "run_request_model" and e.detail.get("subagent_id") == sa
                ]
                if expected[0] is None:
                    self.assertEqual(sa_events, [])
                else:
                    self.assertEqual(len(sa_events), 1)
                    self.assertEqual(
                        (
                            sa_events[0].detail.get("model"),
                            sa_events[0].detail.get("provider"),
                            sa_events[0].detail.get("reasoning_effort"),
                        ),
                        expected,
                    )


if __name__ == "__main__":
    unittest.main()
