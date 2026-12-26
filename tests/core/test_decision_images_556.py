"""The pictures of a Decision through SwarmBoard: what is stored, refused, kept and removed."""

from __future__ import annotations

import sqlite3
import struct
import unittest
import zlib
from contextlib import closing
from functools import partial
from typing import Any

from swarm_board.core.decisions import AnswerItem
from swarm_board.core.models import ConflictError, ValidationError
from tests.core.test_decisions_551 import DecisionCase, fields

MIB = 1024 * 1024
JPEG = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00"
WEBP = b"RIFF\x1a\x00\x00\x00WEBPVP8L\x0d\x00\x00\x00"


def png(shade: int = 0, size: int = 0) -> bytes:
    """A valid 1x1 grey PNG of `shade`, padded after its end to `size` bytes."""

    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    header = struct.pack(">IIBBBBB", 1, 1, 8, 0, 0, 0, 0)
    pixels = zlib.compress(bytes((0, shade)))
    image = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", pixels) + chunk(b"IEND", b"")
    return image.ljust(size, b"\0")


def image(data: Any = None, caption: Any = "The screen") -> dict[str, Any]:
    return {"data": png() if data is None else data, "caption": caption}


class ImageCase(DecisionCase):
    def rows(self, n: int = 1) -> list[tuple[int, str, str, bytes]]:
        with closing(sqlite3.connect(self.path)) as conn:
            return conn.execute(
                "SELECT k, mime, caption, bytes FROM decision_images WHERE n = ? ORDER BY k", (n,)
            ).fetchall()

    def listed(self, n: int = 1) -> list[tuple[int, str]]:
        return [(i.k, i.caption) for i in self.board.list_decisions(self.sid)[n - 1].images]

    def revise(self, **changes: Any) -> Any:
        return self.board.revise_decision(self.sid, 1, changes)


class TestStoredImages(ImageCase):
    def test_ask_copies_each_image_in_order_with_the_type_of_its_content(self) -> None:
        asked = self.ask(images=[image(png(9), "Before"), image(JPEG, "After"), image(WEBP, " Phone ")])
        self.assertEqual(
            self.rows(),
            [
                (1, "image/png", "Before", png(9)),
                (2, "image/jpeg", "After", JPEG),
                (3, "image/webp", "Phone", WEBP),
            ],
        )
        self.assertEqual(self.listed(), [(1, "Before"), (2, "After"), (3, "Phone")])
        self.assertEqual(asked, self.board.list_decisions(self.sid)[0])

    def test_each_decision_lists_only_its_own_images(self) -> None:
        self.ask(images=[image(caption="one")])
        self.ask()
        self.ask(images=[image(caption="three")])
        self.assertEqual([self.listed(n) for n in (1, 2, 3)], [[(1, "one")], [], [(1, "three")]])

    def test_the_other_stored_fields_do_not_change_with_images(self) -> None:
        self.ask()
        self.ask(images=[image()])
        with closing(sqlite3.connect(self.path)) as conn:
            bodies = conn.execute("SELECT body_json, details_md FROM decisions ORDER BY n").fetchall()
        self.assertEqual(bodies[0], bodies[1])
        self.assertEqual(self.audit()[-1][2].keys(), self.audit()[-2][2].keys())

    def test_an_image_may_have_exactly_one_mebibyte(self) -> None:
        self.ask(images=[image(png(size=MIB))])
        self.assertEqual(len(self.rows()[0][3]), MIB)

    def test_a_swarm_holds_twenty_mebibytes_in_all_its_decisions(self) -> None:
        full = [image(png(size=MIB))] * 4
        for _ in range(5):
            self.ask(images=full)
        self.board.withdraw_decision(self.sid, 5, "Not needed.")
        self.assert_refused_unchanged(ConflictError, "20 MiB", partial(self.ask, images=[image()]))
        self.revise(images=full)
        self.assertEqual(len(self.rows()), 4)
        other = self.start("lead-2")
        self.assertEqual(len(self.board.ask_decision(other, fields(images=full)).images), 4)


class TestRefusedImages(ImageCase):
    def test_anything_else_is_refused_by_name_with_nothing_written(self) -> None:
        self.ask(images=[image(png(1), "kept")])
        good = image()
        for naming, images in (
            ("images must be a list", [good] * 5),
            ("images must be a list", good),
            (r"images\[0\] must be an object", ["/shot.png"]),
            (r"images\[1\]\.path", [good, {**good, "path": "/shot.png"}]),
            (r"images\[1\] .*PNG, JPEG or WebP", [good, image(b"GIF89a" + bytes(20))]),
            (r"images\[0\] .*PNG, JPEG or WebP", [image(b"<svg xmlns='http://www.w3.org/2000/svg'/>")]),
            (r"images\[0\] .*PNG, JPEG or WebP", [image(b"")]),
            (r"images\[0\] .*PNG, JPEG or WebP", [image(png()[:8])]),
            (r"images\[0\] .*PNG, JPEG or WebP", [image(b"RIFF\x1a\x00\x00\x00WAVEfmt ")]),
            (r"images\[0\]\.data", [image("text")]),
            (r"images\[0\]\.data", [{"caption": "x"}]),
            (r"images\[0\]\.data .*1048576", [image(png(size=MIB + 1))]),
            (r"images\[0\]\.caption", [{"data": png()}]),
            (r"images\[0\]\.caption", [image(caption="  ")]),
            (r"images\[0\]\.caption exceeds 120", [image(caption="c" * 121)]),
        ):
            with self.subTest(naming=naming):
                self.assert_refused_unchanged(ValidationError, naming, partial(self.ask, images=images))
                self.assert_refused_unchanged(ValidationError, naming, partial(self.revise, images=images))

    def test_a_failure_at_the_image_rows_rolls_everything_back(self) -> None:
        self.ask(images=[image(png(1), "kept")])
        with closing(sqlite3.connect(self.path)) as conn:
            conn.execute(
                "CREATE TRIGGER fail BEFORE INSERT ON decision_images WHEN NEW.k = 2 "
                "BEGIN SELECT RAISE(ABORT, 'disk trouble'); END"
            )
        two = [image(png(2)), image(png(3))]
        self.assert_refused_unchanged(sqlite3.Error, "disk trouble", partial(self.ask, images=two))
        self.assert_refused_unchanged(sqlite3.Error, "disk trouble", partial(self.revise, images=two))


class TestRevisedAndRemovedImages(ImageCase):
    def test_a_revision_without_new_images_keeps_the_old_ones(self) -> None:
        self.ask(images=[image(png(1), "Before"), image(png(2), "After")])
        before = self.rows()
        for changes in (
            {"title": "Again?"},
            {"blocks": None, "images": None},
            {"summary": "s", "images": []},
        ):
            self.revise(**changes)
            self.assertEqual(self.rows(), before)
        self.assertEqual(self.board.list_decisions(self.sid)[0].rev, 4)

    def test_new_images_replace_all_the_old_ones_and_nothing_else(self) -> None:
        self.ask(details="# Long", images=[image(png(1), "Before"), image(png(2), "After")])
        self.ask(images=[image(png(3), "other card")])
        revised = self.revise(images=[image(JPEG, "Now")])
        self.assertEqual((revised.rev, revised.title), (2, "Which store?"))
        self.assertEqual(self.rows(), [(1, "image/jpeg", "Now", JPEG)])
        self.assertEqual(self.board.decision_details(self.sid, 1), "# Long")
        self.assertEqual(self.listed(2), [(1, "other card")])

    def test_an_answered_decision_keeps_its_images(self) -> None:
        self.ask(images=[image(png(1), "Before")])
        self.board.answer_decisions(self.sid, "b1", [AnswerItem(1, 1, "A")])
        self.assert_refused_unchanged(ConflictError, "answered", partial(self.revise, images=[image()]))
        self.assertEqual(self.listed(), [(1, "Before")])

    def test_retention_removes_the_images_with_their_swarm_only(self) -> None:
        self.ask(images=[image(png(1)), image(png(2))])
        self.board.close_swarm(self.sid)
        kept = self.start("lead-2")
        self.board.ask_decision(kept, fields(images=[image(png(3))]))
        self.now += 31 * 86400
        self.assertEqual(self.board.prune_closed_swarms(apply=True).deleted_ids, (self.sid,))
        with closing(sqlite3.connect(self.path)) as conn:
            left = conn.execute("SELECT swarm_id, bytes FROM decision_images").fetchall()
        self.assertEqual(left, [(kept, png(3))])


if __name__ == "__main__":
    unittest.main()
