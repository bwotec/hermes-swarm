"""Keep both guides in sync with the SQLite schema written on open."""

import re
import unittest
from pathlib import Path

from swarm_board.core.db import SCHEMA_VERSION

ROOT = Path(__file__).resolve().parents[2]


class SchemaDocsTests(unittest.TestCase):
    def test_guides_name_the_current_schema(self) -> None:
        readme = (ROOT / "README.md").read_text(encoding="utf-8")
        guide = (ROOT / "docs/operations.md").read_text(encoding="utf-8")
        version = str(SCHEMA_VERSION)
        self.assertEqual(
            re.findall(
                r"This build uses SQLite schema version `(\d+)`, stored as `user_version = (\d+)`", readme
            ),
            [(version, version)],
        )
        self.assertEqual(re.findall(r"This build writes schema `user_version` `(\d+)`", guide), [version])
