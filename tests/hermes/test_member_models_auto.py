"""Isolated end-to-end acceptance tests for auto Member models on model_map."""

from __future__ import annotations

import argparse
import io
import json
import unittest
from contextlib import redirect_stderr, redirect_stdout
from typing import Any

from swarm_board.api.handlers import ApiContext, dispatch
from tests.hermes.fake_ctx import post_tool_call_payload
from tests.hermes.test_hooks import HookTestCase, _background
from tests.hermes.test_tools import START_DIRECTIVE_NOTE_EN, without_thread_warnings


def _opt(name: str, model: str) -> dict[str, Any]:
    return {"name": name, "description": f"{name} route", "model": model, "provider": "example"}


def _model_map(options: list[dict[str, Any]], *, default: str | None = None) -> dict[str, Any]:
    settings: dict[str, Any] = {"options": options}
    if default is not None:
        settings["default"] = default
    return {"backend": "model_map", "backends": {"model_map": settings}}


def _member(name: str, *, option: str | None = None) -> dict[str, Any]:
    spec: dict[str, Any] = {"name": name, "role": "scout", "brief": f"Complete slice for {name}."}
    if option is not None:
        spec["option"] = option
    return spec


def _obey_envelope(envelope: dict[str, Any]) -> dict[str, Any]:
    task: dict[str, Any] = {"goal": f"{envelope['header']} Execute slice."}
    if envelope["option"] is not None:
        task["option"] = envelope["option"]
    return task


def _task_with_option(envelope: dict[str, Any], option: str | None = None) -> dict[str, Any]:
    task: dict[str, Any] = {"goal": f"{envelope['header']} Execute slice."}
    if option is not None:
        task["option"] = option
    return task


class TestMemberModelsAutoE2E(HookTestCase):
    """End-to-end start -> envelope -> middleware -> Run/API/CLI/History flow for auto Member models."""

    def _api(self) -> ApiContext:
        return ApiContext(
            db_path=self.db_path,
            config_reader=self.ctx.swarm_board_config_reader,
            clock=self.ctx.clock,
        )

    def _get(self, path: str, query: dict[str, str] | None = None) -> dict[str, Any]:
        resp = dispatch(self._api(), "GET", path, query or {})
        self.assertEqual(resp.status, 200, resp.body)
        return resp.body

    def _doctor(self) -> list[str]:
        setup_fn, handler = self.ctx.cli_commands["swarm-board"]
        parser = argparse.ArgumentParser(prog="hermes swarm-board")
        setup_fn(parser)
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            args = parser.parse_args(["doctor"])
            rc = handler(args)
        self.assertEqual(rc, 0, err.getvalue())
        self.assertEqual(err.getvalue(), "")
        return out.getvalue().splitlines()

    def _admin(self, lead: str, args: dict[str, Any]) -> dict[str, Any]:
        res = self.ctx.call_as_lead("swarm_admin", args, session_id=lead, conversation_id=lead)
        self.assertTrue(res["ok"], res)
        return res

    def _apply(self, lead: str, tasks: list[dict[str, Any]]) -> tuple[dict[str, Any], list[dict[str, str]]]:
        return self.ctx.apply_tool_request(
            "delegate_task",
            {"tasks": tasks},
            session_id=lead,
            conversation_id=lead,
            task_id="lead-turn-uuid",
        )

    def _post_delegate(
        self,
        lead: str,
        args: dict[str, Any],
        delegation_id: str,
        subagent_ids: list[str],
    ) -> None:
        self.ctx.fire(
            "post_tool_call",
            **post_tool_call_payload(
                session_id=lead,
                conversation_id=lead,
                tool_name="delegate_task",
                args=args,
                result=_background(delegation_id, subagent_ids),
            ),
        )

    def _assert_health_auto_routes(self, *, default_route: str | None) -> None:
        health = self._get("/health")
        self.assertEqual(health["config"]["member_models"], "auto")
        self.assertEqual(health["member_models_effective"], "routes")
        self.assertIs(health["member_models_available"], True)
        self.assertEqual(health["member_models_reason"], "routes")
        self.assertIsNone(health["member_models_message"])
        self.assertEqual(health["default_route"], default_route)
        self.assertIs(health["model_routes"], True)

    def _assert_doctor_auto_routes(self, *, expected_default_line: str) -> None:
        lines = self._doctor()
        self.assertIn("  member_models: auto (routes)", lines)
        idx = lines.index("  member_models: auto (routes)")
        self.assertEqual(
            lines[idx : idx + 3],
            [
                "  member_models: auto (routes)",
                "  member_models_available: true (routes)",
                expected_default_line,
            ],
        )

    def _assert_detail_routes(
        self,
        swarm_id: str,
        *,
        expected_members: dict[str, tuple[str | None, bool, str | None]],
        expected_runs: dict[str, tuple[str, str | None, bool]],
    ) -> None:
        detail = self._get(f"/swarms/{swarm_id}")
        members = {
            row["name"]: (row["option"], row["dispatch_recorded"], row["dispatch_option"])
            for row in detail["members"]
            if row["name"] in expected_members
        }
        self.assertEqual(members, expected_members)
        runs = {
            row["member"]: (row["subagent_id"], row["requested_option"], row["route_settled"])
            for row in detail["runs"]
            if row["member"] in expected_runs
        }
        self.assertEqual(runs, expected_runs)

    def _assert_wave_audit(
        self,
        swarm_id: str,
        action: str,
        *,
        members: list[str],
        options: list[str | None],
    ) -> None:
        raw = self._get(f"/swarms/{swarm_id}/raw")
        raw_events = [event["detail"] for event in raw["audit_events"] if event["action"] == action]
        self.assertEqual(len(raw_events), 1, raw_events)

        activity = self._get("/activity", {"swarm_id": swarm_id})
        activity_events = [event["detail"] for event in activity["events"] if event["action"] == action]
        self.assertEqual(activity_events, raw_events)

        event = raw_events[0]
        self.assertEqual(
            (
                event["member_models"],
                event["member_models_effective"],
                event["members"],
                event["options"],
            ),
            ("auto", "routes", members, options),
        )

    def _run_path_a_obeys_envelopes(
        self,
        lead: str,
        swarm_id: str,
        envelopes: list[dict[str, Any]],
    ) -> None:
        tasks = [_obey_envelope(env) for env in envelopes]
        before = json.dumps({"tasks": tasks}, sort_keys=False)
        after, trace = self._apply(lead, tasks)
        self.assertEqual(trace, [])
        self.assertEqual(json.dumps(after, sort_keys=False), before)
        self.assertEqual(after["tasks"][0]["option"], "fast")
        self.assertNotIn("option", after["tasks"][1])

        self.spawn("sa_1", "cs_1", parent=lead, goal=after["tasks"][0]["goal"])
        self.spawn("sa_2", "cs_2", parent=lead, goal=after["tasks"][1]["goal"])
        self._assert_detail_routes(
            swarm_id,
            expected_members={
                "fitted": ("fast", False, None),
                "fallback": (None, False, None),
            },
            expected_runs={
                "fitted": ("sa_1", "fast", True),
                "fallback": ("sa_2", None, True),
            },
        )

        self._post_delegate(lead, after, "deleg_path_a", ["sa_1", "sa_2"])
        self._assert_detail_routes(
            swarm_id,
            expected_members={
                "fitted": ("fast", True, "fast"),
                "fallback": (None, True, None),
            },
            expected_runs={
                "fitted": ("sa_1", "fast", True),
                "fallback": ("sa_2", None, True),
            },
        )

    def _run_path_b_mistaken_wave_enlist(
        self,
        lead: str,
        swarm_id: str,
        expected_note: str,
    ) -> None:
        enlisted = self._admin(
            lead,
            {
                "action": "enlist",
                "members": [_member("fitted-w2", option="fast"), _member("fallback-w2", option="ghost")],
            },
        )
        self.assertEqual(enlisted["notes"], [expected_note])
        self.assertEqual(
            without_thread_warnings(enlisted["warnings"]),
            ["@fallback-w2: route 'ghost' is not configured; it runs on the default route 'general'."],
        )
        envelopes = enlisted["brief_envelopes"]
        self.assertEqual(
            [(env["member"], env["option"]) for env in envelopes],
            [("fitted-w2", "fast"), ("fallback-w2", None)],
        )

        # Lead mistakenly omits "fast" for fitted-w2 and forwards unknown "ghost" for fallback-w2.
        mistaken_tasks = [
            _task_with_option(envelopes[0]),
            _task_with_option(envelopes[1], "ghost"),
        ]
        after, trace = self._apply(lead, mistaken_tasks)
        self.assertEqual(after["tasks"][0]["option"], "fast")
        self.assertNotIn("option", after["tasks"][1])
        self.assertEqual(
            trace,
            [
                {
                    "source": "swarm-board",
                    "reason": (
                        "Member models 'auto (routes)': @fitted-w2 none -> fast, @fallback-w2 ghost -> none"
                    ),
                }
            ],
        )

        self.spawn("sa_3", "cs_3", parent=lead, goal=after["tasks"][0]["goal"])
        self.spawn("sa_4", "cs_4", parent=lead, goal=after["tasks"][1]["goal"])
        self._assert_detail_routes(
            swarm_id,
            expected_members={
                "fitted-w2": ("fast", False, None),
                "fallback-w2": (None, False, None),
            },
            expected_runs={
                "fitted-w2": ("sa_3", "fast", True),
                "fallback-w2": ("sa_4", None, True),
            },
        )

        self._post_delegate(lead, after, "deleg_path_b", ["sa_3", "sa_4"])
        self._assert_detail_routes(
            swarm_id,
            expected_members={
                "fitted-w2": ("fast", True, "fast"),
                "fallback-w2": (None, True, None),
            },
            expected_runs={
                "fitted-w2": ("sa_3", "fast", True),
                "fallback-w2": ("sa_4", None, True),
            },
        )
        self._assert_wave_audit(
            swarm_id,
            "enlist",
            members=["fitted-w2", "fallback-w2"],
            options=["fast", None],
        )

    def test_unset_model_map_two_member_start_envelope_middleware_and_recorded_detail(self) -> None:
        self.ctx.config = {
            "timezone": "UTC",
            "model": {"default": "model-lead-1", "provider": "example"},
            "delegation": _model_map(
                [_opt("general", "model-general-1"), _opt("fast", "model-fast-1")],
                default="general",
            ),
        }
        self.assertNotIn("plugins", self.ctx.config)
        self.assertIsNone(self.ctx.get_config("member_models"))

        self._assert_health_auto_routes(default_route="general")
        self._assert_doctor_auto_routes(expected_default_line="  default route: general")

        lead = "lead-auto-e2e-default"
        expected_note = (
            "Member models is 'auto' (routes): Members are fitted to configured routes by name "
            "and description; a Member without a fitting route runs on the default route 'general'."
        )
        started = self._admin(
            lead,
            {
                "action": "start",
                "title": "Release checklist",
                "members": [_member("fitted", option="fast"), _member("fallback", option="ghost")],
            },
        )
        swarm_id = str(started["swarm_id"])
        self.assertEqual(started["notes"], [START_DIRECTIVE_NOTE_EN, expected_note])
        self.assertEqual(
            started["warnings"],
            ["@fallback: route 'ghost' is not configured; it runs on the default route 'general'."],
        )
        self.assertEqual(
            [(env["member"], env["option"]) for env in started["brief_envelopes"]],
            [("fitted", "fast"), ("fallback", None)],
        )

        self._run_path_a_obeys_envelopes(lead, swarm_id, started["brief_envelopes"])
        self._assert_wave_audit(
            swarm_id,
            "swarm_start",
            members=["fitted", "fallback"],
            options=["fast", None],
        )
        self._run_path_b_mistaken_wave_enlist(lead, swarm_id, expected_note)

    def test_unset_model_map_without_marked_default_never_invents_route(self) -> None:
        self.ctx.config = {
            "timezone": "UTC",
            "model": {"default": "model-lead-1", "provider": "example"},
            "delegation": _model_map([_opt("alpha", "model-alpha-1"), _opt("beta", "model-beta-1")]),
        }
        self.assertNotIn("plugins", self.ctx.config)
        self.assertIsNone(self.ctx.get_config("member_models"))

        self._assert_health_auto_routes(default_route=None)
        self._assert_doctor_auto_routes(expected_default_line="  default route: none (the Lead's model)")

        lead = "lead-auto-e2e-no-default"
        expected_note = (
            "Member models is 'auto' (routes): Members are fitted to configured routes by name "
            "and description; a Member without a fitting route runs on the Lead's model."
        )
        started = self._admin(
            lead,
            {
                "action": "start",
                "title": "Billing retries",
                "members": [_member("fitted", option="alpha"), _member("fallback", option="unknown")],
            },
        )
        swarm_id = str(started["swarm_id"])
        envelopes = started["brief_envelopes"]
        self.assertEqual(
            [(env["member"], env["option"]) for env in envelopes],
            [("fitted", "alpha"), ("fallback", None)],
        )
        self.assertEqual(
            started["warnings"],
            ["@fallback: route 'unknown' is not configured; it runs on the Lead's model."],
        )
        self.assertEqual(started["notes"], [START_DIRECTIVE_NOTE_EN, expected_note])

        # Envelope-obeying dispatch stays a no-op with no invented default route.
        obey_tasks = [_obey_envelope(env) for env in envelopes]
        obey_before = json.dumps({"tasks": obey_tasks}, sort_keys=False)
        obey_after, obey_trace = self._apply(lead, obey_tasks)
        self.assertEqual(obey_trace, [])
        self.assertEqual(json.dumps(obey_after, sort_keys=False), obey_before)
        self.assertNotIn("option", obey_after["tasks"][1])

        # Forwarding an unknown route keeps "alpha" and strips "unknown" without inventing "general"
        # or falling back to the first configured route.
        after, trace = self._apply(
            lead,
            [_task_with_option(envelopes[0], "alpha"), _task_with_option(envelopes[1], "unknown")],
        )
        self.assertEqual(after["tasks"][0]["option"], "alpha")
        self.assertNotIn("option", after["tasks"][1])
        self.assertEqual(
            trace,
            [
                {
                    "source": "swarm-board",
                    "reason": "Member models 'auto (routes)': @fallback unknown -> none",
                }
            ],
        )

        self.spawn("sa_nd_1", "cs_nd_1", parent=lead, goal=after["tasks"][0]["goal"])
        self.spawn("sa_nd_2", "cs_nd_2", parent=lead, goal=after["tasks"][1]["goal"])
        self._post_delegate(lead, after, "deleg_no_default", ["sa_nd_1", "sa_nd_2"])
        self._assert_detail_routes(
            swarm_id,
            expected_members={
                "fitted": ("alpha", True, "alpha"),
                "fallback": (None, True, None),
            },
            expected_runs={
                "fitted": ("sa_nd_1", "alpha", True),
                "fallback": ("sa_nd_2", None, True),
            },
        )
        self._assert_wave_audit(
            swarm_id,
            "swarm_start",
            members=["fitted", "fallback"],
            options=["alpha", None],
        )


if __name__ == "__main__":
    unittest.main()
