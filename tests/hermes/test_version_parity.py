"""Version and package-identity parity tests across manifests and test mocks."""

from __future__ import annotations

import json
import re
import tomllib
import unittest
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
EXPECTED_PLUGIN_KEY = "swarm-board"
EXPECTED_VERSION = "1.0.0-beta.2"
EXPECTED_HOMEPAGE = "https://github.com/bwotec/hermes-swarm"


def _plugin_yaml_scalar(key: str) -> str:
    text = (REPO_ROOT / "plugin.yaml").read_text(encoding="utf-8")
    pattern = rf"""^{re.escape(key)}:\s*(?:"([^"\n]+)"|'([^'\n]+)'|([^\s#\n]+))\s*$"""
    match = re.search(pattern, text, re.MULTILINE)
    if match is None:
        raise AssertionError(f"plugin.yaml has no top-level scalar for {key!r}")
    return next(group for group in match.groups() if group is not None)


def _dashboard_manifest() -> dict[str, Any]:
    raw: Any = json.loads((REPO_ROOT / "dashboard" / "manifest.json").read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise AssertionError("dashboard/manifest.json must decode to a JSON object")
    return raw


class TestVersionParity(unittest.TestCase):
    def test_plugin_yaml_package_identity_and_beta_version(self) -> None:
        self.assertEqual(_plugin_yaml_scalar("name"), EXPECTED_PLUGIN_KEY)
        self.assertEqual(_plugin_yaml_scalar("manifest_version"), "2")
        self.assertEqual(_plugin_yaml_scalar("requires_hermes"), ">=1.0.0")
        self.assertEqual(_plugin_yaml_scalar("version"), EXPECTED_VERSION)
        self.assertEqual(_plugin_yaml_scalar("homepage"), EXPECTED_HOMEPAGE)

    def test_dashboard_manifest_matches_plugin_yaml_version(self) -> None:
        dashboard = _dashboard_manifest()
        self.assertEqual(dashboard.get("name"), EXPECTED_PLUGIN_KEY)
        self.assertEqual(dashboard.get("version"), _plugin_yaml_scalar("version"))
        self.assertEqual(dashboard.get("version"), EXPECTED_VERSION)

    def test_pyproject_remains_tooling_only_without_version(self) -> None:
        data = tomllib.loads((REPO_ROOT / "pyproject.toml").read_text(encoding="utf-8"))
        self.assertNotIn("project", data)
        self.assertNotIn("version", data)

    def test_desktop_health_mock_matches_plugin_version(self) -> None:
        harness = (REPO_ROOT / "tests" / "desktop" / "harness.mjs").read_text(encoding="utf-8")
        match = re.search(
            r"plugin:\s*'swarm-board',\s*\n\s*version:\s*'([^']+)'",
            harness,
        )
        self.assertIsNotNone(match, "tests/desktop/harness.mjs health mock must declare swarm-board version")
        assert match is not None
        self.assertEqual(match.group(1), _plugin_yaml_scalar("version"))
        self.assertEqual(match.group(1), EXPECTED_VERSION)


if __name__ == "__main__":
    unittest.main()
