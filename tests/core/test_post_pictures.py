"""The picture of a post through SwarmBoard: what is stored, refused, kept and removed."""

from __future__ import annotations

import sqlite3
import threading
import unittest
from contextlib import closing
from functools import partial
from typing import Any

from swarm_board.core.board import SwarmBoard
from swarm_board.core.decisions import ImageFile, validate_image
from swarm_board.core.models import MessageDraft, NotFoundError, ValidationError
from swarm_board.core.post_pictures import load_picture, load_pictures
from tests.core.test_decision_images_556 import JPEG, MIB, WEBP, image, png
from tests.core.test_decisions_551 import DecisionCase


def picture(data: bytes | None = None, caption: str = "The screen") -> ImageFile:
    return validate_image(image(data, caption), "picture")


class PictureCase(DecisionCase):
    def show(self, caption: str, data: bytes | None = None, *, sid: str = "", author: str = "coder-1") -> int:
        """Post one picture and return the number of the post."""
        draft = MessageDraft(author=author, text=f"[checkpoint] {caption}")
        stored = self.board.post_once(
            sid or self.sid, draft, None, lambda _, r: {"seq": r.message.seq}, picture=picture(data, caption)
        )
        return int(stored["seq"])

    def listed(self, sid: str = "") -> list[tuple[int, str, bool]]:
        found = self.board.db.read(lambda conn: load_pictures(conn, sid or self.sid))
        return [(p.seq, p.caption, p.kept) for p in found]

    def file(self, seq: int, sid: str = "") -> ImageFile:
        return self.board.db.read(lambda conn: load_picture(conn, sid or self.sid, seq))

    def blobs(self) -> list[tuple[str, int, int]]:
        with closing(sqlite3.connect(self.path)) as conn:
            return conn.execute(
                "SELECT swarm_id, seq, length(bytes) FROM post_pictures WHERE bytes IS NOT NULL ORDER BY 1, 2"
            ).fetchall()


class TestStoredPictures(PictureCase):
    def test_a_picture_is_stored_unchanged_with_its_post(self) -> None:
        before = self.swarm()
        for caption, mime, data in (
            ("First try", "image/png", png(size=MIB)),
            ("Cards", "image/jpeg", JPEG),
            ("Green button", "image/webp", WEBP),
        ):
            seq = self.show(caption, data)
            self.assertEqual(self.file(seq), ImageFile(mime=mime, caption=caption, data=data))
            self.assertEqual((self.last_post().seq, self.last_post().author), (seq, "coder-1"))
        self.assertEqual(
            self.swarm().rev, before.rev + 3, "a picture is part of its post, not a second write"
        )

    def test_the_list_has_the_time_of_the_post_and_no_bytes(self) -> None:
        self.now += 60
        seq = self.show("First try")
        found = self.board.db.read(lambda conn: load_pictures(conn, self.sid))
        self.assertEqual(
            [(p.seq, p.caption, p.at, p.kept) for p in found], [(seq, "First try", self.now, True)]
        )

    def test_a_failure_at_the_picture_stores_no_post(self) -> None:
        with closing(sqlite3.connect(self.path)) as conn:
            conn.execute(
                "CREATE TRIGGER fail BEFORE INSERT ON post_pictures "
                "BEGIN SELECT RAISE(ABORT, 'disk trouble'); END"
            )
        self.assert_refused_unchanged(sqlite3.Error, "disk trouble", partial(self.show, "First try"))

    def test_only_the_picture_of_that_post_in_that_swarm_is_found(self) -> None:
        seq = self.show("First try")
        other = self.start("lead-2")
        for sid, number in ((self.sid, 1), (self.sid, seq + 1), (other, seq), ("sw_missing", seq)):
            with (
                self.subTest(sid=sid, seq=number),
                self.assertRaisesRegex(NotFoundError, f"#{number} has no"),
            ):
                self.file(number, sid)

    def test_what_is_not_a_picture_with_a_caption_is_refused(self) -> None:
        for naming, value in (
            ("picture must be an object", "/shot.png"),
            (r"picture\.data .*1048576", image(png(size=MIB + 1))),
            ("picture must be a PNG, JPEG or WebP image", image(b"<svg/>")),
            (r"picture\.caption", {"data": png()}),
            (r"picture\.caption", image(caption="  ")),
            (r"picture\.caption exceeds 120", image(caption="c" * 121)),
        ):
            with self.subTest(naming=naming), self.assertRaisesRegex(ValidationError, naming):
                validate_image(value, "picture")


class TestKeptPictures(PictureCase):
    def test_the_fifth_picture_removes_the_oldest_and_its_post_stays(self) -> None:
        seqs = [self.show(f"Try {n}", png(n)) for n in range(1, 5)]
        self.assertEqual([kept for *_, kept in self.listed()], [True] * 4)
        self.board.post_message(self.sid, MessageDraft(author="coder-1", text="no picture here"))
        seqs.append(self.show("Try 5", png(5)))
        self.assertEqual(
            self.listed(),
            [(seq, f"Try {n}", n > 1) for n, seq in enumerate(seqs, start=1)],
        )
        with self.assertRaisesRegex(NotFoundError, f"The picture of #{seqs[0]} is no longer kept"):
            self.file(seqs[0])
        self.assertEqual([self.file(seq).data for seq in seqs[1:]], [png(n) for n in range(2, 6)])
        self.assertEqual(len(self.board.read_messages(self.sid).messages), 7)

    def test_each_swarm_has_its_own_four(self) -> None:
        other = self.start("lead-2")
        for n in range(6):
            self.show(f"Try {n}")
        for n in range(3):
            self.show(f"Other {n}", sid=other)
        self.assertEqual([sum(kept for *_, kept in self.listed(sid)) for sid in (self.sid, other)], [4, 3])

    def test_two_writers_at_once_leave_the_four_newest(self) -> None:
        start = threading.Barrier(2)
        failed: list[BaseException] = []

        def write(name: str) -> None:
            board = SwarmBoard(self.path, clock=lambda: float(self.now))
            try:
                start.wait(10)
                for n in range(8):
                    draft = MessageDraft(author=name, text=f"try {n}")
                    board.post_once(
                        self.sid, draft, None, lambda *_: {}, picture=picture(png(n), f"{name} {n}")
                    )
            except BaseException as exc:
                failed.append(exc)

        writers = [threading.Thread(target=write, args=(name,)) for name in ("coder-1", "coordinator")]
        for writer in writers:
            writer.start()
        for writer in writers:
            writer.join(30)
        self.assertEqual(failed, [])
        found = self.listed()
        self.assertEqual([kept for *_, kept in found], [False] * 12 + [True] * 4)

    def test_closing_or_abandoning_removes_all_pictures_and_no_caption(self) -> None:
        kept = self.start("lead-other")
        self.show("Stays", sid=kept)
        for state in ("closed", "abandoned"):
            with self.subTest(state=state):
                self.sid = self.start(f"lead-{state}")
                seq = self.show("First try")
                self.board.close_swarm(self.sid, state=state)
                self.assertEqual(self.listed(), [(seq, "First try", False)])
        self.assertEqual([sid for sid, *_ in self.blobs()], [kept])

    def test_retention_removes_the_rows_with_their_swarm_only(self) -> None:
        self.show("First try")
        self.board.close_swarm(self.sid)
        kept = self.start("lead-2")
        self.show("Stays", sid=kept)
        self.now += 31 * 86400
        self.assertEqual(self.board.prune_closed_swarms(apply=True).deleted_ids, (self.sid,))
        with closing(sqlite3.connect(self.path)) as conn:
            self.assertEqual(conn.execute("SELECT swarm_id FROM post_pictures").fetchall(), [(kept,)])

    def test_neither_a_picture_nor_its_caption_is_in_the_audit_trail(self) -> None:
        before = self.audit()
        self.show("Secret screen")
        self.assertEqual(self.audit(), before)


class TestRepeatedKey(PictureCase):
    def test_a_repeat_stores_neither_a_second_post_nor_a_second_picture(self) -> None:
        def send(data: bytes) -> dict[str, Any]:
            draft = MessageDraft(author="coder-1", text="[done] the form")
            shown = picture(data)
            return self.board.post_once(
                self.sid, draft, "form-1", lambda _, r: {"seq": r.message.seq}, picture=shown
            )

        first = send(png(1))
        self.assertEqual(send(png(1)), first)
        self.assertEqual(self.listed(), [(first["seq"], "The screen", True)])


if __name__ == "__main__":
    unittest.main()
