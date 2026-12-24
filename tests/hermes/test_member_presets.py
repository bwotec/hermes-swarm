"""Member presets: reusable Member definitions the Lead enlists by name (start, enlist, presets)."""

from __future__ import annotations

import json
import unittest
from pathlib import Path
from typing import Any

from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.hermes.tools import SWARM_ADMIN_SCHEMA
from tests.hermes.test_tools import WAVE_MIXED, AdminTestCase, _wave_warnings

try:
    import yaml  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - depends on the interpreter
    yaml = None  # type: ignore[assignment]

PRESETS_JSON = {
    "talos": {
        "description": "Talos node changes with validate-before-apply.",
        "role": "worker",
        "option": "deep",
        "workspace_policy": "paths",
        "owned_paths": ["infra/talos/"],
        "brief": "Change Talos configs only: talos_validate before apply, talos_health after.",
    },
    "verify-talos": {
        "role": "verifier",
        "option": "fast",
        "brief": "Check the change against the node's health. Verdict by post number.",
    },
}


class PresetTestCase(AdminTestCase):
    presets_path: Path

    def setUp(self) -> None:
        super().setUp()
        self.presets_path = self.ctx.db_path.parent / "members.yaml"

    def write_presets(self, text: str, *, name: str = "members.yaml") -> Path:
        self.presets_path = self.ctx.db_path.parent / name
        self.presets_path.parent.mkdir(parents=True, exist_ok=True)
        self.presets_path.write_text(text, encoding="utf-8")
        return self.presets_path

    def write_json_presets(self, presets: dict[str, Any] | None = None) -> Path:
        return self.write_presets(json.dumps(presets if presets is not None else PRESETS_JSON))


class TestPresetsAction(PresetTestCase):
    def test_no_file_lists_nothing_and_names_the_default_path(self) -> None:
        res = self.admin({"action": "presets"})
        self.assertEqual(res["ok"], True, res)
        self.assertEqual(res["presets"], [])
        self.assertEqual(res["source"], str(self.presets_path))
        self.assertEqual(res["warnings"], [])
        self.assertFalse(self.ctx.db_path.exists(), "presets reads no database")

    def test_lists_presets_without_their_briefs(self) -> None:
        self.write_json_presets()
        res = self.admin({"action": "presets"})
        self.assertEqual(res["source"], str(self.presets_path))
        by_name = {p["name"]: p for p in res["presets"]}
        self.assertEqual(sorted(by_name), ["talos", "verify-talos"])
        self.assertEqual(
            by_name["talos"],
            {
                "name": "talos",
                "role": "worker",
                "option": "deep",
                "workspace_policy": "paths",
                "owned_paths": ["infra/talos/"],
                "description": "Talos node changes with validate-before-apply.",
                "brief_chars": 75,
            },
        )
        self.assertNotIn("brief", by_name["talos"])
        # A preset without a description shows the start of its brief instead.
        self.assertEqual(by_name["verify-talos"]["description"], PRESETS_JSON["verify-talos"]["brief"])
        self.assertEqual(by_name["verify-talos"]["brief_chars"], 67)

        full = self.admin({"action": "presets", "preset": "talos"})
        self.assertEqual(full["presets"][0]["brief"], PRESETS_JSON["talos"]["brief"])
        self.assertEqual(full["presets"][0]["name"], "talos")

    def test_unknown_preset_name_is_not_found(self) -> None:
        self.write_json_presets()
        res = self.admin({"action": "presets", "preset": "nope"})
        self.assertEqual(res["error"], "not_found")
        self.assertIn("nope", res["message"])
        self.assertIn(str(self.presets_path), res["message"])

    def test_setting_overrides_the_default_path(self) -> None:
        other = self.write_presets(json.dumps(PRESETS_JSON), name="house.json")
        self.ctx.set_setting("member_presets_file", str(other))
        res = self.admin({"action": "presets"})
        self.assertEqual(
            (res["source"], [p["name"] for p in res["presets"]]),
            (str(other), ["talos", "verify-talos"]),
        )

    def test_blank_setting_keeps_the_default_path(self) -> None:
        self.ctx.set_setting("member_presets_file", "   ")
        res = self.admin({"action": "presets"})
        self.assertEqual(res["source"], str(self.presets_path))

    @unittest.skipUnless(yaml is not None, "PyYAML is not installed")
    def test_yaml_file_is_accepted(self) -> None:
        self.write_presets(
            "talos:\n  role: worker\n  brief: Validate before apply.\n  owned_paths:\n    - infra/talos/\n"
        )
        res = self.admin({"action": "presets"})
        self.assertEqual(len(res["presets"]), 1, res)
        self.assertEqual(res["presets"][0]["owned_paths"], ["infra/talos/"])
        self.assertEqual(res["presets"][0]["description"], "Validate before apply.")


class TestPresetsFileProblems(PresetTestCase):
    def test_unparseable_file_warns_and_breaks_nothing(self) -> None:
        path = self.write_presets("{not json: [")
        listed = self.admin({"action": "presets"})
        self.assertEqual(listed["presets"], [])
        self.assertEqual(len(listed["warnings"]), 1)
        self.assertIn(str(path), listed["warnings"][0])
        self.assertIn("could not be read", listed["warnings"][0])

        started = self.start([{"name": "impl-1", "brief": "Own."}])
        self.assertEqual(started["ok"], True, started)
        self.assertEqual(started["warnings"][-1], listed["warnings"][0])

    def test_unreadable_file_warns(self) -> None:
        path = self.write_presets("{}")
        path.chmod(0o000)
        try:
            res = self.admin({"action": "presets"})
        finally:
            path.chmod(0o600)  # before tearDown removes the tree (a cleanup would run too late)
        self.assertEqual(res["presets"], [])
        self.assertEqual(len(res["warnings"]), 1, res)
        self.assertIn("could not be read", res["warnings"][0])

    def test_non_mapping_file_warns(self) -> None:
        self.write_presets('["talos"]')
        res = self.admin({"action": "presets"})
        self.assertEqual(res["presets"], [])
        self.assertIn("mapping", res["warnings"][0])

    def test_invalid_preset_is_dropped_with_a_warning(self) -> None:
        self.write_json_presets(
            {
                "talos": {"role": "worker", "brief": "Own."},
                "Bad Name": {"brief": "Own."},
                "coordinator": {"brief": "Own."},
                "typo": {"rol": "worker", "brief": "Own."},
                "scout-1": {"role": "scout", "owned_paths": "infra/", "brief": "Own."},
                "long-brief": {"brief": "a" * 4097},
                "blank-brief": {"role": "worker", "brief": "   "},
            }
        )
        res = self.admin({"action": "presets"})
        self.assertEqual([p["name"] for p in res["presets"]], ["talos"])
        joined = "\n".join(res["warnings"])
        for fragment in ("Bad Name", "coordinator", "typo", "scout-1", "long-brief", "blank-brief"):
            self.assertIn(fragment, joined)
        self.assertEqual(len(res["warnings"]), 6, res["warnings"])

    def test_empty_file_is_silent(self) -> None:
        self.write_presets("")
        res = self.admin({"action": "presets"})
        self.assertEqual((res["presets"], res["warnings"]), ([], []))


class TestStartWithPresets(PresetTestCase):
    def test_bare_string_and_preset_key_resolve(self) -> None:
        self.write_json_presets()
        self.ctx.set_delegation(independent_completions=True)
        res = self.start(
            ["talos", {"preset": "verify-talos", "name": "rev-1", "option": "code"}],
            goal="Rotate a node",
        )
        self.assertEqual(res["ok"], True, res)
        sid = res["swarm_id"]
        self.assertEqual([m["name"] for m in res["members"]], ["talos", "rev-1"])
        by_name = {m["name"]: m for m in res["members"]}
        self.assertEqual(by_name["talos"]["role"], "worker")
        self.assertEqual(by_name["talos"]["workspace_policy"], "paths")
        self.assertEqual(by_name["talos"]["owned_paths"], ["infra/talos/"])
        self.assertEqual(by_name["rev-1"]["role"], "verifier")
        self.assertEqual(by_name["rev-1"]["option_hint"], "code", "an explicit field overrides the preset")
        self.assertEqual(_wave_warnings(res["warnings"]), [], res["warnings"])
        envelopes = {e["member"]: e for e in res["brief_envelopes"]}
        self.assertEqual(envelopes["talos"]["marker"], f"[swarm:{sid} member:talos]")
        self.assertEqual(envelopes["talos"]["brief_seq"], 1)
        self.assertIn("brief #1", envelopes["talos"]["header"])
        self.assertIn("Your write set: infra/talos/", envelopes["talos"]["header"])
        self.assertEqual(envelopes["rev-1"]["brief_seq"], 2)
        roster = {m["name"]: m for m in self.admin({"action": "status"})["roster"]}
        self.assertEqual(roster["talos"]["option_hint"], "deep")

    def test_preset_brief_is_posted_verbatim(self) -> None:
        self.write_json_presets()
        sid = self.start(["talos"])["swarm_id"]
        status = self.admin({"action": "status"})
        roster = {m["name"]: m for m in status["roster"]}
        self.assertEqual(roster["talos"]["option_hint"], "deep")
        res = dispatch(ApiContext(db_path=self.ctx.db_path), "GET", f"/swarms/{sid}", {})
        briefs = [(m["seq"], m["kind"], m["text"]) for m in res.body["messages"]]
        self.assertEqual(briefs, [(1, "brief", PRESETS_JSON["talos"]["brief"])])

    def test_explicit_fields_override_the_preset(self) -> None:
        self.write_json_presets()
        res = self.start([{"preset": "talos", "name": "talos-2", "role": "scout", "brief": "Read only."}])
        self.assertEqual(res["ok"], True, res)
        member = res["members"][0]
        self.assertEqual((member["name"], member["role"]), ("talos-2", "scout"))
        self.assertEqual((member["owned_paths"], member["workspace_policy"]), (["infra/talos/"], "paths"))
        envelopes = {e["member"]: e for e in res["brief_envelopes"]}
        self.assertIn("Your write set: infra/talos/", envelopes["talos-2"]["header"])

    def test_unknown_preset_warns_and_enlists_bare(self) -> None:
        self.write_json_presets()
        res = self.start([{"preset": "nope", "name": "w1"}, "talos"])
        self.assertEqual(res["ok"], True, res)
        self.assertEqual([m["name"] for m in res["members"]], ["w1", "talos"])
        preset_warnings = [w for w in res["warnings"] if "preset 'nope'" in w]
        self.assertEqual(len(preset_warnings), 1, res["warnings"])
        self.assertIn(str(self.presets_path), preset_warnings[0])
        self.assertIn("@w1", preset_warnings[0])
        by_name = {e["member"]: e for e in res["brief_envelopes"]}
        self.assertIsNone(by_name["w1"].get("brief_seq"))

    def test_preset_without_name_and_without_definition_is_a_validation_error(self) -> None:
        res = self.start([{"preset": "nope"}])
        self.assertEqual(res["error"], "validation_error", res)
        self.assertFalse(self.ctx.db_path.exists())

    def test_enlist_resolves_presets_too(self) -> None:
        self.write_json_presets()
        self.ctx.set_delegation(independent_completions=True)
        self.start([])
        res = self.admin({"action": "enlist", "members": ["verify-talos"]})
        self.assertEqual(res["ok"], True, res)
        self.assertEqual(res["members"][0]["role"], "verifier")
        self.assertEqual(res["brief_envelopes"][0]["brief_seq"], 1)

    def test_no_file_keeps_the_member_contract_unchanged(self) -> None:
        self.ctx.set_delegation(independent_completions=True)
        res = self.start(WAVE_MIXED)
        self.assertEqual(res["ok"], True, res)
        self.assertEqual(_wave_warnings(res["warnings"]), [])


class TestPresetSchemaAndSkill(PresetTestCase):
    def test_admin_schema_offers_presets(self) -> None:
        props = SWARM_ADMIN_SCHEMA["parameters"]["properties"]
        self.assertIn("presets", props["action"]["enum"])
        self.assertIn("preset", props)
        item = props["members"]["items"]["anyOf"][0]
        self.assertIn("preset", item["properties"])
        self.assertNotIn("name", item.get("required", []))
        self.assertEqual(props["members"]["items"]["anyOf"][1]["type"], "string")
        self.assertEqual(props["members"]["items"]["anyOf"][1]["maxLength"], 24)

    def test_coordinator_skill_tells_the_lead_to_use_presets(self) -> None:
        skill = Path(__file__).resolve().parents[2] / "skills" / "coordinator" / "SKILL.md"
        text = skill.read_text(encoding="utf-8")
        lower = text.lower()
        self.assertIn('swarm_admin(action="presets")', lower)
        self.assertIn('"members": ["', lower)
        self.assertIn("preset", lower)
