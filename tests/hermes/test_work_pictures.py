"""swarm_post with a picture: the file is checked and copied as for a Decision, and never named again."""

from __future__ import annotations

import json
import os
import re
import sqlite3
import unittest
from contextlib import closing
from pathlib import Path
from typing import Any
from unittest import mock

from swarm_board.core.db import SwarmDB
from tests.core.test_decision_images_556 import JPEG, MIB, WEBP, png
from tests.hermes.test_decision_tool_552 import _no_hang
from tests.hermes.test_post_keys import PostCase

ROOT = Path(__file__).resolve().parents[2]
SETTING = "work_pictures"


class PictureToolCase(PostCase):
    def setUp(self) -> None:
        super().setUp()
        self.ctx.attachment_host(self, self.root)

    def file(self, content: bytes, name: str = "shot.png") -> str:
        path = self.root / name
        path.write_bytes(content)
        return str(path)

    def shot(self, caption: str = "The form", **more: Any) -> dict[str, Any]:
        return {"path": self.file(png()), "caption": caption, **more}

    def rows(self) -> list[tuple[str, str, str, bytes | None]]:
        with closing(sqlite3.connect(self.db_path)) as conn:
            return conn.execute(
                "SELECT m.author, p.caption, p.mime, p.bytes FROM post_pictures AS p "
                "JOIN messages AS m USING (swarm_id, seq) ORDER BY p.seq"
            ).fetchall()


class TestPostWithAPicture(PictureToolCase):
    def test_a_member_and_the_lead_attach_a_copy_under_their_own_name(self) -> None:
        shot = self.file(png(1), "shot.txt")  # the name of the file says nothing
        plain = self.stored("impl-1", "[checkpoint] The form.")
        told = self.stored(
            "impl-1", "[checkpoint] The button.", picture={"path": shot, "caption": " Green button "}
        )
        self.assertEqual(set(told), set(plain), "the answer is the one of any post")
        Path(shot).write_bytes(WEBP)
        self.stored("coordinator", "The same page now.", picture={"path": shot, "caption": "Prices"})
        Path(shot).unlink()
        self.assertEqual(
            self.rows(),
            [
                ("impl-1", "Green button", "image/png", png(1)),
                ("coordinator", "Prices", "image/webp", WEBP),
            ],
        )
        self.assertNotIn(str(self.root), "\n".join(self.dump()))

    def test_a_link_to_a_regular_picture_is_followed_as_for_a_decision(self) -> None:
        os.symlink(self.file(png(1)), self.root / "newest.png")
        self.stored("impl-1", "Look.", picture={"path": str(self.root / "newest.png"), "caption": "Newest"})
        self.assertEqual(self.rows(), [("impl-1", "Newest", "image/png", png(1))])

    def test_no_argument_says_who_attached_it(self) -> None:
        for extra in ({"author": "rev-1"}, {"as": "rev-1"}, {"member": "rev-1"}, {"data": "x"}):
            with self.subTest(extra):
                refused = self.refused("impl-1", "Look.", "validation_error", picture=self.shot(**extra))
                self.assertIn(f"Unknown key picture.{next(iter(extra))}", refused["message"])

    def test_a_post_without_a_picture_is_as_before(self) -> None:
        self.stored("impl-1", "One.")
        self.stored("impl-1", "Two.", picture=None)
        self.assertEqual(self.rows(), [])

    def test_a_reader_of_the_board_gets_neither_the_picture_nor_its_caption(self) -> None:
        self.stored("impl-1", "[checkpoint] Look.", picture=self.shot("Private caption"))
        for name in ("rev-1", "coordinator"):
            ids = {"conversation_id": "lead-conv-1"}
            read = (
                self.ctx.call_as_lead("swarm_read", {"tail": 5}, session_id="lead-session-1", **ids)
                if name == "coordinator"
                else self.ctx.call_as_child(
                    "swarm_read", {"tail": 5}, session_id="child-rev-1", task_id="sa-rev-1", **ids
                )
            )
            self.assertIn("[checkpoint] Look.", json.dumps(read))
            self.assertNotIn("Private caption", json.dumps(read))

    def test_the_file_is_read_before_the_store_is_locked(self) -> None:
        order: list[str] = []
        real_open, real_write = os.open, SwarmDB.write_transaction

        def opened(path: Any, *args: Any, **kw: Any) -> Any:
            if str(path).endswith("shot.png"):
                order.append("file")
            return real_open(path, *args, **kw)

        def locked(db: SwarmDB, fn: Any, **kw: Any) -> Any:
            order.append("lock")
            return real_write(db, fn, **kw)

        shot = self.shot()
        with mock.patch("os.open", opened), mock.patch.object(SwarmDB, "write_transaction", locked):
            self.stored("impl-1", "Look.", picture=shot)
        self.assertEqual(order[:2], ["file", "lock"])
        self.assertEqual(order.count("file"), 1)


class TestRefusedPicture(PictureToolCase):
    def assert_refused(self, naming: str, picture: Any) -> None:
        """Nothing is stored, and the answer says what to do and names no path."""
        with self.assertNoLogs(), _no_hang():
            refused = self.refused("impl-1", "[done] The form.", "validation_error", picture=picture)
        self.assertIn(naming, refused["message"])
        self.assertRegex(refused["message"], r"(call again|that you can read now)\.$")
        self.assertNotIn(str(self.root), json.dumps(refused))

    def test_an_unusable_file_is_refused_as_for_a_decision(self) -> None:
        good = self.file(png())
        os.mkfifo(self.root / "pipe")
        os.symlink(self.root / "pipe", self.root / "pipe-link")
        os.symlink(self.root, self.root / "folder-link")
        for label, value in (
            ("relative", "shot.png"),
            ("home", "~/shot.png"),
            ("missing", str(self.root / "missing.png")),
            ("directory", str(self.root)),
            ("fifo", str(self.root / "pipe")),
            ("link to a fifo", str(self.root / "pipe-link")),
            ("link to a directory", str(self.root / "folder-link")),
            ("device", "/dev/zero"),
            ("null byte", f"{good}\x00"),
            ("not a string", 7),
            ("absent", None),
        ):
            with self.subTest(label):
                self.assert_refused("picture.path", {"path": value, "caption": "x"})

    def test_a_large_file_a_wrong_type_or_no_caption_is_refused(self) -> None:
        full = self.file(png(size=MIB), "full.png")
        self.stored("impl-1", "At the limit.", picture={"path": full, "caption": "Full"})
        huge = self.file(png(), "huge.png")
        os.truncate(huge, 1 << 40)
        good = self.file(JPEG)
        for naming, picture in (
            (
                "picture.path names a file over 1048576 bytes",
                {"path": self.file(png(size=MIB + 1), "over.png"), "caption": "x"},
            ),
            ("picture.path names a file over 1048576 bytes", {"path": huge, "caption": "x"}),
            (
                "picture must be a PNG, JPEG or WebP image",
                {"path": self.file(b"<html>", "fake.png"), "caption": "x"},
            ),
            ("picture.caption must be a non-empty string", {"path": good}),
            ("picture.caption", {"path": good, "caption": "  "}),
            ("picture.caption exceeds 120", {"path": good, "caption": "c" * 121}),
            ("picture must be an object", good),
            ("picture must be an object", [{"path": good, "caption": "x"}]),
        ):
            with self.subTest(naming=naming):
                self.assert_refused(naming, picture)

    def test_who_is_not_on_the_board_gets_no_file_read(self) -> None:
        refused = self.ctx.call_as_child(
            "swarm_post",
            {"text": "Look.", "picture": {"path": str(self.root / "missing.png"), "caption": "x"}},
            session_id="stranger",
            conversation_id="lead-conv-1",
            task_id="sa-stranger",
        )
        self.assertEqual(refused["error"], "not_bound")


class TestTheSwitch(PictureToolCase):
    def test_off_refuses_the_picture_and_reads_no_file(self) -> None:
        for value in (False, "off", "no", 0, "False"):
            self.ctx.set_setting(SETTING, value)
            with self.subTest(value):
                refused = self.refused(
                    "impl-1", "Look.", "validation_error", picture={"path": "/missing.png", "caption": "x"}
                )
                self.assertIn("Pictures on posts are turned off", refused["message"])
                self.assertTrue(refused["message"].endswith("Post again without picture."), refused)
        self.stored("impl-1", "Look.")

    def test_every_other_value_leaves_it_on(self) -> None:
        for value in (True, None, "on", 1):
            self.ctx.set_setting(SETTING, value)
            with self.subTest(value):
                self.stored("impl-1", f"Look {value}.", picture=self.shot())

    def test_the_manifest_has_it_on_and_says_what_a_picture_can_show(self) -> None:
        manifest = (ROOT / "plugin.yaml").read_text(encoding="utf-8")
        found = re.search(
            rf'\n  {SETTING}:\n    type: bool\n    default: true\n.*\n    description: "(.*)"', manifest
        )
        assert found is not None
        self.assertIn("private data", found[1])
        guide = (ROOT / "docs/operations.md").read_text(encoding="utf-8")
        self.assertIn(f"plugins.entries.swarm-board.settings.{SETTING} — {found[1]}\n", guide)


class TestHowAMemberLearnsOfIt(PictureToolCase):
    def test_the_schema_of_the_tool_offers_the_picture(self) -> None:
        schema = self.ctx.tools["swarm_post"].schema["parameters"]
        self.assertEqual(schema["required"], ["text"])
        offered = schema["properties"]["picture"]
        self.assertEqual(set(offered["properties"]), {"path", "caption"})
        self.assertEqual((offered["required"], offered["additionalProperties"]), (["path", "caption"], False))
        for words in ("PNG, JPEG or WebP", "1 MiB", "private data", "keeps its four newest"):
            self.assertIn(words, offered["description"])


if __name__ == "__main__":
    unittest.main()
