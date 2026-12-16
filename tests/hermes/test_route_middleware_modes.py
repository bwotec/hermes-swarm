"""Per-mode, backend, persistence, and trace tests for the dispatch middleware."""

from __future__ import annotations

import json
import re
from typing import Any
from unittest import mock

from swarm_board.hermes.tools import marker
from tests.hermes.fake_ctx import post_tool_call_payload, pre_llm_call_payload
from tests.hermes.test_hooks import HookTestCase, _background


def _opt(name: str, model: str) -> dict[str, Any]:
    return {"name": name, "model": model, "description": f"{name} route", "provider": "openrouter"}


def _mmap(options: list[dict[str, Any]], default: str | None = None) -> dict[str, Any]:
    settings: dict[str, Any] = {"options": options, **({"default": default} if default else {})}
    return {"backend": "model_map", "backends": {"model_map": settings}}


MM = _mmap([_opt("general", "lead-m"), _opt("fast", "cheap-m"), _opt("deep", "deep-m")], default="general")
MM_NO_DEFAULT = _mmap([_opt("fast", "cheap-m"), _opt("deep", "deep-m")])
MM_NO_LEAD = _mmap([_opt("fast", "cheap-m"), _opt("deep", "deep-m")], default="fast")
D0: dict[str, Any] = {}
D_EXPLICIT: dict[str, Any] = {"backend": "default"}
D1: dict[str, Any] = {"model": "sub-m"}
P: dict[str, Any] = {"backend": "profile_routes"}
D_LEFTOVER: dict[str, Any] = {"backend": "default", "backends": MM["backends"]}
D_ABSENT_LEFTOVER: dict[str, Any] = {"backends": MM["backends"]}
MEMBERS: list[dict[str, Any]] = [
    {"name": "impl-1", "role": "worker", "option": "fast"},
    {"name": "impl-2", "role": "worker", "option": "nope"},
    {"name": "impl-3", "role": "worker"},
]


class TestRouteMiddlewareModes(HookTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.lead = f"lead-modes-{self._testMethodName}"
        self.ctx.fire("pre_llm_call", **{**pre_llm_call_payload(session_id=self.lead), "model": "lead-m"})
        started = self.ctx.call_as_lead(
            "swarm_admin",
            {"action": "start", "title": "Modes", "members": MEMBERS},
            session_id=self.lead,
            conversation_id=self.lead,
        )
        self.assertTrue(started["ok"], started)
        self.sid = str(started["swarm_id"])

    def _set_backend(self, mode: str, delegation: dict[str, Any], *, model: str = "fallback-m") -> None:
        self.ctx.config = {"model": {"default": model}, "delegation": delegation}
        self.ctx.set_setting("member_models", mode)

    def _task(self, member: str, *opt: Any) -> dict[str, Any]:
        task: dict[str, Any] = {"goal": f"{marker(self.sid, member)} Work for {member}"}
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

    def _assert_unchanged(self, tasks: list[dict[str, Any]]) -> None:
        args = {"tasks": tasks}
        before = json.dumps(args, sort_keys=False)
        after, trace = self._apply(tasks)
        self.assertEqual(trace, [])
        self.assertEqual(json.dumps(after, sort_keys=False), before)

    def test_subagents_strips_option_and_leaves_absent_or_null_untouched(self) -> None:
        self._set_backend("subagents", MM)
        after, trace = self._apply([self._task("impl-1", "fast")])
        self.assertNotIn("option", after["tasks"][0])
        self.assertEqual(
            trace, [{"source": "swarm-board", "reason": "Member models 'subagents': @impl-1 fast -> none"}]
        )
        for task in (self._task("impl-1"), self._task("impl-1", None)):
            with self.subTest(task=task):
                self._assert_unchanged([task])

    def test_main_sets_lead_route_on_mm_and_strips_otherwise(self) -> None:
        self._set_backend("main", MM)
        cases = (
            ("absent", self._task("impl-1"), "Member models 'main': @impl-1 none -> general"),
            ("replace", self._task("impl-1", "fast"), "Member models 'main': @impl-1 fast -> general"),
        )
        for label, task, reason in cases:
            with self.subTest(mm_case=label):
                after, trace = self._apply([task])
                self.assertEqual(after["tasks"][0]["option"], "general")
                self.assertEqual(trace, [{"source": "swarm-board", "reason": reason}])
        self._assert_unchanged([self._task("impl-1", "general")])

        for label, delegation in (("D0", D0), ("D1", D1), ("P", P), ("MM_NO_LEAD", MM_NO_LEAD)):
            with self.subTest(strip_backend=label):
                self._set_backend("main", delegation, model="lead-m")
                after, trace = self._apply([self._task("impl-1", "fast")])
                self.assertNotIn("option", after["tasks"][0])
                self.assertEqual(
                    trace, [{"source": "swarm-board", "reason": "Member models 'main': @impl-1 fast -> none"}]
                )

    def test_routes_on_mm_fills_keeps_normalizes_and_records_runs(self) -> None:
        self._set_backend("routes", MM)
        after, trace = self._apply([self._task("impl-1")])
        self.assertEqual(after["tasks"][0]["option"], "fast")
        self.assertEqual(
            trace, [{"source": "swarm-board", "reason": "Member models 'routes': @impl-1 none -> fast"}]
        )
        for label, task in (
            ("valid_override", self._task("impl-1", "deep")),
            ("bad_hint_absent", self._task("impl-2")),
            ("no_hint_absent", self._task("impl-3")),
        ):
            with self.subTest(unchanged=label):
                self._assert_unchanged([task])
        after_ws, trace_ws = self._apply([self._task("impl-1", " fast ")])
        self.assertEqual(after_ws["tasks"][0]["option"], "fast")
        self.assertEqual((len(trace_ws), trace_ws[0]["source"]), (1, "swarm-board"))

        # Unknown route falls back to hint on impl-1, stripped on impl-2/impl-3, recorded by post_tool_call.
        tasks = [self._task("impl-1", "bogus"), self._task("impl-2", "bogus"), self._task("impl-3", "bogus")]
        final_args, trace_mix = self._apply(tasks)
        self.assertEqual(final_args["tasks"][0]["option"], "fast")
        self.assertNotIn("option", final_args["tasks"][1])
        self.assertNotIn("option", final_args["tasks"][2])
        expected = (
            "Member models 'routes': @impl-1 bogus -> fast, @impl-2 bogus -> none, @impl-3 bogus -> none"
        )
        self.assertEqual(trace_mix, [{"source": "swarm-board", "reason": expected}])
        for idx in range(3):
            self.spawn(f"sa-{idx}", f"cs-{idx}", parent=self.lead, goal=final_args["tasks"][idx]["goal"])
        self.ctx.fire(
            "post_tool_call",
            **post_tool_call_payload(
                session_id=self.lead,
                conversation_id=self.lead,
                tool_name="delegate_task",
                args=final_args,
                result=_background("deleg_modes", ["sa-0", "sa-1", "sa-2"]),
            ),
        )
        got = {
            name: [r.requested_option for r in self.core().list_member_runs(self.sid, member=name)]
            for name in ("impl-1", "impl-2", "impl-3")
        }
        self.assertEqual(got, {"impl-1": ["fast"], "impl-2": [None], "impl-3": [None]})

    def test_never_adds_option_on_non_model_map_backends(self) -> None:
        for mode in ("auto", "subagents", "main", "routes"):
            for label, delegation in (("D0", D0), ("D1", D1), ("P", P)):
                with self.subTest(mode=mode, backend=label):
                    self._set_backend(mode, delegation, model="lead-m")
                    self._assert_unchanged([self._task("impl-1"), self._task("impl-2"), self._task("impl-3")])
                    after, trace = self._apply([self._task("impl-1", "fast")])
                    self.assertNotIn("option", after["tasks"][0])
                    mode_label = "auto (subagents)" if mode == "auto" else mode
                    self.assertEqual(
                        trace,
                        [
                            {
                                "source": "swarm-board",
                                "reason": f"Member models '{mode_label}': @impl-1 fast -> none",
                            }
                        ],
                    )

    def test_trace_format_and_300_char_truncation(self) -> None:
        self._set_backend("main", MM)
        self.ctx.set_setting("max_live_members", 20)
        names = [f"worker-long-name-{i:02d}" for i in range(10)]
        enlisted = self.ctx.call_as_lead(
            "swarm_admin",
            {"action": "enlist", "members": [{"name": n, "role": "scout"} for n in names]},
            session_id=self.lead,
            conversation_id=self.lead,
        )
        self.assertTrue(enlisted["ok"], enlisted)
        _, trace = self._apply([self._task(n) for n in names])
        self.assertEqual(len(trace), 1)
        entry = trace[0]
        self.assertEqual(set(entry), {"source", "reason"})
        self.assertNotIn("name", entry)
        self.assertEqual(entry["source"], "swarm-board")
        reason = entry["reason"]
        self.assertLessEqual(len(reason), 300)
        self.assertNotIn("\n", reason)
        self.assertTrue(reason.startswith("Member models 'main': @worker-long-name-00 none -> general"))
        match = re.search(r" \(\+(\d+) more\)$", reason)
        self.assertIsNotNone(match, reason)
        assert match is not None
        self.assertEqual(reason.count(" -> ") + int(match.group(1)), len(names))

    def test_auto_on_model_map_fills_keeps_replaces_strips_and_mixed_batch(self) -> None:
        for cfg_label, setting in (("explicit_auto", "auto"), ("unset", None), ("invalid", "bogus")):
            for mm_label, delegation in (("with_default", MM), ("no_default", MM_NO_DEFAULT)):
                with self.subTest(config=cfg_label, model_map=mm_label):
                    self.ctx.config = {"model": {"default": "lead-m"}, "delegation": delegation}
                    if setting is not None:
                        self.ctx.set_setting("member_models", setting)

                    for fill_label, task in (
                        ("missing", self._task("impl-1")),
                        ("null", self._task("impl-1", None)),
                    ):
                        with self.subTest(fill=fill_label):
                            after, trace = self._apply([task])
                            self.assertEqual(after["tasks"][0]["option"], "fast")
                            self.assertEqual(
                                trace,
                                [
                                    {
                                        "source": "swarm-board",
                                        "reason": "Member models 'auto (routes)': @impl-1 none -> fast",
                                    }
                                ],
                            )

                    for noop_label, task in (
                        ("match_hint", self._task("impl-1", "fast")),
                        ("valid_override", self._task("impl-1", "deep")),
                        ("bad_hint_absent", self._task("impl-2")),
                        ("no_hint_absent", self._task("impl-3")),
                        ("no_hint_null", self._task("impl-3", None)),
                    ):
                        with self.subTest(noop=noop_label):
                            self._assert_unchanged([task])

                    after_ws, trace_ws = self._apply([self._task("impl-1", " fast ")])
                    self.assertEqual(after_ws["tasks"][0]["option"], "fast")
                    self.assertEqual(
                        trace_ws,
                        [
                            {
                                "source": "swarm-board",
                                "reason": "Member models 'auto (routes)': @impl-1 fast -> fast",
                            }
                        ],
                    )

                    after_rep, trace_rep = self._apply([self._task("impl-1", "bogus")])
                    self.assertEqual(after_rep["tasks"][0]["option"], "fast")
                    self.assertEqual(
                        trace_rep,
                        [
                            {
                                "source": "swarm-board",
                                "reason": "Member models 'auto (routes)': @impl-1 bogus -> fast",
                            }
                        ],
                    )

                    after_strip, trace_strip = self._apply(
                        [self._task("impl-2", "bogus"), self._task("impl-3", "bogus")]
                    )
                    self.assertNotIn("option", after_strip["tasks"][0])
                    self.assertNotIn("option", after_strip["tasks"][1])
                    self.assertEqual(
                        trace_strip,
                        [
                            {
                                "source": "swarm-board",
                                "reason": (
                                    "Member models 'auto (routes)': "
                                    "@impl-2 bogus -> none, @impl-3 bogus -> none"
                                ),
                            }
                        ],
                    )

        # Mixed batch with rewrites, no-op keeps, no-op absent, and an unmarked task.
        enlisted = self.ctx.call_as_lead(
            "swarm_admin",
            {
                "action": "enlist",
                "members": [
                    {"name": "impl-4", "role": "worker", "option": "fast"},
                    {"name": "impl-5", "role": "worker", "option": "fast"},
                ],
            },
            session_id=self.lead,
            conversation_id=self.lead,
        )
        self.assertTrue(enlisted["ok"], enlisted)
        self._set_backend("auto", MM_NO_DEFAULT, model="lead-m")
        unmarked = {"goal": "Unmarked task", "option": "bogus"}
        batch = [
            self._task("impl-1"),
            self._task("impl-4", "deep"),
            self._task("impl-5", "bogus"),
            self._task("impl-2", "bogus"),
            self._task("impl-3"),
            unmarked,
        ]
        final_args, trace_mix = self._apply(batch)
        self.assertEqual(final_args["tasks"][0]["option"], "fast")
        self.assertEqual(final_args["tasks"][1]["option"], "deep")
        self.assertEqual(final_args["tasks"][2]["option"], "fast")
        self.assertNotIn("option", final_args["tasks"][3])
        self.assertNotIn("option", final_args["tasks"][4])
        self.assertEqual(final_args["tasks"][5], unmarked)
        self.assertEqual(
            trace_mix,
            [
                {
                    "source": "swarm-board",
                    "reason": (
                        "Member models 'auto (routes)': "
                        "@impl-1 none -> fast, @impl-5 bogus -> fast, @impl-2 bogus -> none"
                    ),
                }
            ],
        )
        for idx in range(5):
            self.spawn(
                f"sa-auto-{idx}", f"cs-auto-{idx}", parent=self.lead, goal=final_args["tasks"][idx]["goal"]
            )
        self.ctx.fire(
            "post_tool_call",
            **post_tool_call_payload(
                session_id=self.lead,
                conversation_id=self.lead,
                tool_name="delegate_task",
                args=final_args,
                result=_background("deleg_auto_mix", [f"sa-auto-{i}" for i in range(5)]),
            ),
        )
        got = {
            name: [r.requested_option for r in self.core().list_member_runs(self.sid, member=name)]
            for name in ("impl-1", "impl-4", "impl-5", "impl-2", "impl-3")
        }
        self.assertEqual(
            got,
            {"impl-1": ["fast"], "impl-4": ["deep"], "impl-5": ["fast"], "impl-2": [None], "impl-3": [None]},
        )

    def test_auto_records_settled_routes_on_noop_and_discards_ambiguous(self) -> None:
        from swarm_board.api.handlers import ApiContext, dispatch  # noqa: PLC0415
        from swarm_board.hermes.hooks import take_settled_route  # noqa: PLC0415
        from swarm_board.hermes.tools import _storage_scope  # noqa: PLC0415

        scope = _storage_scope(self.ctx)
        self._set_backend("auto", MM, model="lead-m")

        # No-op keep (valid dispatch override) and no-op missing still record settled routes.
        args_keep, trace_keep = self._apply([self._task("impl-1", "deep")])
        self.assertEqual(trace_keep, [])
        self.spawn("sa-s1", "cs-s1", parent=self.lead, goal=args_keep["tasks"][0]["goal"])

        args_none, trace_none = self._apply([self._task("impl-3")])
        self.assertEqual(trace_none, [])
        self.spawn("sa-s3", "cs-s3", parent=self.lead, goal=args_none["tasks"][0]["goal"])

        api = ApiContext(
            db_path=self.db_path, config_reader=self.ctx.swarm_board_config_reader, clock=self.ctx.clock
        )
        detail = dispatch(api, "GET", f"/swarms/{self.sid}", {}).body
        settled_by_member = {r["member"]: (r["requested_option"], r["route_settled"]) for r in detail["runs"]}
        self.assertEqual(settled_by_member, {"impl-1": ("deep", True), "impl-3": (None, True)})

        # Duplicate member in one batch discards any prior settled route even on a no-op dispatch.
        self._apply([self._task("impl-1", "deep")])
        _, trace_dup = self._apply([self._task("impl-1", "deep"), self._task("impl-1", "deep")])
        self.assertEqual(trace_dup, [])
        self.assertIsNone(take_settled_route(scope, self.lead, self.sid, "impl-1"))

        # Auto off model_map also records explicit None settled route on no-op.
        self._set_backend("auto", D0, model="lead-m")
        _, trace_d0 = self._apply([self._task("impl-1")])
        self.assertEqual(trace_d0, [])
        settled = take_settled_route(scope, self.lead, self.sid, "impl-1")
        self.assertIsNotNone(settled)
        assert settled is not None
        self.assertIsNone(settled.option)

    def test_auto_off_model_map_acts_as_subagents_with_exact_trace(self) -> None:
        backends: tuple[tuple[str, dict[str, Any]], ...] = (
            ("absent", D0),
            ("default", D_EXPLICIT),
            ("default_model", D1),
            ("profile_routes", P),
            ("other", {"backend": "custom_backend"}),
            ("default_with_leftover_mm", D_LEFTOVER),
            ("absent_with_leftover_mm", D_ABSENT_LEFTOVER),
        )
        for label, delegation in backends:
            with self.subTest(backend=label):
                self._set_backend("auto", delegation, model="lead-m")
                for task in (self._task("impl-1"), self._task("impl-1", None), self._task("impl-3")):
                    self._assert_unchanged([task])
                after, trace = self._apply([self._task("impl-1", "fast")])
                self.assertNotIn("option", after["tasks"][0])
                self.assertEqual(
                    trace,
                    [
                        {
                            "source": "swarm-board",
                            "reason": "Member models 'auto (subagents)': @impl-1 fast -> none",
                        }
                    ],
                )

    def test_auto_trace_300_char_truncation_includes_prefix(self) -> None:
        self.ctx.set_setting("max_live_members", 20)
        names = [f"worker-long-name-{i:02d}" for i in range(10)]
        enlisted = self.ctx.call_as_lead(
            "swarm_admin",
            {"action": "enlist", "members": [{"name": n, "role": "scout", "option": "fast"} for n in names]},
            session_id=self.lead,
            conversation_id=self.lead,
        )
        self.assertTrue(enlisted["ok"], enlisted)

        cases = (
            (
                "routes",
                MM,
                [self._task(n) for n in names],
                "Member models 'auto (routes)': @worker-long-name-00 none -> fast",
            ),
            (
                "subagents",
                D0,
                [self._task(n, "fast") for n in names],
                "Member models 'auto (subagents)': @worker-long-name-00 fast -> none",
            ),
        )
        for eff, delegation, tasks, prefix in cases:
            with self.subTest(effective_mode=eff):
                self._set_backend("auto", delegation, model="lead-m")
                _, trace = self._apply(tasks)
                self.assertEqual(len(trace), 1)
                entry = trace[0]
                self.assertEqual(set(entry), {"source", "reason"})
                self.assertEqual(entry["source"], "swarm-board")
                reason = entry["reason"]
                self.assertLessEqual(len(reason), 300)
                self.assertNotIn("\n", reason)
                self.assertTrue(reason.startswith(prefix), reason)
                match = re.search(r" \(\+(\d+) more\)$", reason)
                self.assertIsNotNone(match, reason)
                assert match is not None
                self.assertEqual(reason.count(" -> ") + int(match.group(1)), len(names))

    def test_auto_live_backend_change_and_single_snapshot_per_dispatch(self) -> None:
        # Start a Swarm under default backend with member_models unset (defaults to auto),
        # then switch backend BEFORE dispatch and BETWEEN consecutive dispatches on ONE registration.
        live_lead = f"lead-live-{self._testMethodName}"
        self.ctx.config = {"model": {"default": "lead-m"}, "delegation": D_EXPLICIT}
        started = self.ctx.call_as_lead(
            "swarm_admin",
            {"action": "start", "title": "LiveSwitch", "members": MEMBERS},
            session_id=live_lead,
            conversation_id=live_lead,
        )
        self.assertTrue(started["ok"], started)
        live_sid = str(started["swarm_id"])

        def task(member: str, *opt: Any) -> dict[str, Any]:
            t: dict[str, Any] = {"goal": f"{marker(live_sid, member)} Work for {member}"}
            if opt:
                t["option"] = opt[0]
            return t

        def dispatch_live(tasks: list[dict[str, Any]]) -> tuple[dict[str, Any], list[dict[str, str]]]:
            return self.ctx.apply_tool_request(
                "delegate_task",
                {"tasks": tasks},
                session_id=live_lead,
                conversation_id=live_lead,
                task_id="lead-turn-live",
            )

        # 1. Backend switches default -> model_map between start/enrollment and first dispatch.
        self.ctx.config = {"model": {"default": "lead-m"}, "delegation": MM}
        after1, trace1 = dispatch_live([task("impl-1"), task("impl-2", "bogus")])
        self.assertEqual(after1["tasks"][0]["option"], "fast")
        self.assertNotIn("option", after1["tasks"][1])
        self.assertEqual(
            trace1,
            [
                {
                    "source": "swarm-board",
                    "reason": "Member models 'auto (routes)': @impl-1 none -> fast, @impl-2 bogus -> none",
                }
            ],
        )

        # 2. Backend switches model_map -> profile_routes between dispatches.
        self.ctx.config = {"model": {"default": "lead-m"}, "delegation": P}
        after2, trace2 = dispatch_live([task("impl-1", "fast")])
        self.assertNotIn("option", after2["tasks"][0])
        self.assertEqual(
            trace2,
            [{"source": "swarm-board", "reason": "Member models 'auto (subagents)': @impl-1 fast -> none"}],
        )
        after2_noop, trace2_noop = dispatch_live([task("impl-1")])
        self.assertEqual(trace2_noop, [])
        self.assertNotIn("option", after2_noop["tasks"][0])

        # 3. Backend switches profile_routes -> normalized MODEL_MAP between dispatches.
        self.ctx.config = {
            "model": {"default": "lead-m"},
            "delegation": {"backend": "  MODEL_MAP  ", "backends": MM["backends"]},
        }
        after3, trace3 = dispatch_live([task("impl-1")])
        self.assertEqual(after3["tasks"][0]["option"], "fast")
        self.assertEqual(
            trace3,
            [{"source": "swarm-board", "reason": "Member models 'auto (routes)': @impl-1 none -> fast"}],
        )

        # 4. Single delegation snapshot per dispatch: even if the config reader changes on a second read,
        # one dispatch reads the config snapshot only once and applies it consistently across the batch.
        snapshots = iter(
            [
                {"model": {"default": "lead-m"}, "delegation": MM},
                {"model": {"default": "lead-m"}, "delegation": D_EXPLICIT},
            ]
        )
        read_count = 0

        def flipping_reader() -> dict[str, Any]:
            nonlocal read_count
            read_count += 1
            return next(snapshots)

        with mock.patch.object(
            type(self.ctx),
            "swarm_board_config_reader",
            new_callable=mock.PropertyMock,
            return_value=flipping_reader,
        ):
            after_snap, trace_snap = dispatch_live([task("impl-1"), task("impl-2", "bogus")])
        self.assertEqual(read_count, 1)
        self.assertEqual(after_snap["tasks"][0]["option"], "fast")
        self.assertNotIn("option", after_snap["tasks"][1])
        self.assertEqual(
            trace_snap,
            [
                {
                    "source": "swarm-board",
                    "reason": "Member models 'auto (routes)': @impl-1 none -> fast, @impl-2 bogus -> none",
                }
            ],
        )
