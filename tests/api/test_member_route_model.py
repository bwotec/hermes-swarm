"""HTTP API contract tests for dispatch state/route and reported & first-request Member models."""

from __future__ import annotations

import json
import unittest
from collections.abc import Mapping
from typing import Any

from swarm_board import register
from swarm_board.core import MemberDispatch, SwarmBoard
from swarm_board.core.models import COORDINATOR_NAME, MemberSpec, RunBinding, SwarmSpec
from swarm_board.hermes.tools import marker
from tests.api.test_http_api import _ApiCase
from tests.hermes.fake_ctx import (
    FakeClock,
    FakePluginContext,
    post_tool_call_payload,
    pre_api_request_payload,
    pre_llm_call_payload,
    subagent_start_payload,
    subagent_stop_payload,
)

REMOVED_CONFIGURED_KEYS = ("configured_model", "configured_provider", "configured_reasoning_effort")


def _opt(
    name: str,
    model: str,
    *,
    provider: str | None = "openrouter",
    base_url: str | None = None,
    effort: str | bool | None = None,
) -> dict[str, Any]:
    entry: dict[str, Any] = {"name": name, "model": model, "description": f"{name} route"}
    if provider is not None:
        entry["provider"] = provider
    if base_url is not None:
        entry["base_url"] = base_url
    if effort is not None:
        entry["reasoning_effort"] = effort
    return entry


def _mmap(
    options: list[dict[str, Any]],
    default: str | None = None,
    *,
    reasoning_effort: str | bool | None = None,
    backend: str = "model_map",
) -> dict[str, Any]:
    settings: dict[str, Any] = {"options": options, **({"default": default} if default else {})}
    delegation: dict[str, Any] = {"backend": backend, "backends": {"model_map": settings}}
    if reasoning_effort is not None:
        delegation["reasoning_effort"] = reasoning_effort
    return delegation


ROUTES_MM = _mmap(
    [
        _opt("general", "lead-m", provider="openrouter", effort="medium"),
        _opt("fast", "cheap-m", provider="openrouter", effort="low"),
        _opt("deep", "deep-m", provider="anthropic", effort="high"),
        _opt("research", "gpt-6.3-astra", provider="openrouter", effort="high"),
        _opt("custom-url", "local-m", provider=None, base_url="https://api.example.test/v1"),
    ],
    default="general",
)


class TestMemberRouteAndModelApi(_ApiCase):
    def _cfg(
        self,
        mode: str,
        delegation: Mapping[str, Any],
        *,
        lead_model: str | None = "lead-m",
        lead_provider: str | None = "lead-prov",
        lead_effort: str | None = "medium",
    ) -> dict[str, Any]:
        model_cfg: dict[str, Any] = {}
        if lead_model is not None:
            model_cfg["default"] = lead_model
        if lead_provider is not None:
            model_cfg["provider"] = lead_provider
        cfg: dict[str, Any] = {
            "model": model_cfg,
            "delegation": delegation,
            "plugins": {"entries": {"swarm-board": {"settings": {"member_models": mode}}}},
        }
        if lead_effort is not None:
            cfg["agent"] = {"reasoning_effort": lead_effort}
        return cfg

    def _members_by_name(self, swarm_id: str) -> dict[str, dict[str, Any]]:
        body = self.get_ok(f"/swarms/{swarm_id}")
        return {m["name"]: m for m in body["members"]}

    def _assert_no_configured_keys(self, members: Mapping[str, Mapping[str, Any]]) -> None:
        for name, row in members.items():
            for key in REMOVED_CONFIGURED_KEYS:
                self.assertNotIn(key, row, f"{name} must not expose {key}")

    def _run_tuple(self, run: Mapping[str, Any]) -> tuple[Any, ...]:
        return (run["model"], run["provider"], run["reasoning_effort"])

    def _start_via_ctx(
        self,
        ctx: FakePluginContext,
        lead: str,
        members: list[dict[str, Any]],
        title: str,
    ) -> str:
        started = ctx.call_as_lead(
            "swarm_admin",
            {"action": "start", "title": title, "members": members},
            session_id=lead,
            conversation_id=f"conv-{lead}",
        )
        self.assertTrue(started["ok"], started)
        return str(started["swarm_id"])

    def _dispatch_via_hooks(
        self,
        ctx: FakePluginContext,
        lead: str,
        tasks: list[dict[str, Any]],
        *,
        spawns: list[tuple[str, str, str]],
        delegation_id: str,
        subagent_ids: list[str],
        fire_post: bool = True,
    ) -> dict[str, Any]:
        final_args, _ = ctx.apply_tool_request(
            "delegate_task",
            {"tasks": tasks},
            session_id=lead,
            conversation_id=f"conv-{lead}",
            task_id="lead-turn",
        )
        for sa, cs, goal in spawns:
            ctx.fire(
                "subagent_start",
                **subagent_start_payload(
                    parent_session_id=lead,
                    child_subagent_id=sa,
                    child_session_id=cs,
                    child_goal=goal,
                ),
            )
        if fire_post:
            ctx.fire(
                "post_tool_call",
                **post_tool_call_payload(
                    session_id=lead,
                    conversation_id=f"conv-{lead}",
                    tool_name="delegate_task",
                    args=final_args,
                    result=json.dumps({"delegation_id": delegation_id, "subagent_ids": subagent_ids}),
                ),
            )
        assert isinstance(final_args, dict)
        return {str(k): v for k, v in final_args.items()}

    def _fire_first_request(
        self,
        ctx: FakePluginContext,
        *,
        child_session_id: str,
        subagent_id: str,
        model: str,
        provider: str | None = "openrouter",
        effort: str | None = None,
        base_url: str | None = "https://openrouter.ai/api/v1",
        api_mode: str = "chat_completions",
        body: Mapping[str, Any] | None = None,
    ) -> None:
        req_body: dict[str, Any] = dict(body) if body is not None else {}
        if effort is not None and body is None:
            req_body["reasoning_effort"] = effort
        ctx.fire(
            "pre_api_request",
            **pre_api_request_payload(
                session_id=child_session_id,
                task_id=subagent_id,
                model=model,
                provider=provider,
                base_url=base_url,
                api_mode=api_mode,
                body=req_body,
            ),
        )

    def test_detail_dispatch_recorded_and_option_across_member_states(self) -> None:
        swarm = self.board().create_swarm(
            SwarmSpec(
                title="Dispatch states",
                lead_session_id="lead-1",
                lead_conversation_id="conv-1",
                members=(
                    MemberSpec("m-planned", option_hint="deep"),
                    MemberSpec("m-refused", option_hint="deep"),
                    MemberSpec("m-disp-fast", option_hint="deep"),
                    MemberSpec("m-disp-none", option_hint="deep"),
                    MemberSpec("m-bound-fast", option_hint="deep"),
                    MemberSpec("m-bound-none", option_hint="deep"),
                    MemberSpec("m-unknown-run", option_hint="deep"),
                    MemberSpec("m-stale-disp", option_hint="deep"),
                ),
            )
        )
        sid = swarm.id
        b = self.board()
        b.record_member_dispatches(
            sid,
            (
                MemberDispatch("m-refused", None, "d-ref"),
                MemberDispatch("m-disp-fast", "sa-df", "d-df", "fast"),
                MemberDispatch("m-disp-none", "sa-dn", "d-dn", None),
                MemberDispatch("m-bound-fast", "sa-bf", "d-bf", "fast"),
                MemberDispatch("m-bound-none", "sa-bn", "d-bn", None),
                MemberDispatch("m-stale-disp", "sa-old", "d-old", "fast"),
            ),
        )
        b.bind_member_run(sid, "m-bound-fast", RunBinding("sa-bf", "cs-bf"))
        b.bind_member_run(sid, "m-bound-none", RunBinding("sa-bn", "cs-bn"))
        b.bind_member_run(sid, "m-unknown-run", RunBinding("sa-unk", "cs-unk"))
        b.bind_member_run(sid, "m-stale-disp", RunBinding("sa-old", "cs-old"))
        b.finish_member_run("cs-old")
        b.bind_member_run(sid, "m-stale-disp", RunBinding("sa-new", "cs-new"))

        self.config = self._cfg("routes", ROUTES_MM)
        body = self.get_ok(f"/swarms/{sid}")
        members = {m["name"]: m for m in body["members"]}
        self._assert_no_configured_keys(members)

        def summary(name: str) -> tuple[Any, ...]:
            m = members[name]
            return (m["option"], m["dispatch_recorded"], m["dispatch_option"])

        self.assertEqual(summary(COORDINATOR_NAME), (None, False, None))
        self.assertEqual(summary("m-planned"), ("deep", False, None))
        self.assertEqual(summary("m-refused"), ("deep", False, None))
        self.assertEqual(summary("m-disp-fast"), ("deep", True, "fast"))
        self.assertEqual(summary("m-disp-none"), ("deep", True, None))
        self.assertEqual(summary("m-bound-fast"), ("deep", True, "fast"))
        self.assertEqual(summary("m-bound-none"), ("deep", True, None))
        self.assertEqual(summary("m-unknown-run"), ("deep", False, None))
        self.assertEqual(summary("m-stale-disp"), ("deep", False, None))
        for run in body["runs"]:
            self.assertEqual(self._run_tuple(run), (None, None, None))

    def test_middleware_settled_no_route_run_records_model_on_first_pre_api_request_before_post_tool_call(
        self,
    ) -> None:
        ctx = FakePluginContext(db_path=self.db_path, clock=FakeClock(self.clock.now))
        ctx.config = self._cfg("subagents", ROUTES_MM)
        register(ctx)
        sid = self._start_via_ctx(
            ctx,
            "lead-1",
            [{"name": "m-none", "role": "worker", "option": "deep"}],
            "Settled none",
        )
        goal = f"{marker(sid, 'm-none')} Work"
        ctx.apply_tool_request(
            "delegate_task",
            {"tasks": [{"goal": goal, "option": "deep"}]},
            session_id="lead-1",
            conversation_id="conv-lead-1",
            task_id="lead-turn",
        )
        ctx.fire(
            "subagent_start",
            **subagent_start_payload(
                parent_session_id="lead-1",
                child_subagent_id="sa-1",
                child_session_id="cs-1",
                child_goal=goal,
            ),
        )
        self.config = self._cfg("subagents", ROUTES_MM)
        before_req = self.get_ok(f"/swarms/{sid}")
        run_before = before_req["runs"][0]
        member_before = next(m for m in before_req["members"] if m["name"] == "m-none")
        self.assertEqual((run_before["requested_option"], run_before["route_settled"]), (None, True))
        self.assertEqual(member_before["dispatch_recorded"], False)
        self.assertEqual(self._run_tuple(run_before), (None, None, None))
        self._assert_no_configured_keys({"m-none": member_before})

        # First child API request records actual model/provider/effort BEFORE delegate_task post_tool_call.
        self._fire_first_request(
            ctx,
            child_session_id="cs-1",
            subagent_id="sa-1",
            model="lead-m",
            provider="openrouter",
            effort="medium",
        )
        after_req = self.get_ok(f"/swarms/{sid}")
        self.assertEqual(self._run_tuple(after_req["runs"][0]), ("lead-m", "openrouter", "medium"))

    def test_reported_run_model_survives_config_change_and_never_mixes_request_meta(self) -> None:
        ctx = FakePluginContext(db_path=self.db_path, clock=FakeClock(self.clock.now))
        ctx.config = self._cfg("routes", ROUTES_MM)
        register(ctx)
        sid = self._start_via_ctx(
            ctx,
            "lead-1",
            [
                {"name": "m-ran", "role": "worker", "option": "research"},
                {"name": "m-list", "role": "worker", "option": "research"},
                {"name": "m-sent", "role": "worker", "option": "research"},
                {"name": "m-plan", "role": "worker", "option": "research"},
            ],
            "Config change",
        )
        for name, sa, cs in (
            ("m-ran", "sa-ran", "cs-ran"),
            ("m-list", "sa-list", "cs-list"),
            ("m-sent", "sa-sent", "cs-sent"),
        ):
            ctx.fire(
                "subagent_start",
                **subagent_start_payload(
                    parent_session_id="lead-1",
                    child_subagent_id=sa,
                    child_session_id=cs,
                    child_goal=f"{marker(sid, name)} Work",
                ),
            )
            self._fire_first_request(
                ctx,
                child_session_id=cs,
                subagent_id=sa,
                model="gpt-6.3-astra",
                provider="openrouter",
                effort="high",
            )
        ctx.fire(
            "subagent_stop",
            **subagent_stop_payload(parent_session_id="lead-1", child_session_id="cs-ran"),
        )
        ctx.fire(
            "post_tool_call",
            **post_tool_call_payload(
                session_id="lead-1",
                conversation_id="conv-lead-1",
                tool_name="delegate_task",
                args={"tasks": [{"goal": f"{marker(sid, 'm-sent')} Work", "option": "research"}]},
                result=json.dumps({"delegation_id": "d-sent", "subagent_ids": ["sa-sent"]}),
            ),
        )
        ctx.fire(
            "post_tool_call",
            **post_tool_call_payload(
                session_id="lead-1",
                conversation_id="conv-lead-1",
                tool_name="delegate_task",
                args={"tasks": [{"goal": f"{marker(sid, 'm-ran')} Work", "option": "research"}]},
                result=json.dumps(
                    {
                        "delegation_id": "d-ran",
                        "results": [
                            {
                                "task_index": 0,
                                "subagent_id": "sa-ran",
                                "status": "completed",
                                "summary": "ok",
                                "model": "gpt-6.3-astra",
                                "route": {
                                    "backend": "model_map",
                                    "label": "research",
                                    "provider": "anthropic",
                                    "model": "gpt-6.3-astra",
                                    "reasoning_effort": "medium",
                                },
                            }
                        ],
                    }
                ),
            ),
        )
        ctx.fire(
            "post_tool_call",
            **post_tool_call_payload(
                session_id="lead-1",
                conversation_id="conv-lead-1",
                tool_name="delegate_task",
                args={"action": "list"},
                result=json.dumps(
                    {
                        "action": "list",
                        "count": 1,
                        "subagents": [
                            {"subagent_id": "sa-list", "model": "gpt-6.3-astra", "status": "running"}
                        ],
                    }
                ),
            ),
        )

        # Remap then delete `research`: reported & first-request Runs keep their recorded values;
        # model-only `m-list` overrides first-request metadata as a unit; planned `m-plan` has no model.
        for cfg_delegation, expected_plan_option in (
            (_mmap([_opt("research", "brand-new-model", provider="anthropic", effort="low")]), "research"),
            (_mmap([_opt("other", "other-m")]), None),
        ):
            self.config = self._cfg("routes", cfg_delegation)
            body = self.get_ok(f"/swarms/{sid}")
            runs = {r["member"]: self._run_tuple(r) for r in body["runs"]}
            members = {m["name"]: m for m in body["members"]}
            self.assertEqual(runs["m-ran"], ("gpt-6.3-astra", "anthropic", "medium"))
            self.assertEqual(runs["m-list"], ("gpt-6.3-astra", None, None))
            self.assertEqual(runs["m-sent"], ("gpt-6.3-astra", "openrouter", "high"))
            self.assertEqual(members["m-plan"]["option"], expected_plan_option)
            self._assert_no_configured_keys(members)

    def test_full_delta_unchanged_raw_and_schema_v3_invariants(self) -> None:
        sid = self.seed_swarm()
        self.start(sid, "impl-1")
        self.config = self._cfg("routes", ROUTES_MM)

        full = self.get_ok(f"/swarms/{sid}")
        delta = self.get_ok(f"/swarms/{sid}", rev="0", since="0")
        self.assertEqual(set(delta), set(full))
        self.assertEqual((delta["members"], delta["runs"]), (full["members"], full["runs"]))

        unchanged = self.get_ok(f"/swarms/{sid}", rev=str(full["rev"]), since=str(full["head_seq"]))
        self.assertEqual(
            set(unchanged),
            {"id", "rev", "unchanged", "overview", "stall", "stall_episode", "lead_ended", "open_decisions"},
        )

        raw = self.get_ok(f"/swarms/{sid}/raw")
        for member in raw["members"]:
            for derived in (
                "option",
                "dispatch_recorded",
                "dispatch_option",
                *REMOVED_CONFIGURED_KEYS,
            ):
                self.assertNotIn(derived, member)
        for run in raw["runs"]:
            for derived in ("route_settled", "model", "provider", "reasoning_effort"):
                self.assertNotIn(derived, run)

        self.assertEqual(self.get_ok("/health")["db"]["user_version"], 10)

    def test_review_r1_three_cases_record_actual_model_provider_and_effort_from_first_pre_api_request(
        self,
    ) -> None:
        """All three review-r1 P1 cases record what Hermes actually sent on the child's first API request."""
        ctx = FakePluginContext(db_path=self.db_path, clock=FakeClock(self.clock.now))
        register(ctx)
        lead = "lead-review-r1"
        ctx.fire("pre_llm_call", **{**pre_llm_call_payload(session_id=lead), "model": "lead-m"})
        sid = self._start_via_ctx(
            ctx,
            lead,
            [
                {"name": "m-saved-default", "role": "worker"},
                {"name": "m-base-url", "role": "worker"},
                {"name": "m-bool-false", "role": "worker", "option": "off"},
            ],
            "Review R1 Three Cases",
        )

        # Case (a): saved `/delegation default` in config while running chat still uses `model_map` (`fast`).
        cfg_a = self._cfg(
            "subagents",
            _mmap(
                [_opt("fast", "cheap-m", provider="openrouter", effort="low")],
                default="fast",
                backend="default",
            ),
            lead_model="lead-m",
        )
        ctx.config = cfg_a
        g_a = f"{marker(sid, 'm-saved-default')} Saved default backend"
        self._dispatch_via_hooks(
            ctx,
            lead,
            [{"goal": g_a}],
            spawns=[("sa-a", "cs-a", g_a)],
            delegation_id="d-a",
            subagent_ids=["sa-a"],
        )
        self._fire_first_request(
            ctx,
            child_session_id="cs-a",
            subagent_id="sa-a",
            model="cheap-m",
            provider="openrouter",
            body={"extra_body": {"reasoning": {"effort": "low"}}},
        )

        # Case (b): endpoint-only `delegation.base_url` inherits live Lead model.
        cfg_b = self._cfg("main", {"base_url": "https://api.example.test/v1"}, lead_model="lead-m")
        ctx.config = cfg_b
        g_b = f"{marker(sid, 'm-base-url')} Endpoint-only base_url"
        self._dispatch_via_hooks(
            ctx,
            lead,
            [{"goal": g_b}],
            spawns=[("sa-b", "cs-b", g_b)],
            delegation_id="d-b",
            subagent_ids=["sa-b"],
        )
        self._fire_first_request(
            ctx,
            child_session_id="cs-b",
            subagent_id="sa-b",
            model="lead-m",
            provider="custom",
            base_url="https://api.example.test/v1",
            body={"reasoning_effort": "medium"},
        )

        # Case (c): YAML `false` option effort with `delegation.reasoning_effort="high"` inherits `"high"`.
        cfg_c = self._cfg(
            "routes",
            _mmap(
                [_opt("off", "off-m", provider="openrouter", effort=False)],
                default="off",
                reasoning_effort="high",
            ),
        )
        ctx.config = cfg_c
        g_c = f"{marker(sid, 'm-bool-false')} YAML false effort"
        self._dispatch_via_hooks(
            ctx,
            lead,
            [{"goal": g_c}],
            spawns=[("sa-c", "cs-c", g_c)],
            delegation_id="d-c",
            subagent_ids=["sa-c"],
        )
        self._fire_first_request(
            ctx,
            child_session_id="cs-c",
            subagent_id="sa-c",
            model="off-m",
            provider="openrouter",
            body={"extra_body": {"reasoning": {"effort": "high"}}},
        )

        self.config = cfg_c
        body = self.get_ok(f"/swarms/{sid}")
        runs = {r["member"]: self._run_tuple(r) for r in body["runs"]}
        members = {m["name"]: m for m in body["members"]}
        for label, member_name, expected in (
            ("saved_default_backend", "m-saved-default", ("cheap-m", "openrouter", "low")),
            ("endpoint_only_base_url", "m-base-url", ("lead-m", "custom", "medium")),
            ("yaml_false_effort_inherits_high", "m-bool-false", ("off-m", "openrouter", "high")),
        ):
            with self.subTest(case=label):
                self.assertEqual(runs[member_name], expected)
        self._assert_no_configured_keys(members)

    def test_first_request_model_survives_remap_and_removal_while_others_omit_model(
        self,
    ) -> None:
        ctx = FakePluginContext(db_path=self.db_path, clock=FakeClock(self.clock.now))
        ctx.config = self._cfg("routes", ROUTES_MM)
        register(ctx)
        lead = "lead-gap1"
        sid = self._start_via_ctx(
            ctx,
            lead,
            [
                {"name": "m-bound", "role": "worker", "option": "fast"},
                {"name": "m-pre-req", "role": "worker", "option": "fast"},
                {"name": "m-disp", "role": "worker", "option": "fast"},
                {"name": "m-report", "role": "worker", "option": "fast"},
                {"name": "m-plan", "role": "worker", "option": "fast"},
                {"name": "m-hist-run", "role": "worker", "option": "fast"},
                {"name": "m-hist-disp", "role": "worker", "option": "fast"},
            ],
            "Gap 1",
        )
        g_bound = f"{marker(sid, 'm-bound')} Bound work"
        g_pre = f"{marker(sid, 'm-pre-req')} Sent before request"
        g_disp = f"{marker(sid, 'm-disp')} Dispatch-only work"
        g_rep = f"{marker(sid, 'm-report')} Report work"
        self._dispatch_via_hooks(
            ctx,
            lead,
            [{"goal": g_bound}, {"goal": g_pre}, {"goal": g_disp}, {"goal": g_rep}],
            spawns=[
                ("sa-bound", "cs-bound", g_bound),
                ("sa-pre", "cs-pre", g_pre),
                ("sa-rep", "cs-rep", g_rep),
            ],
            delegation_id="d-fast",
            subagent_ids=["sa-bound", "sa-pre", "sa-disp", "sa-rep"],
        )
        self._fire_first_request(
            ctx,
            child_session_id="cs-bound",
            subagent_id="sa-bound",
            model="cheap-m",
            provider="openrouter",
            effort="low",
        )
        self._fire_first_request(
            ctx,
            child_session_id="cs-rep",
            subagent_id="sa-rep",
            model="cheap-m",
            provider="openrouter",
            effort="low",
        )
        # Model-only child report overrides first-request model as a unit without mixing provider/effort.
        ctx.fire(
            "post_tool_call",
            **post_tool_call_payload(
                session_id=lead,
                conversation_id=f"conv-{lead}",
                tool_name="delegate_task",
                args={"action": "list"},
                result=json.dumps(
                    {
                        "action": "list",
                        "count": 1,
                        "subagents": [
                            {"subagent_id": "sa-rep", "model": "reported-only-m", "status": "running"}
                        ],
                    }
                ),
            ),
        )
        # Historical rows seeded directly without any request or report.
        raw_board = SwarmBoard(self.db_path, clock=self.clock)
        raw_board.record_member_dispatches(
            sid,
            (
                MemberDispatch("m-hist-run", "sa-hr", "d-hr", "fast"),
                MemberDispatch("m-hist-disp", "sa-hd", "d-hd", "fast"),
            ),
        )
        raw_board.bind_member_run(sid, "m-hist-run", RunBinding("sa-hr", "cs-hr"))

        # Check both remapping `fast` and deleting `fast` completely from config.
        for cfg_delegation, expected_plan_option in (
            (_mmap([_opt("fast", "remapped-m", provider="anthropic", effort="high")]), "fast"),
            (_mmap([_opt("other", "other-m")]), None),
        ):
            self.config = self._cfg("routes", cfg_delegation)
            body = self.get_ok(f"/swarms/{sid}")
            members = {m["name"]: m for m in body["members"]}
            runs = {r["member"]: r for r in body["runs"]}
            self.assertEqual(self._run_tuple(runs["m-bound"]), ("cheap-m", "openrouter", "low"))
            self.assertEqual(runs["m-pre-req"]["requested_option"], "fast")
            self.assertEqual(self._run_tuple(runs["m-pre-req"]), (None, None, None))
            self.assertEqual(
                (members["m-disp"]["dispatch_recorded"], members["m-disp"]["dispatch_option"]), (True, "fast")
            )
            self.assertNotIn("m-disp", runs)
            self.assertEqual(members["m-plan"]["option"], expected_plan_option)
            self.assertNotIn("m-plan", runs)
            self.assertEqual(self._run_tuple(runs["m-hist-run"]), (None, None, None))
            self.assertNotIn("m-hist-disp", runs)
            self.assertEqual(self._run_tuple(runs["m-report"]), ("reported-only-m", None, None))
            self._assert_no_configured_keys(members)

    def test_main_mode_unpinned_lead_uses_live_model_via_first_pre_api_request(self) -> None:
        ctx = FakePluginContext(db_path=self.db_path, clock=FakeClock(self.clock.now))
        register(ctx)
        lead = "lead-gap2-live"
        ctx.fire("pre_llm_call", **{**pre_llm_call_payload(session_id=lead), "model": "lead-m"})
        sid = self._start_via_ctx(
            ctx,
            lead,
            [
                {"name": "m-def", "role": "worker", "option": "deep"},
                {"name": "m-def-eff", "role": "worker"},
                {"name": "m-mm-nodef", "role": "worker"},
                {"name": "m-pinned", "role": "worker"},
                {"name": "m-mm-def", "role": "worker"},
            ],
            "Gap 2",
        )
        mm_no_def = _mmap([_opt("fast", "cheap-m", provider="openrouter", effort="low")])
        mm_with_def = _mmap(
            [_opt("fallback", "default-m", provider="openai", effort="low")], default="fallback"
        )
        cases: tuple[tuple[str, dict[str, Any], str, tuple[str, str | None, str | None]], ...] = (
            ("m-def", {}, "d-def", ("lead-m", None, None)),
            ("m-def-eff", {"reasoning_effort": "high"}, "d-eff", ("lead-m", None, "high")),
            ("m-mm-nodef", mm_no_def, "d-nodef", ("lead-m", None, None)),
            (
                "m-pinned",
                {"model": "pinned-sub", "provider": "sub-p", "reasoning_effort": "low"},
                "d-pin",
                ("pinned-sub", "sub-p", "low"),
            ),
            ("m-mm-def", mm_with_def, "d-mmdef", ("default-m", "openai", "low")),
        )
        for idx, (name, delegation, del_id, expected) in enumerate(cases, start=1):
            with self.subTest(member=name):
                cfg = self._cfg("main", delegation, lead_model="configured-lead")
                ctx.config = cfg
                self.config = cfg
                goal = f"{marker(sid, name)} Work"
                sa, cs = f"sa-g2-{idx}", f"cs-g2-{idx}"
                final_args = self._dispatch_via_hooks(
                    ctx,
                    lead,
                    [{"goal": goal, "option": "deep"}],
                    spawns=[(sa, cs, goal)],
                    delegation_id=del_id,
                    subagent_ids=[sa],
                    fire_post=False,
                )
                before_req = self.get_ok(f"/swarms/{sid}")
                run_before = next(r for r in before_req["runs"] if r["member"] == name)
                self.assertEqual((run_before["requested_option"], run_before["route_settled"]), (None, True))
                self.assertEqual(self._run_tuple(run_before), (None, None, None))

                self._fire_first_request(
                    ctx,
                    child_session_id=cs,
                    subagent_id=sa,
                    model=expected[0],
                    provider=expected[1] or "",  # Hermes sends an empty text for no provider
                    effort=expected[2],
                )
                ctx.fire(
                    "post_tool_call",
                    **post_tool_call_payload(
                        session_id=lead,
                        conversation_id=f"conv-{lead}",
                        tool_name="delegate_task",
                        args=final_args,
                        result=json.dumps({"delegation_id": del_id, "subagent_ids": [sa]}),
                    ),
                )
                # Mutating config afterwards never alters the recorded Run model.
                self.config = self._cfg("main", {}, lead_model="changed-after-dispatch")
                after_body = self.get_ok(f"/swarms/{sid}")
                run_after = next(r for r in after_body["runs"] if r["member"] == name)
                self.assertEqual(self._run_tuple(run_after), expected)

    def test_delegation_reasoning_effort_inheritance_and_overrides_recorded_from_first_pre_api_request(
        self,
    ) -> None:
        mm_high = _mmap(
            [
                _opt("fast", "cheap-m", provider="openrouter"),
                _opt("deep", "deep-m", provider="anthropic", effort="low"),
                _opt("off", "off-m", provider="openrouter", effort=False),
            ],
            default="fast",
            reasoning_effort="high",
        )
        ctx = FakePluginContext(db_path=self.db_path, clock=FakeClock(self.clock.now))
        ctx.config = self._cfg("routes", mm_high)
        register(ctx)
        lead = "lead-gap3"
        sid = self._start_via_ctx(
            ctx,
            lead,
            [
                {"name": "m-sent-fast", "role": "worker", "option": "fast"},
                {"name": "m-sent-default", "role": "worker"},
                {"name": "m-sent-deep", "role": "worker", "option": "deep"},
                {"name": "m-sent-off", "role": "worker", "option": "off"},
                {"name": "m-sent-disabled", "role": "worker", "option": "fast"},
                {"name": "m-plan-fast", "role": "worker", "option": "fast"},
                {"name": "m-plan-default", "role": "worker"},
            ],
            "Gap 3",
        )
        sent_specs: tuple[tuple[str, str, str, dict[str, Any], tuple[str, str, str]], ...] = (
            (
                "m-sent-fast",
                "cheap-m",
                "openrouter",
                {"reasoning_effort": "high"},
                ("cheap-m", "openrouter", "high"),
            ),
            (
                "m-sent-default",
                "cheap-m",
                "openrouter",
                {"reasoning_effort": "high"},
                ("cheap-m", "openrouter", "high"),
            ),
            (
                "m-sent-deep",
                "deep-m",
                "anthropic",
                {"output_config": {"effort": "low"}},
                ("deep-m", "anthropic", "low"),
            ),
            # YAML `false` option effort drops out in Hermes, inheriting delegation effort `high`.
            (
                "m-sent-off",
                "off-m",
                "openrouter",
                {"extra_body": {"reasoning": {"effort": "high"}}},
                ("off-m", "openrouter", "high"),
            ),
            # Explicit reasoning disabled via request payload records `none`.
            (
                "m-sent-disabled",
                "cheap-m",
                "openrouter",
                {"extra_body": {"reasoning": {"enabled": False}}},
                ("cheap-m", "openrouter", "none"),
            ),
        )
        goals = [f"{marker(sid, spec[0])} Work" for spec in sent_specs]
        self._dispatch_via_hooks(
            ctx,
            lead,
            [{"goal": g} for g in goals],
            spawns=[(f"sa-g3-{i}", f"cs-g3-{i}", g) for i, g in enumerate(goals, start=1)],
            delegation_id="d-g3",
            subagent_ids=[f"sa-g3-{i}" for i in range(1, len(sent_specs) + 1)],
        )
        for idx, (name, model, prov, req_body, _) in enumerate(sent_specs, start=1):
            api_mode = "anthropic_messages" if name == "m-sent-deep" else "chat_completions"
            self._fire_first_request(
                ctx,
                child_session_id=f"cs-g3-{idx}",
                subagent_id=f"sa-g3-{idx}",
                model=model,
                provider=prov,
                api_mode=api_mode,
                body=req_body,
            )

        # Mutate config to reasoning_effort=False: recorded Runs stay intact and planned rows omit model.
        self.config = self._cfg(
            "routes",
            _mmap([_opt("fast", "cheap-m", provider="openrouter")], default="fast", reasoning_effort=False),
        )
        body = self.get_ok(f"/swarms/{sid}")
        runs = {r["member"]: self._run_tuple(r) for r in body["runs"]}
        members = {m["name"]: m for m in body["members"]}
        for name, _, _, _, expected in sent_specs:
            self.assertEqual(runs[name], expected, name)
        self.assertNotIn("m-plan-fast", runs)
        self.assertNotIn("m-plan-default", runs)
        self.assertEqual(
            (members["m-plan-fast"]["option"], members["m-plan-default"]["option"]), ("fast", None)
        )
        self._assert_no_configured_keys(members)

    def test_multiple_runs_keep_each_model_and_surface_latest_subagent_first_request_model(self) -> None:
        ctx = FakePluginContext(db_path=self.db_path, clock=FakeClock(self.clock.now))
        ctx.config = self._cfg("routes", ROUTES_MM)
        register(ctx)
        lead = "lead-multi-run"
        sid = self._start_via_ctx(
            ctx,
            lead,
            [
                {"name": "m-cont", "role": "worker", "option": "fast"},
                {"name": "m-wave", "role": "worker", "option": "fast"},
            ],
            "Multiple Runs",
        )
        g_cont = f"{marker(sid, 'm-cont')} Continue work"
        g_wave = f"{marker(sid, 'm-wave')} Wave work"

        # Case 1a: same subagent_id via continue — Run 1 reports model-old, Run 2 reports model-new.
        ctx.fire(
            "subagent_start",
            **subagent_start_payload(
                parent_session_id=lead, child_subagent_id="sa-1", child_session_id="cs-1", child_goal=g_cont
            ),
        )
        ctx.fire("subagent_stop", **subagent_stop_payload(parent_session_id=lead, child_session_id="cs-1"))
        ctx.fire(
            "post_tool_call",
            **post_tool_call_payload(
                session_id=lead,
                conversation_id=f"conv-{lead}",
                tool_name="delegate_task",
                args={"tasks": [{"goal": g_cont, "option": "fast"}]},
                result=json.dumps(
                    {
                        "delegation_id": "d-c1",
                        "results": [
                            {
                                "task_index": 0,
                                "subagent_id": "sa-1",
                                "status": "completed",
                                "model": "model-old",
                                "route": {"provider": "p1", "model": "model-old", "reasoning_effort": "low"},
                            }
                        ],
                    }
                ),
            ),
        )
        ctx.fire(
            "subagent_start",
            **subagent_start_payload(
                parent_session_id=lead, child_subagent_id="sa-1", child_session_id="cs-1", child_goal=g_cont
            ),
        )
        ctx.fire("subagent_stop", **subagent_stop_payload(parent_session_id=lead, child_session_id="cs-1"))
        ctx.fire(
            "post_tool_call",
            **post_tool_call_payload(
                session_id=lead,
                conversation_id=f"conv-{lead}",
                tool_name="delegate_task",
                args={"action": "continue", "subagent_id": "sa-1", "message": "part 2"},
                result=json.dumps(
                    {
                        "delegation_id": "d-c2",
                        "results": [
                            {
                                "task_index": 0,
                                "subagent_id": "sa-1",
                                "status": "completed",
                                "model": "model-new",
                                "route": {"provider": "p2", "model": "model-new", "reasoning_effort": "high"},
                            }
                        ],
                    }
                ),
            ),
        )

        # Case 1b: different subagent_id — Run 1 (sa-w1) reports model-old; Run 2 (sa-w2) dispatches `deep`.
        w1_args = self._dispatch_via_hooks(
            ctx,
            lead,
            [{"goal": g_wave, "option": "fast"}],
            spawns=[("sa-w1", "cs-w1", g_wave)],
            delegation_id="d-w1",
            subagent_ids=["sa-w1"],
            fire_post=False,
        )
        ctx.fire("subagent_stop", **subagent_stop_payload(parent_session_id=lead, child_session_id="cs-w1"))
        ctx.fire(
            "post_tool_call",
            **post_tool_call_payload(
                session_id=lead,
                conversation_id=f"conv-{lead}",
                tool_name="delegate_task",
                args=w1_args,
                result=json.dumps(
                    {
                        "delegation_id": "d-w1",
                        "results": [
                            {
                                "task_index": 0,
                                "subagent_id": "sa-w1",
                                "status": "completed",
                                "model": "model-old",
                                "route": {"provider": "p1", "model": "model-old", "reasoning_effort": "low"},
                            }
                        ],
                    }
                ),
            ),
        )
        self._dispatch_via_hooks(
            ctx,
            lead,
            [{"goal": g_wave, "option": "deep"}],
            spawns=[("sa-w2", "cs-w2", g_wave)],
            delegation_id="d-w2",
            subagent_ids=["sa-w2"],
        )
        # Before sa-w2's first request, Run 2 carries None without inheriting sa-w1's model.
        before_w2_req = [
            self._run_tuple(r) for r in self.get_ok(f"/swarms/{sid}")["runs"] if r["member"] == "m-wave"
        ]
        self.assertEqual(before_w2_req, [("model-old", "p1", "low"), (None, None, None)])

        # After sa-w2's first request and deleting `deep` from config, Run 2 holds deep-m/anthropic/high.
        self._fire_first_request(
            ctx,
            child_session_id="cs-w2",
            subagent_id="sa-w2",
            model="deep-m",
            provider="anthropic",
            api_mode="anthropic_messages",
            body={"output_config": {"effort": "high"}},
        )
        self.config = self._cfg("routes", _mmap([_opt("other", "other-m")]))
        body = self.get_ok(f"/swarms/{sid}")
        cont_runs = [self._run_tuple(r) for r in body["runs"] if r["member"] == "m-cont"]
        wave_runs = [self._run_tuple(r) for r in body["runs"] if r["member"] == "m-wave"]
        self.assertEqual(cont_runs, [("model-old", "p1", "low"), ("model-new", "p2", "high")])
        self.assertEqual(wave_runs, [("model-old", "p1", "low"), ("deep-m", "anthropic", "high")])

    def test_model_ids_preserve_high_and_xhigh_suffixes_verbatim_across_reported_and_first_request(
        self,
    ) -> None:
        mm_suffix = _mmap(
            [
                _opt("neon", "gemini-4-neon-xhigh", provider="google", effort="xhigh"),
                _opt("opus", "claude-opus-4-6-high", provider="anthropic", effort="high"),
            ]
        )
        ctx = FakePluginContext(db_path=self.db_path, clock=FakeClock(self.clock.now))
        ctx.config = self._cfg("routes", mm_suffix)
        register(ctx)
        lead = "lead-suffix"
        sid = self._start_via_ctx(
            ctx,
            lead,
            [
                {"name": "m-rep", "role": "worker", "option": "neon"},
                {"name": "m-req", "role": "worker", "option": "opus"},
                {"name": "m-plan", "role": "worker", "option": "neon"},
            ],
            "Suffixes",
        )
        g_rep = f"{marker(sid, 'm-rep')} Reported suffix"
        g_req = f"{marker(sid, 'm-req')} First request suffix"
        rep_args = self._dispatch_via_hooks(
            ctx,
            lead,
            [{"goal": g_rep}],
            spawns=[("sa-rep", "cs-rep", g_rep)],
            delegation_id="d-rep",
            subagent_ids=["sa-rep"],
            fire_post=False,
        )
        ctx.fire("subagent_stop", **subagent_stop_payload(parent_session_id=lead, child_session_id="cs-rep"))
        ctx.fire(
            "post_tool_call",
            **post_tool_call_payload(
                session_id=lead,
                conversation_id=f"conv-{lead}",
                tool_name="delegate_task",
                args=rep_args,
                result=json.dumps(
                    {
                        "delegation_id": "d-rep",
                        "results": [
                            {
                                "task_index": 0,
                                "subagent_id": "sa-rep",
                                "status": "completed",
                                "model": "gemini-4-neon-xhigh",
                                "route": {
                                    "provider": "google",
                                    "model": "gemini-4-neon-xhigh",
                                    "reasoning_effort": "xhigh",
                                },
                            }
                        ],
                    }
                ),
            ),
        )
        self._dispatch_via_hooks(
            ctx,
            lead,
            [{"goal": g_req}],
            spawns=[("sa-req", "cs-req", g_req)],
            delegation_id="d-req",
            subagent_ids=["sa-req"],
        )
        self._fire_first_request(
            ctx,
            child_session_id="cs-req",
            subagent_id="sa-req",
            model="claude-opus-4-6-high",
            provider="anthropic",
            api_mode="anthropic_messages",
            body={"output_config": {"effort": "high"}},
        )

        self.config = self._cfg("routes", mm_suffix)
        body = self.get_ok(f"/swarms/{sid}")
        runs = {r["member"]: self._run_tuple(r) for r in body["runs"]}
        members = {m["name"]: m for m in body["members"]}
        self.assertEqual(runs["m-rep"], ("gemini-4-neon-xhigh", "google", "xhigh"))
        self.assertEqual(runs["m-req"], ("claude-opus-4-6-high", "anthropic", "high"))
        self.assertEqual(members["m-plan"]["option"], "neon")
        self.assertNotIn("m-plan", runs)
        self._assert_no_configured_keys(members)

    def test_continue_runs_never_inherit_prior_run_model_or_effort_across_d1_d2_d3(self) -> None:
        """D1 -> continued D2 before/after request -> continued D3 interrupted before request."""
        mm_high = _mmap(
            [_opt("deep", "deep-m-xhigh", provider="custom", effort=False)],
            reasoning_effort="high",
        )
        mm_low = _mmap(
            [_opt("deep", "deep-m-xhigh", provider="custom", effort=False)],
            reasoning_effort="low",
        )
        ctx = FakePluginContext(db_path=self.db_path, clock=FakeClock(self.clock.now))
        ctx.config = self._cfg("routes", mm_high)
        self.config = ctx.config
        register(ctx)
        lead = "lead-d1-d2-d3"
        sid = self._start_via_ctx(
            ctx,
            lead,
            [{"name": "m-deep", "role": "worker", "option": "deep"}],
            "Continue D1 D2 D3",
        )
        goal = f"{marker(sid, 'm-deep')} Deep work"

        # D1: background dispatch (no reported model), first request with effort `high`, then stop.
        self._dispatch_via_hooks(
            ctx,
            lead,
            [{"goal": goal}],
            spawns=[("sa-deep", "cs-deep", goal)],
            delegation_id="d-1",
            subagent_ids=["sa-deep"],
        )
        self._fire_first_request(
            ctx,
            child_session_id="cs-deep",
            subagent_id="sa-deep",
            model="deep-m-xhigh",
            provider="custom",
            base_url="https://api.example.test/v1",
            effort="high",
        )
        ctx.fire(
            "subagent_stop",
            **subagent_stop_payload(
                parent_session_id=lead,
                child_session_id="cs-deep",
                child_status="completed",
            ),
        )
        d1_body = self.get_ok(f"/swarms/{sid}")
        d1_runs = [r for r in d1_body["runs"] if r["member"] == "m-deep"]
        self.assertEqual([self._run_tuple(r) for r in d1_runs], [("deep-m-xhigh", "custom", "high")])
        self.assertEqual((d1_runs[0]["requested_option"], d1_runs[0]["end_status"]), ("deep", "completed"))

        # D2: `continue` on same subagent_id with effort changed to `low`; before first request -> None.
        ctx.config = self._cfg("routes", mm_low)
        self.config = ctx.config
        d2_args, _ = ctx.apply_tool_request(
            "delegate_task",
            {"action": "continue", "subagent_id": "sa-deep", "message": "part 2"},
            session_id=lead,
            conversation_id=f"conv-{lead}",
            task_id="lead-turn-2",
        )
        ctx.fire(
            "subagent_start",
            **subagent_start_payload(
                parent_session_id=lead,
                child_subagent_id="sa-deep",
                child_session_id="cs-deep",
                child_goal=goal,
            ),
        )
        ctx.fire(
            "post_tool_call",
            **post_tool_call_payload(
                session_id=lead,
                conversation_id=f"conv-{lead}",
                tool_name="delegate_task",
                args=d2_args,
                result=json.dumps({"delegation_id": "d-2", "subagent_ids": ["sa-deep"]}),
            ),
        )
        d2_before = self.get_ok(f"/swarms/{sid}")
        d2_before_runs = [r for r in d2_before["runs"] if r["member"] == "m-deep"]
        self.assertEqual(
            [self._run_tuple(r) for r in d2_before_runs],
            [("deep-m-xhigh", "custom", "high"), (None, None, None)],
        )
        self.assertEqual(d2_before_runs[-1]["subagent_id"], "sa-deep")
        self.assertIsNone(d2_before_runs[-1]["end_status"])

        # D2's first request arrives with effort `low`: D1 keeps `high`, D2 gets `low`.
        self._fire_first_request(
            ctx,
            child_session_id="cs-deep",
            subagent_id="sa-deep",
            model="deep-m-xhigh",
            provider="custom",
            base_url="https://api.example.test/v1",
            effort="low",
        )
        d2_after = self.get_ok(f"/swarms/{sid}")
        d2_after_runs = [r for r in d2_after["runs"] if r["member"] == "m-deep"]
        self.assertEqual(
            [self._run_tuple(r) for r in d2_after_runs],
            [("deep-m-xhigh", "custom", "high"), ("deep-m-xhigh", "custom", "low")],
        )
        ctx.fire(
            "subagent_stop",
            **subagent_stop_payload(
                parent_session_id=lead,
                child_session_id="cs-deep",
                child_status="completed",
            ),
        )

        # D3: `continue` on same subagent_id, interrupted before any API request -> None (not D2's `low`).
        d3_args, _ = ctx.apply_tool_request(
            "delegate_task",
            {"action": "continue", "subagent_id": "sa-deep", "message": "part 3"},
            session_id=lead,
            conversation_id=f"conv-{lead}",
            task_id="lead-turn-3",
        )
        ctx.fire(
            "subagent_start",
            **subagent_start_payload(
                parent_session_id=lead,
                child_subagent_id="sa-deep",
                child_session_id="cs-deep",
                child_goal=goal,
            ),
        )
        ctx.fire(
            "post_tool_call",
            **post_tool_call_payload(
                session_id=lead,
                conversation_id=f"conv-{lead}",
                tool_name="delegate_task",
                args=d3_args,
                result=json.dumps({"delegation_id": "d-3", "subagent_ids": ["sa-deep"]}),
            ),
        )
        ctx.fire(
            "subagent_stop",
            **subagent_stop_payload(
                parent_session_id=lead,
                child_session_id="cs-deep",
                child_status="interrupted",
            ),
        )
        d3_body = self.get_ok(f"/swarms/{sid}")
        d3_runs = [r for r in d3_body["runs"] if r["member"] == "m-deep"]
        self.assertEqual(
            [self._run_tuple(r) for r in d3_runs],
            [
                ("deep-m-xhigh", "custom", "high"),
                ("deep-m-xhigh", "custom", "low"),
                (None, None, None),
            ],
        )
        self.assertEqual([r["subagent_id"] for r in d3_runs], ["sa-deep", "sa-deep", "sa-deep"])
        self.assertEqual([r["end_status"] for r in d3_runs], ["completed", "completed", "interrupted"])
        self._assert_no_configured_keys({m["name"]: m for m in d3_body["members"]})


if __name__ == "__main__":
    unittest.main()
