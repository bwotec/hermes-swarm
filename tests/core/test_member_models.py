"""Tests for pure Member models route resolution."""

from __future__ import annotations

import ast
import sys
import unittest
from pathlib import Path
from typing import Any

from swarm_board.core.member_models import DEFAULT_MODE, MODES, MemberRoute, resolve_member_route

LEAD = "lead-m"


def _opt(name: str, model: str, **extra: Any) -> dict[str, Any]:
    base: dict[str, Any] = {"name": name, "model": model, "description": "desc", "provider": "openrouter"}
    return {k: v for k, v in (base | extra).items() if v is not None}


def _mmap(options: list[dict[str, Any]], default: str | None = None) -> dict[str, Any]:
    settings: dict[str, Any] = {"options": options, **({"default": default} if default is not None else {})}
    return {"backend": "model_map", "backends": {"model_map": settings}}


D0: dict[str, Any] = {}
D1: dict[str, Any] = {"model": "sub-m"}
D2: dict[str, Any] = {"provider": "openrouter"}
M1 = _mmap([_opt("general", LEAD, reasoning_effort="high"), _opt("fast", "cheap-m")], default="general")
M2 = _mmap([_opt("fast", "cheap-m"), _opt("deep", LEAD, reasoning_effort="xhigh")], default="fast")
M3 = _mmap([_opt("fast", "cheap-m"), _opt("deep", "other-m")], default="fast")
M4 = _mmap([_opt("fast", "cheap-m"), _opt("deep", LEAD)])
M5 = _mmap([_opt("fast", "cheap-m")])
P: dict[str, Any] = {"backend": "profile_routes"}
M_EMPTY = _mmap([_opt("bad", LEAD, description=None)])


class TestMemberModels(unittest.TestCase):
    def _check(
        self,
        route: MemberRoute,
        *,
        option: str | None = None,
        reason: str,
        available: bool = True,
        warning: str | None = None,
        info: str | None = None,
        default: str | None = None,
    ) -> None:
        self.assertEqual(
            (route.option, route.reason, route.available, route.warning, route.info, route.default_route),
            (option, reason, available, warning, info, default),
        )

    def test_constants_and_subagents(self) -> None:
        self.assertEqual(MODES, ("auto", "subagents", "main", "routes"))
        self.assertEqual(DEFAULT_MODE, "auto")
        cases: list[tuple[str, Any, Any, str | None]] = [
            ("D0", "subagents", D0, None),
            ("D1", "subagents", D1, None),
            ("M1", "subagents", M1, "general"),
            ("M4", "subagents", M4, None),
            ("P", "subagents", P, None),
            ("none_cfg", "subagents", None, None),
        ]
        for label, mode, delegation, default in cases:
            with self.subTest(label=label):
                r = resolve_member_route(mode, delegation, LEAD)
                self.assertEqual((r.mode, r.effective_mode), ("subagents", "subagents"))
                self._check(r, reason="subagents", default=default)

    def test_invalid_modes_fall_back_to_auto(self) -> None:
        bad_modes: tuple[tuple[str, Any], ...] = (
            ("unknown_str", "xx"),
            ("empty_str", ""),
            ("uppercase", "AUTO"),
            ("padded", " auto "),
            ("int", 123),
            ("none", None),
            ("unhashable_list", ["routes"]),
            ("unhashable_dict", {"mode": "routes"}),
        )
        for label, bad in bad_modes:
            with self.subTest(case=label, cfg="M1"):
                r = resolve_member_route(bad, M1, LEAD)
                self.assertEqual((r.mode, r.effective_mode, r.backend), ("auto", "routes", "model_map"))
                self._check(r, reason="routes", default="general")
                self.assertIsNone(r.values)
            with self.subTest(case=label, cfg="D0"):
                r = resolve_member_route(bad, D0, LEAD)
                self.assertEqual((r.mode, r.effective_mode, r.backend), ("auto", "subagents", "default"))
                self._check(r, reason="subagents", default=None)
                self.assertIsNone(r.values)

    def test_auto_non_model_map_backends(self) -> None:
        leftover_mmap: dict[str, Any] = {"backends": M1["backends"]}
        cases: tuple[tuple[str, Any, str], ...] = (
            ("D0", D0, "default"),
            ("D1", D1, "default"),
            ("none_cfg", None, "default"),
            ("empty_backend", {"backend": ""}, "default"),
            ("blank_backend", {"backend": "   \t "}, "default"),
            ("none_backend", {"backend": None}, "default"),
            ("int_backend", {"backend": 42}, "default"),
            ("list_backend", {"backend": ["model_map"]}, "default"),
            ("padded_default", {"backend": " DEFAULT "}, "default"),
            ("leftover_absent_backend", leftover_mmap, "default"),
            ("leftover_default_backend", {"backend": "default", **leftover_mmap}, "default"),
            ("leftover_blank_backend", {"backend": "  ", **leftover_mmap}, "default"),
            ("leftover_non_str_backend", {"backend": 7, **leftover_mmap}, "default"),
            ("profile_routes", P, "profile_routes"),
            ("padded_profile_routes", {"backend": " Profile_Routes "}, "profile_routes"),
            ("unknown_backend", {"backend": "custom_x"}, "custom_x"),
            ("padded_unknown_backend", {"backend": " Custom_X "}, "custom_x"),
        )
        for label, cfg, expected_backend in cases:
            for req_label, requested, member in (
                ("mode", None, None),
                ("valid_hint", "fast", "impl"),
                ("unknown_hint", "nope", "impl"),
            ):
                with self.subTest(case=label, req=req_label):
                    r = resolve_member_route("auto", cfg, LEAD, requested, member=member)
                    self.assertEqual(
                        (r.mode, r.effective_mode, r.backend),
                        ("auto", "subagents", expected_backend),
                    )
                    self._check(r, option=None, reason="subagents", available=True, warning=None, info=None)
                    self.assertIsNone(r.values)

    def test_auto_model_map_with_and_without_default(self) -> None:
        m1_padded: dict[str, Any] = {"backend": " Model_Map ", "backends": M1["backends"]}
        m_general_unmarked = _mmap([_opt("general", LEAD), _opt("fast", "cheap-m")])

        marked_cases: tuple[tuple[str, dict[str, Any], str], ...] = (
            ("M1", M1, "general"),
            ("M1_padded_case", m1_padded, "general"),
            ("M2", M2, "fast"),
            ("M3", M3, "fast"),
        )
        for label, cfg, default in marked_cases:
            with self.subTest(cfg=label):
                r_mode = resolve_member_route("auto", cfg, LEAD)
                self.assertEqual(
                    (r_mode.mode, r_mode.effective_mode, r_mode.backend),
                    ("auto", "routes", "model_map"),
                )
                self._check(r_mode, reason="routes", default=default)
                self.assertIsNone(r_mode.values)

                r_hit = resolve_member_route("auto", cfg, LEAD, "fast", member="impl")
                self.assertEqual(
                    (r_hit.mode, r_hit.effective_mode, r_hit.backend),
                    ("auto", "routes", "model_map"),
                )
                self._check(r_hit, option="fast", reason="route", default=default)
                self.assertIsNone(r_hit.values)

                r_unk = resolve_member_route("auto", cfg, LEAD, "nope", member="impl")
                self.assertEqual(
                    (r_unk.mode, r_unk.effective_mode, r_unk.backend),
                    ("auto", "routes", "model_map"),
                )
                self._check(
                    r_unk,
                    option=None,
                    reason="route_unknown",
                    warning=(
                        f"@impl: route 'nope' is not configured; it runs on the default route '{default}'."
                    ),
                    default=default,
                )
                self.assertIsNone(r_unk.values)

                r_miss = resolve_member_route("auto", cfg, LEAD, None, member="impl")
                self.assertEqual(
                    (r_miss.mode, r_miss.effective_mode, r_miss.backend),
                    ("auto", "routes", "model_map"),
                )
                self._check(
                    r_miss,
                    option=None,
                    reason="route_missing",
                    warning=f"@impl has no route; it runs on the default route '{default}'.",
                    default=default,
                )
                self.assertIsNone(r_miss.values)

        unmarked_cases: tuple[tuple[str, dict[str, Any], bool], ...] = (
            ("M4", M4, True),
            ("M5", M5, True),
            ("M_general_unmarked", m_general_unmarked, True),
            ("M_EMPTY", M_EMPTY, False),
        )
        for label, cfg, has_fast in unmarked_cases:
            with self.subTest(cfg=label):
                r_mode = resolve_member_route("auto", cfg, LEAD)
                self.assertEqual(
                    (r_mode.mode, r_mode.effective_mode, r_mode.backend),
                    ("auto", "routes", "model_map"),
                )
                self._check(r_mode, reason="routes", default=None)
                self.assertIsNone(r_mode.values)

                if has_fast:
                    r_hit = resolve_member_route("auto", cfg, LEAD, "fast", member="impl")
                    self.assertEqual((r_hit.mode, r_hit.effective_mode), ("auto", "routes"))
                    self._check(r_hit, option="fast", reason="route", default=None)

                r_unk = resolve_member_route("auto", cfg, LEAD, "nope", member="impl")
                self.assertEqual((r_unk.mode, r_unk.effective_mode), ("auto", "routes"))
                self._check(
                    r_unk,
                    option=None,
                    reason="route_unknown",
                    warning="@impl: route 'nope' is not configured; it runs on the Lead's model.",
                    default=None,
                )

                r_miss = resolve_member_route("auto", cfg, LEAD, None, member="impl")
                self.assertEqual((r_miss.mode, r_miss.effective_mode), ("auto", "routes"))
                self._check(
                    r_miss,
                    option=None,
                    reason="route_missing",
                    warning="@impl has no route; it runs on the Lead's model.",
                    default=None,
                )

    def test_explicit_modes_effective_mode_and_backend_normalization(self) -> None:
        m1_padded: dict[str, Any] = {"backend": " Model_Map ", "backends": M1["backends"]}
        p_padded: dict[str, Any] = {"backend": " Profile_Routes "}

        r_sub = resolve_member_route("subagents", m1_padded, LEAD)
        self.assertEqual(
            (r_sub.mode, r_sub.effective_mode, r_sub.backend), ("subagents", "subagents", "model_map")
        )
        self._check(r_sub, reason="subagents", default="general")

        r_main_def = resolve_member_route("main", D0, LEAD)
        self.assertEqual((r_main_def.mode, r_main_def.effective_mode), ("main", "main"))
        self._check(r_main_def, reason="main_inherit")

        r_main_mm = resolve_member_route("main", m1_padded, LEAD)
        self.assertEqual(
            (r_main_mm.mode, r_main_mm.effective_mode, r_main_mm.backend), ("main", "main", "model_map")
        )
        self.assertEqual((r_main_mm.option, r_main_mm.reason), ("general", "main_route"))

        r_main_p = resolve_member_route("main", p_padded, LEAD)
        self.assertEqual(
            (r_main_p.mode, r_main_p.effective_mode, r_main_p.backend),
            ("main", "main", "profile_routes"),
        )
        self.assertEqual((r_main_p.reason, r_main_p.available), ("main_backend_unsupported", False))

        r_routes_mm = resolve_member_route("routes", m1_padded, LEAD, "fast", member="impl")
        self.assertEqual(
            (r_routes_mm.mode, r_routes_mm.effective_mode, r_routes_mm.backend),
            ("routes", "routes", "model_map"),
        )
        self._check(r_routes_mm, option="fast", reason="route", default="general")

        r_routes_p = resolve_member_route("routes", p_padded, LEAD)
        self.assertEqual(
            (r_routes_p.mode, r_routes_p.effective_mode, r_routes_p.backend),
            ("routes", "routes", "profile_routes"),
        )
        self.assertEqual((r_routes_p.reason, r_routes_p.available), ("routes_backend", False))
        self.assertEqual(r_routes_p.values, {"backend": "profile_routes"})

    def test_auto_live_backend_change_without_cache(self) -> None:
        cfg: dict[str, Any] = {"backend": "default", "backends": M1["backends"]}

        r1 = resolve_member_route("auto", cfg, LEAD, "fast", member="impl")
        self.assertEqual((r1.mode, r1.effective_mode, r1.backend), ("auto", "subagents", "default"))
        self._check(r1, option=None, reason="subagents", default=None)

        cfg["backend"] = "model_map"
        r2 = resolve_member_route("auto", cfg, LEAD, "fast", member="impl")
        self.assertEqual((r2.mode, r2.effective_mode, r2.backend), ("auto", "routes", "model_map"))
        self._check(r2, option="fast", reason="route", default="general")

        cfg["backend"] = "profile_routes"
        r3 = resolve_member_route("auto", cfg, LEAD, "fast", member="impl")
        self.assertEqual((r3.mode, r3.effective_mode, r3.backend), ("auto", "subagents", "profile_routes"))
        self._check(r3, option=None, reason="subagents", default=None)

        cfg["backend"] = "  MODEL_MAP  "
        r4 = resolve_member_route("auto", cfg, LEAD, "nope", member="impl")
        self.assertEqual((r4.mode, r4.effective_mode, r4.backend), ("auto", "routes", "model_map"))
        self._check(
            r4,
            option=None,
            reason="route_unknown",
            warning="@impl: route 'nope' is not configured; it runs on the default route 'general'.",
            default="general",
        )

        cfg["backend"] = ""
        r5 = resolve_member_route("auto", cfg, LEAD, "fast", member="impl")
        self.assertEqual((r5.mode, r5.effective_mode, r5.backend), ("auto", "subagents", "default"))
        self._check(r5, option=None, reason="subagents", default=None)

    def test_main_default_and_pinned(self) -> None:
        self._check(resolve_member_route("main", D0, LEAD), reason="main_inherit")
        p = "Member models is 'main', but delegation."
        s, t = "Members run on the subagent model. Clear delegation.", " to follow the main model."
        c = f"model and delegation.provider (Settings \u25b8 Model \u25b8 Subagents){t}"
        u = {"base_url": "https://api.example.test/v1?api_key=secret-tok"}
        for label, cfg, warn in (
            ("D1", D1, f"{p}model pins every subagent to sub-m. {s}{c}"),
            ("D1+all", {**D1, **D2, **u}, f"{p}model pins every subagent to sub-m. {s}{c}"),
            ("D2", D2, f"{p}provider pins every subagent to provider 'openrouter'. {s}{c}"),
            ("D2+url", {**D2, **u}, f"{p}provider pins every subagent to provider 'openrouter'. {s}{c}"),
            ("base_url", u, f"{p}base_url pins every subagent to a custom endpoint. {s}base_url{t}"),
        ):
            with self.subTest(label=label):
                r = resolve_member_route("main", cfg, LEAD)
                self._check(r, reason="main_pinned", available=False, warning=warn)
                self.assertFalse(any(k in (r.warning or "") for k in ("api.example.test", "secret-tok")))
                self.assertIsNone(resolve_member_route("main", cfg, LEAD, member="impl").warning)

    def test_main_model_map_and_unsupported_backend(self) -> None:
        m_pref = _mmap([_opt("first", LEAD), _opt("pref", LEAD, reasoning_effort="low")], default="pref")
        matched_cases = [
            ("M1", M1, "general", "high", "general"),
            ("M2", M2, "deep", "xhigh", "fast"),
            ("M4", M4, "deep", "not set", None),
            ("default_first", m_pref, "pref", "low", "pref"),
        ]
        for label, cfg, opt, effort, default in matched_cases:
            with self.subTest(label=label):
                info = (
                    f"Members run on route '{opt}' ({LEAD}, effort {effort}); "
                    "the effort comes from the route, not the main model."
                )
                r = resolve_member_route("main", cfg, LEAD)
                self._check(r, option=opt, reason="main_route", info=info, default=default)

        unmatched_cases = [
            ("M3", M3, LEAD, LEAD, "the default route 'fast'", "fast"),
            ("M5", M5, LEAD, LEAD, "the Lead's model", None),
            ("M1/None", M1, None, "unknown", "the default route 'general'", "general"),
        ]
        for label, cfg, lead, model_label, target, default in unmatched_cases:
            with self.subTest(label=label):
                warn = (
                    f"Member models is 'main', but no model route runs the main model ({model_label}). "
                    f"Members run on {target}. Add a route with the main model or pick another setting."
                )
                r = resolve_member_route("main", cfg, lead)
                self._check(r, reason="main_no_route", available=False, warning=warn, default=default)
                self.assertIsNone(resolve_member_route("main", cfg, lead, member="impl").warning)
        # Stop-and-report rule for unsupported backend in main mode: assert ONLY option is None.
        self.assertIsNone(resolve_member_route("main", P, LEAD).option)

    def test_routes_mode(self) -> None:
        for label, cfg, backend in [("D0", D0, "default"), ("D1", D1, "default"), ("P", P, "profile_routes")]:
            with self.subTest(label=label):
                warn = (
                    f"Member models is 'routes', but delegation.backend is '{backend}'. "
                    "Members run on the subagent model. Turn on model routes "
                    "(hermes delegation config) and start a new session."
                )
                r = resolve_member_route("routes", cfg, LEAD)
                self._check(r, reason="routes_backend", available=False, warning=warn)
                self.assertIsNone(resolve_member_route("routes", cfg, LEAD, member="impl").warning)

        self._check(resolve_member_route("routes", M1, LEAD), reason="routes", default="general")
        r_hit = resolve_member_route("routes", M1, LEAD, "fast", member="impl")
        self._check(r_hit, option="fast", reason="route", default="general")
        self.assertIsNone(resolve_member_route("routes", M1, LEAD, "nope").warning)

        warn_cases = [
            ("M1/nope", M1, "nope", "route_unknown", "the default route 'general'", "general"),
            ("M1/none", M1, None, "route_missing", "the default route 'general'", "general"),
            ("M4/nope", M4, "nope", "route_unknown", "the Lead's model", None),
            ("M4/none", M4, None, "route_missing", "the Lead's model", None),
            ("M_empty/fast", M_EMPTY, "fast", "route_unknown", "the Lead's model", None),
        ]
        for label, cfg, req, reason, target, default in warn_cases:
            with self.subTest(label=label):
                warn = (
                    f"@impl: route '{req}' is not configured; it runs on {target}."
                    if req is not None
                    else f"@impl has no route; it runs on {target}."
                )
                r = resolve_member_route("routes", cfg, LEAD, req, member="impl")
                self.assertEqual(r.backend, "model_map")
                self._check(r, reason=reason, warning=warn, default=default)

    def test_c1_controls_are_not_route_names(self) -> None:
        for code in range(0x80, 0xA0):
            with self.subTest(code=code):
                name = f"bad{chr(code)}name"
                cfg = _mmap([_opt(name, LEAD)])
                route = resolve_member_route("routes", cfg, LEAD, name, member="w")
                self.assertEqual((route.option, route.reason), (None, "route_unknown"))
                self.assertEqual(resolve_member_route("main", cfg, LEAD).reason, "main_no_route")

    def test_option_filtering_and_stdlib_only(self) -> None:
        cfg = _mmap(
            [
                _opt("nodesc", LEAD, description=None),
                _opt("db_int", LEAD, provider="openai-codex", daybreak=1),
                _opt("db_zero", LEAD, provider="openai-codex", daybreak=0),
                _opt("db_str", LEAD, provider="openai-codex", daybreak="true"),
                _opt("db_alias", LEAD, provider="codex", daybreak=True),
                _opt("db_other", LEAD, provider="openrouter", daybreak=True),
                _opt("a" * 65, LEAD),
                _opt("bad\nname", LEAD),
                _opt("bad\x00name", LEAD),
                _opt("dup", "first-m"),
                _opt("dup", LEAD),
                _opt("codex_ok", "c-m", provider="openai-codex", daybreak=True),
                _opt("local_ok", "l-m", provider=None, base_url="http://localhost:8080/v1", daybreak=False),
                _opt("b" * 64, "b-m"),
            ],
            default="ghost",
        )
        bad_a = ("nodesc", "db_int", "db_zero", "db_str", "db_alias", "db_other")
        for bad in (*bad_a, "a" * 65, "bad\nname", "bad name", "bad\x00name"):
            with self.subTest(skipped=bad):
                r = resolve_member_route("routes", cfg, LEAD, bad, member="w")
                self.assertEqual((r.option, r.reason), (None, "route_unknown"))
        for ok in ("codex_ok", "local_ok", "b" * 64):
            self.assertEqual(resolve_member_route("routes", cfg, LEAD, ok, member="w").option, ok)
        r_main = resolve_member_route("main", cfg, LEAD)
        self.assertEqual((r_main.option, r_main.reason, r_main.default_route), (None, "main_no_route", None))

        src = Path(__file__).resolve().parents[2] / "swarm_board" / "core" / "member_models.py"
        for node in ast.walk(ast.parse(src.read_text(encoding="utf-8"))):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    self.assertIn(alias.name.split(".")[0], sys.stdlib_module_names)
            elif isinstance(node, ast.ImportFrom):
                self.assertEqual(node.level, 0)
                assert node.module is not None
                self.assertIn(node.module.split(".")[0], sys.stdlib_module_names)
