"""swarm_admin ask with images: files the Lead names are checked, copied, and never named again."""

from __future__ import annotations

import json
import os
import sqlite3
import unittest
from contextlib import closing
from functools import partial
from pathlib import Path
from typing import Any

from tests.core.test_decision_images_556 import JPEG, MIB, WEBP, png
from tests.hermes.test_decision_tool_552 import DecisionToolCase, _no_hang, fields


class TestAskWithImages(DecisionToolCase):
    def file(self, content: bytes, name: str = "shot.png") -> Path:
        path = self.root / name
        path.write_bytes(content)
        return path

    def rows(self) -> list[tuple[int, int, str, str, bytes]]:
        with closing(sqlite3.connect(self.db_path)) as conn:
            return conn.execute(
                "SELECT n, k, mime, caption, bytes FROM decision_images ORDER BY n, k"
            ).fetchall()

    def test_the_files_are_copied_when_the_decision_is_asked_or_revised(self) -> None:
        before = self.file(png(1), "before.txt")  # the name says nothing
        after = self.file(JPEG, "after.png")
        asked = self.ask(
            images=[{"path": str(before), "caption": "Before"}, {"path": str(after), "caption": "After"}]
        )
        self.assertEqual(set(asked), {"ok", "decision", "seq", "rev"})
        before.unlink()
        after.write_bytes(WEBP)
        first = [(1, 1, "image/png", "Before", png(1)), (1, 2, "image/jpeg", "After", JPEG)]
        self.assertEqual(self.rows(), first)
        self.assertTrue(self.admin("ask", id="D1", title="Again?", images=None)["ok"])
        self.assertEqual(self.rows(), first)
        self.assertTrue(self.admin("ask", id="D1", images=[{"path": str(after), "caption": "Now"}])["ok"])
        self.assertEqual(self.rows(), [(1, 1, "image/webp", "Now", WEBP)])
        self.assertNotIn(str(self.root), "\n".join(self.dump()))

    def test_the_limit_is_inclusive_and_a_huge_file_is_not_read_whole(self) -> None:
        self.ask(images=[{"path": str(self.file(png(size=MIB))), "caption": "Full"}])
        self.assertEqual(len(self.rows()[0][4]), MIB)
        over = self.file(png(size=MIB + 1), "over.png")
        huge = self.file(png(), "huge.png")
        os.truncate(huge, 1 << 40)
        for path in (over, huge):
            with self.subTest(path.name), _no_hang():
                self.assert_refused_without_its_path("images[0].path", [{"path": str(path), "caption": "x"}])

    def test_an_unusable_file_is_refused_with_nothing_written_and_no_path_in_the_answer(self) -> None:
        good = {"path": str(self.file(png())), "caption": "Good"}
        os.mkfifo(self.root / "pipe")
        os.symlink(self.root / "pipe", self.root / "pipe-link")
        for label, value in (
            ("relative", "shot.png"),
            ("home", "~/shot.png"),
            ("missing", str(self.root / "missing.png")),
            ("directory", str(self.root)),
            ("fifo", str(self.root / "pipe")),
            ("link to a fifo", str(self.root / "pipe-link")),
            ("device", "/dev/zero"),
            ("null byte", f"{good['path']}\x00"),
            ("half a character", f"{self.root}/\ud800.png"),
            ("not a string", 7),
            ("absent", None),
        ):
            with self.subTest(label), _no_hang():
                self.assert_refused_without_its_path(
                    "images[1].path", [good, {"path": value, "caption": "x"}]
                )

    def test_a_file_or_a_list_of_the_wrong_kind_is_refused(self) -> None:
        good = {"path": str(self.file(png())), "caption": "Good"}
        fake = str(self.file(b"<html>", "fake.png"))
        for naming, images in (
            ("images[1] must be a PNG, JPEG or WebP image", [good, {"path": fake, "caption": "x"}]),
            ("images[0].caption", [{"path": good["path"]}]),
            ("images[0].data", [{**good, "data": "x"}]),
            ("images[0] must be an object", [good["path"]]),
            ("images must be a list", good),
            ("images must be a list", [good] * 5),
        ):
            with self.subTest(naming=naming):
                self.assert_refused_without_its_path(naming, images)

    def test_too_many_files_are_refused_before_any_is_opened(self) -> None:
        missing = {"path": str(self.root / "missing.png"), "caption": "x"}
        self.assert_refused_without_its_path("images must be a list", [missing] * 5)

    def test_the_schema_offers_the_images(self) -> None:
        schema = self.ctx.tools["swarm_admin"].schema["parameters"]["properties"]["decision"]["properties"]
        self.assertEqual(set(schema["images"]["items"]["properties"]), {"path", "caption"})

    def assert_refused_without_its_path(self, naming: str, images: Any) -> None:
        with self.assertNoLogs():
            refused = self.assert_refused(naming, partial(self.admin, "ask", **fields(images=images)))
        self.assertEqual(refused["error"], "validation_error")
        self.assertNotIn(str(self.root), json.dumps(refused))


if __name__ == "__main__":
    unittest.main()
