"""Admin start/enlist route resolution, envelopes, warnings, notes, and History tests."""

from __future__ import annotations

import unittest
from typing import Any

from swarm_board import register
from swarm_board.core import SwarmBoard
from swarm_board.core.member_models import resolve_member_route
from swarm_board.hermes.config import remember_lead_model
from swarm_board.hermes.hooks import _storage_scope
from tests.hermes.test_tools import START_DIRECTIVE_NOTE_EN, PluginTestCase, without_thread_warnings


def _opt(name: str, model: str, effort: str | None = None) -> dict[str, Any]:
    entry: dict[str, Any] = {"name": name, "description": f"{name} route", "model": model, "provider": "p"}
    return {**entry, "reasoning_effort": effort} if effort is not None else entry


def _model_map(default: str, options: list[dict[str, Any]]) -> dict[str, Any]:
    return {"backend": "model_map", "backends": {"model_map": {"default": default, "options": options}}}


def _m1() -> dict[str, Any]:
    return _model_map("general", [_opt("general", "gen-m"), _opt("fast", "fast-m")])


def _m2() -> dict[str, Any]:
    return _model_map("fast", [_opt("fast", "fast-m"), _opt("deep", "lead-m", "xhigh")])


def _no_job(member: str, runs_on: str = "the subagent model") -> str:
    return (
        f"@{member}: 'fast' is neither a route nor a job of the plugin; it runs on {runs_on}. "
        'swarm_admin(action="routes") lists the jobs.'
    )


def _scout(name: str, *, option: str | None = None, brief: str | None = "Work.") -> dict[str, Any]:
    item: dict[str, Any] = {"name": name, "role": "scout"}
    if option is not None:
        item["option"] = option
    if brief is not None:
        item["brief"] = brief
    return item


class TestMemberModelsAdmin(PluginTestCase):
    def setUp(self) -> None:
        super().setUp()
        register(self.ctx)
        self.lead = f"lead-mm-{self._testMethodName}"

    def _admin(self, args: dict[str, Any]) -> dict[str, Any]:
        return self.ctx.call_as_lead("swarm_admin", args, session_id=self.lead, conversation_id=self.lead)

    def _start(self, members: list[dict[str, Any]], title: str = "T") -> dict[str, Any]:
        res = self._admin({"action": "start", "title": title, "members": members})
        self.assertTrue(res["ok"], res)
        return res

    def _enlist(self, members: list[dict[str, Any]]) -> dict[str, Any]:
        res = self._admin({"action": "enlist", "members": members})
        self.assertTrue(res["ok"], res)
        return res

    def _audit(self, swarm_id: str) -> dict[str, dict[str, Any]]:
        board = SwarmBoard(self.ctx.db_path, clock=self.ctx.clock)
        return {e.action: e.detail for e in board.list_audit_events(swarm_id=swarm_id, order="asc")}

    def _audit_list(self, swarm_id: str, action: str) -> list[dict[str, Any]]:
        board = SwarmBoard(self.ctx.db_path, clock=self.ctx.clock)
        return [
            e.detail for e in board.list_audit_events(swarm_id=swarm_id, order="asc") if e.action == action
        ]

    def _clear_member_models(self) -> None:
        settings = (
            self.ctx.config.get("plugins", {})
            .get("entries", {})
            .get(self.ctx.plugin_id, {})
            .get("settings", {})
        )
        if isinstance(settings, dict):
            settings.pop("member_models", None)

    def _assert_option_after_hint(self, env: dict[str, Any]) -> None:
        keys = list(env)
        self.assertEqual(keys.index("option"), keys.index("option_hint") + 1, keys)

    def test_main_on_m2_uses_remembered_model_over_config_default(self) -> None:
        self.ctx.set_setting("member_models", "main")
        self.ctx.config["delegation"] = _m2()
        self.ctx.config["model"] = {"default": "fast-m"}

        # Before a remembered runtime model, model.default ("fast-m") matches "fast".
        cfg_only = self._start([_scout("ss0")], title="Cfg")
        self.assertEqual(cfg_only["brief_envelopes"][0]["option"], "fast")
        self.assertTrue(self._admin({"action": "close"})["ok"])

        # Remembered Lead model ("lead-m") wins over model.default ("fast-m") and picks "deep".
        remember_lead_model(_storage_scope(self.ctx), self.lead, "lead-m")
        note = (
            "Members run on route 'deep' (lead-m, effort xhigh); "
            "the effort comes from the route, not the main model."
        )
        started = self._start([_scout("ss1", option="fast")], title="Main M2")
        env = started["brief_envelopes"][0]
        self._assert_option_after_hint(env)
        self.assertEqual((env["option_hint"], env["option"]), ("fast", "deep"))
        self.assertEqual((started["warnings"], started["notes"]), ([], [START_DIRECTIVE_NOTE_EN, note]))

        enlisted = self._enlist([_scout("ss2")])
        env2 = enlisted["brief_envelopes"][0]
        self._assert_option_after_hint(env2)
        self.assertEqual((env2["option_hint"], env2["option"]), (None, "deep"))
        self.assertEqual((without_thread_warnings(enlisted["warnings"]), enlisted["notes"]), ([], [note]))

        audit = self._audit(started["swarm_id"])
        for action, names in (("swarm_start", ["ss1"]), ("enlist", ["ss2"])):
            d = audit[action]
            self.assertEqual(
                (d["member_models"], d["member_models_effective"], d["members"], d["options"]),
                ("main", "main", names, ["deep"]),
            )

    def test_routes_on_m1_warns_without_refusing_and_enlist_reads_live_config(self) -> None:
        self.ctx.set_setting("member_models", "routes")
        self.ctx.config["delegation"] = _m1()

        started = self._start(
            [_scout("m-ok", option="fast"), _scout("m-bad", option="nope"), _scout("m-none")]
        )
        self.assertEqual(started["notes"], [START_DIRECTIVE_NOTE_EN])
        for env in started["brief_envelopes"]:
            self._assert_option_after_hint(env)
        self.assertEqual(
            [(e["member"], e["option_hint"], e["option"]) for e in started["brief_envelopes"]],
            [("m-ok", "fast", "fast"), ("m-bad", "nope", None), ("m-none", None, None)],
        )
        self.assertEqual(
            started["warnings"],
            [
                "@m-bad: route 'nope' is not configured; it runs on the default route 'general'.",
                "@m-none has no route; it runs on the default route 'general'.",
            ],
        )
        status = self._admin({"action": "status"})
        self.assertTrue(status["ok"], status)
        self.assertTrue({"m-ok", "m-bad", "m-none"} <= {m["name"] for m in status["roster"]})

        self.ctx.config["delegation"]["backends"]["model_map"]["options"].append(_opt("review", "rev-m"))
        enlisted = self._enlist([_scout("m-live", option="review")])
        self.assertEqual((without_thread_warnings(enlisted["warnings"]), enlisted["notes"]), ([], []))
        self.assertEqual(enlisted["brief_envelopes"][0]["option"], "review")

        audit = self._audit(started["swarm_id"])
        s, e = audit["swarm_start"], audit["enlist"]
        self.assertEqual(
            (s["member_models"], s["member_models_effective"], s["members"], s["options"]),
            ("routes", "routes", ["m-ok", "m-bad", "m-none"], ["fast", None, None]),
        )
        self.assertEqual(
            (e["member_models"], e["member_models_effective"], e["members"], e["options"]),
            ("routes", "routes", ["m-live"], ["review"]),
        )

    def test_subagents_mode_on_m1_and_d1_adds_no_route_warning(self) -> None:
        self.ctx.set_setting("member_models", "subagents")
        self.ctx.config["delegation"] = _m1()
        with_brief = self._start([_scout("ss1", option="fast")])
        self.assertIsNone(with_brief["brief_envelopes"][0]["option"])
        self.assertEqual((with_brief["warnings"], with_brief["notes"]), ([], [START_DIRECTIVE_NOTE_EN]))
        s1_detail = self._audit(with_brief["swarm_id"])["swarm_start"]
        self.assertEqual(
            (s1_detail["member_models"], s1_detail["member_models_effective"]),
            ("subagents", "subagents"),
        )
        self.assertTrue(self._admin({"action": "close"})["ok"])

        self.ctx.config["delegation"] = {"backend": "default", "model": "sub-m"}
        no_brief = self._start([_scout("ss2", option="fast", brief=None)])
        self.assertIsNone(no_brief["brief_envelopes"][0]["option"])
        self.assertEqual(no_brief["notes"], [START_DIRECTIVE_NOTE_EN])
        self.assertEqual(no_brief["warnings"], [_no_job("ss2")])
        s2_detail = self._audit(no_brief["swarm_id"])["swarm_start"]
        self.assertEqual(
            (s2_detail["member_models"], s2_detail["member_models_effective"]),
            ("subagents", "subagents"),
        )

    def test_mode_warnings_emitted_once_for_multiple_members(self) -> None:
        cases = (
            (
                "main",
                {"backend": "default", "model": "sub-m"},
                "Member models is 'main', but delegation.model pins every subagent to sub-m. "
                "Members run on the subagent model. Clear delegation.model and delegation.provider "
                "(Settings \u25b8 Model \u25b8 Subagents) to follow the main model.",
            ),
            (
                "routes",
                {"backend": "default"},
                "Member models is 'routes', but delegation.backend is 'default'. "
                "Members run on the subagent model. Turn on model routes "
                "(hermes delegation config) and start a new session.",
            ),
        )
        for mode, delegation, expected in cases:
            with self.subTest(mode=mode):
                self.ctx.set_setting("member_models", mode)
                self.ctx.config["delegation"] = delegation
                started = self._start([_scout("ss1", option="fast"), _scout("ss2")])
                try:
                    self.assertEqual([e["option"] for e in started["brief_envelopes"]], [None, None])
                    self.assertEqual(
                        (started["warnings"], started["notes"]),
                        ([expected, _no_job("ss1")], [START_DIRECTIVE_NOTE_EN]),
                    )
                finally:
                    self.assertTrue(self._admin({"action": "close"})["ok"])

    def test_main_on_profile_routes_leaves_option_none(self) -> None:
        self.ctx.set_setting("member_models", "main")
        self.ctx.config["delegation"] = {"backend": "profile_routes"}
        started = self._start([_scout("ss1", option="fast")])
        self.assertIsNone(started["brief_envelopes"][0]["option"])

    def test_auto_on_model_map_with_default_returns_note_warnings_envelopes_and_history(self) -> None:
        expected_note = (
            "Member models is 'auto' (routes): Members are fitted to configured routes by name and "
            "description; a Member without a fitting route runs on the default route 'general'."
        )
        # Lead note stays in start/enlist notes and never leaks into MemberRoute.info (pane notice).
        self.assertIsNone(resolve_member_route("auto", _m1(), None).info)

        for setting in (None, "auto"):
            with self.subTest(setting=setting):
                if setting is None:
                    self._clear_member_models()
                else:
                    self.ctx.set_setting("member_models", setting)
                self.ctx.config["delegation"] = _m1()
                started = self._start(
                    [_scout("m-ok", option="fast"), _scout("m-bad", option="nope"), _scout("m-none")],
                    title="Auto M1",
                )
                try:
                    for env in started["brief_envelopes"]:
                        self._assert_option_after_hint(env)
                    self.assertEqual(started["notes"], [START_DIRECTIVE_NOTE_EN, expected_note])
                    self.assertEqual(
                        [(e["member"], e["option_hint"], e["option"]) for e in started["brief_envelopes"]],
                        [("m-ok", "fast", "fast"), ("m-bad", "nope", None), ("m-none", None, None)],
                    )
                    self.assertEqual(
                        started["warnings"],
                        [
                            "@m-bad: route 'nope' is not configured; it runs on the default route 'general'.",
                            "@m-none has no route; it runs on the default route 'general'.",
                        ],
                    )

                    enlisted = self._enlist(
                        [_scout("mm-w2", option="fast"), _scout("m-w2-bad", option="missing")]
                    )
                    self.assertEqual(enlisted["notes"], [expected_note])
                    self.assertEqual(
                        [(e["member"], e["option_hint"], e["option"]) for e in enlisted["brief_envelopes"]],
                        [("mm-w2", "fast", "fast"), ("m-w2-bad", "missing", None)],
                    )
                    self.assertEqual(
                        without_thread_warnings(enlisted["warnings"]),
                        [
                            "@m-w2-bad: route 'missing' is not configured; "
                            "it runs on the default route 'general'."
                        ],
                    )

                    audit = self._audit(started["swarm_id"])
                    s, e = audit["swarm_start"], audit["enlist"]
                    self.assertEqual(
                        (s["member_models"], s["member_models_effective"], s["members"], s["options"]),
                        ("auto", "routes", ["m-ok", "m-bad", "m-none"], ["fast", None, None]),
                    )
                    self.assertEqual(
                        (e["member_models"], e["member_models_effective"], e["members"], e["options"]),
                        ("auto", "routes", ["mm-w2", "m-w2-bad"], ["fast", None]),
                    )
                finally:
                    self.assertTrue(self._admin({"action": "close"})["ok"])

    def test_auto_on_model_map_without_default_notes_lead_model_fallback_on_start_and_enlist(self) -> None:
        self.ctx.set_setting("member_models", "auto")
        self.ctx.config["delegation"] = {
            "backend": "model_map",
            "backends": {"model_map": {"options": [_opt("fast", "fast-m"), _opt("deep", "deep-m")]}},
        }
        expected_note = (
            "Member models is 'auto' (routes): Members are fitted to configured routes by name and "
            "description; a Member without a fitting route runs on the Lead's model."
        )
        started = self._start(
            [_scout("m-ok", option="fast"), _scout("m-bad", option="nope"), _scout("m-none")],
            title="Auto No Default",
        )
        self.assertEqual(started["notes"], [START_DIRECTIVE_NOTE_EN, expected_note])
        self.assertEqual(
            [(e["member"], e["option_hint"], e["option"]) for e in started["brief_envelopes"]],
            [("m-ok", "fast", "fast"), ("m-bad", "nope", None), ("m-none", None, None)],
        )
        self.assertEqual(
            started["warnings"],
            [
                "@m-bad: route 'nope' is not configured; it runs on the Lead's model.",
                "@m-none has no route; it runs on the Lead's model.",
            ],
        )

        enlisted = self._enlist([_scout("mm-w2", option="deep"), _scout("m-w2-none")])
        self.assertEqual(enlisted["notes"], [expected_note])
        self.assertEqual(
            [(e["member"], e["option_hint"], e["option"]) for e in enlisted["brief_envelopes"]],
            [("mm-w2", "deep", "deep"), ("m-w2-none", None, None)],
        )
        self.assertEqual(
            without_thread_warnings(enlisted["warnings"]),
            ["@m-w2-none has no route; it runs on the Lead's model."],
        )

        audit = self._audit(started["swarm_id"])
        s, e = audit["swarm_start"], audit["enlist"]
        self.assertEqual(
            (s["member_models"], s["member_models_effective"], s["members"], s["options"]),
            ("auto", "routes", ["m-ok", "m-bad", "m-none"], ["fast", None, None]),
        )
        self.assertEqual(
            (e["member_models"], e["member_models_effective"], e["members"], e["options"]),
            ("auto", "routes", ["mm-w2", "m-w2-none"], ["deep", None]),
        )

    def test_auto_off_model_map_acts_as_subagents_with_no_notes_or_route_warnings(self) -> None:
        cases: tuple[tuple[str, str | None, dict[str, Any]], ...] = (
            ("default", None, {"backend": "default", "model": "sub-m"}),
            ("absent", None, {}),
            ("profile_routes", "auto", {"backend": "profile_routes"}),
        )
        for label, setting, delegation in cases:
            with self.subTest(backend=label):
                if setting is None:
                    self._clear_member_models()
                else:
                    self.ctx.set_setting("member_models", setting)
                self.ctx.config["delegation"] = delegation
                started = self._start([_scout("ss1", option="fast"), _scout("ss2")], title=f"Auto {label}")
                try:
                    self.assertEqual(
                        (started["warnings"], started["notes"]), ([_no_job("ss1")], [START_DIRECTIVE_NOTE_EN])
                    )
                    self.assertEqual(
                        [(e["member"], e["option_hint"], e["option"]) for e in started["brief_envelopes"]],
                        [("ss1", "fast", None), ("ss2", None, None)],
                    )
                    enlisted = self._enlist([_scout("ss3", option="fast")])
                    self.assertEqual(
                        (without_thread_warnings(enlisted["warnings"]), enlisted["notes"]),
                        ([_no_job("ss3")], []),
                    )
                    self.assertEqual(
                        [(e["member"], e["option_hint"], e["option"]) for e in enlisted["brief_envelopes"]],
                        [("ss3", "fast", None)],
                    )
                    audit = self._audit(started["swarm_id"])
                    s, e = audit["swarm_start"], audit["enlist"]
                    self.assertEqual(
                        (s["member_models"], s["member_models_effective"], s["members"], s["options"]),
                        ("auto", "subagents", ["ss1", "ss2"], [None, None]),
                    )
                    self.assertEqual(
                        (e["member_models"], e["member_models_effective"], e["members"], e["options"]),
                        ("auto", "subagents", ["ss3"], [None]),
                    )
                finally:
                    self.assertTrue(self._admin({"action": "close"})["ok"])

    def test_auto_live_backend_switch_between_waves_preserves_history(self) -> None:
        self._clear_member_models()
        self.ctx.config["delegation"] = _m1()
        wave1 = self._start([_scout("ww1", option="fast")], title="Switch")
        self.assertEqual(
            wave1["notes"],
            [
                START_DIRECTIVE_NOTE_EN,
                "Member models is 'auto' (routes): Members are fitted to configured routes by name and "
                "description; a Member without a fitting route runs on the default route 'general'.",
            ],
        )
        self.assertEqual(wave1["brief_envelopes"][0]["option"], "fast")

        # Switch delegation.backend off model_map before Wave 2 enlist.
        self.ctx.config["delegation"] = {"backend": "default"}
        wave2 = self._enlist([_scout("ww2", option="fast")])
        self.assertEqual((without_thread_warnings(wave2["warnings"]), wave2["notes"]), ([_no_job("ww2")], []))
        self.assertIsNone(wave2["brief_envelopes"][0]["option"])

        # Switch back to model_map with a different default route before Wave 3 enlist.
        self.ctx.config["delegation"] = _model_map("fast", [_opt("fast", "fast-m"), _opt("review", "rev-m")])
        wave3 = self._enlist([_scout("ww3", option="review")])
        self.assertEqual(without_thread_warnings(wave3["warnings"]), [])
        self.assertEqual(
            wave3["notes"],
            [
                "Member models is 'auto' (routes): Members are fitted to configured routes by name and "
                "description; a Member without a fitting route runs on the default route 'fast'."
            ],
        )
        self.assertEqual(wave3["brief_envelopes"][0]["option"], "review")

        # Change backend again before reading History to confirm History is never re-resolved on read.
        self.ctx.config["delegation"] = {"backend": "profile_routes"}
        starts = self._audit_list(wave1["swarm_id"], "swarm_start")
        enlists = self._audit_list(wave1["swarm_id"], "enlist")
        self.assertEqual(len(starts), 1)
        self.assertEqual(len(enlists), 2)
        self.assertEqual(
            (
                starts[0]["member_models"],
                starts[0]["member_models_effective"],
                starts[0]["members"],
                starts[0]["options"],
            ),
            ("auto", "routes", ["ww1"], ["fast"]),
        )
        self.assertEqual(
            (
                enlists[0]["member_models"],
                enlists[0]["member_models_effective"],
                enlists[0]["members"],
                enlists[0]["options"],
            ),
            ("auto", "subagents", ["ww2"], [None]),
        )
        self.assertEqual(
            (
                enlists[1]["member_models"],
                enlists[1]["member_models_effective"],
                enlists[1]["members"],
                enlists[1]["options"],
            ),
            ("auto", "routes", ["ww3"], ["review"]),
        )

    def test_auto_unset_model_map_two_member_fitted_and_unknown_flow(self) -> None:
        self._clear_member_models()
        self.assertIsNone(self.ctx.get_config("member_models"))
        self.ctx.config["delegation"] = _m1()

        started = self._start(
            [_scout("fitted", option="fast"), _scout("fallback", option="unknown-route")],
            title="Two Member Auto Flow",
        )
        self.assertEqual(
            started["notes"],
            [
                START_DIRECTIVE_NOTE_EN,
                "Member models is 'auto' (routes): Members are fitted to configured routes by name and "
                "description; a Member without a fitting route runs on the default route 'general'.",
            ],
        )
        self.assertEqual(
            started["warnings"],
            ["@fallback: route 'unknown-route' is not configured; it runs on the default route 'general'."],
        )
        self.assertEqual(
            [(e["member"], e["option_hint"], e["option"]) for e in started["brief_envelopes"]],
            [("fitted", "fast", "fast"), ("fallback", "unknown-route", None)],
        )
        for env in started["brief_envelopes"]:
            self.assertIn(f"[swarm:{started['swarm_id']} member:{env['member']}]", env["header"])
        status = self._admin({"action": "status", "detail": "full"})
        self.assertTrue(status["ok"], status)
        self.assertEqual(status["config"]["member_models"], "auto")
        self.assertTrue({"fitted", "fallback"} <= {m["name"] for m in status["roster"]})

        s = self._audit(started["swarm_id"])["swarm_start"]
        self.assertEqual(
            (s["member_models"], s["member_models_effective"], s["members"], s["options"]),
            ("auto", "routes", ["fitted", "fallback"], ["fast", None]),
        )


if __name__ == "__main__":
    unittest.main()
