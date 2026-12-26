"""The pictures of posts in the API: a short list in the detail, and one route that serves one picture."""

from __future__ import annotations

import base64
import json
import sqlite3
import unittest
from contextlib import closing
from typing import Any

from swarm_board.api.handlers import dispatch
from swarm_board.core.decisions import validate_image
from swarm_board.core.models import MessageDraft
from tests.core.test_decision_images_556 import MIB, WEBP, image, png

from .poll_story import PartsClient
from .test_decisions_553 import _DecisionCase, _RouterCase
from .test_http_api import _ApiCase


class _PictureCase(_DecisionCase):
    def show(self, caption: str, data: bytes | None = None, sid: str = "") -> int:
        draft = MessageDraft(author="impl-1", text=f"[checkpoint] {len(caption)} letters")
        picture = validate_image(image(data, caption), "picture")
        stored = self.board().post_once(
            sid or self.sid, draft, None, lambda _, r: {"seq": r.message.seq}, picture=picture
        )
        return int(stored["seq"])

    def path(self, seq: object, sid: str = "") -> str:
        return f"/swarms/{sid or self.sid}/pictures/{seq}"

    def detail(self, **query: str) -> dict[str, Any]:
        return self.get_ok(f"/swarms/{self.sid}", **query)

    def turn(self, value: Any) -> None:
        self.config = {"plugins": {"entries": {"swarm-board": {"settings": {"work_pictures": value}}}}}


class TestPicturesInTheDetail(_PictureCase):
    def test_the_four_newest_are_named_oldest_first_and_each_post_has_its_caption(self) -> None:
        before = self.detail()["head_seq"]
        seqs = [self.show(f"Try {n}", png(n)) for n in range(1, 6)]
        detail = self.detail()
        at = {post["seq"]: post["created_at"] for post in detail["messages"]}
        self.assertEqual(
            detail["pictures"],
            [{"seq": seq, "caption": f"Try {n}", "at": at[seq]} for n, seq in enumerate(seqs, 1) if n > 1],
        )
        shown = {post["seq"]: post["picture"] for post in detail["messages"] if "picture" in post}
        self.assertEqual(shown, {seq: f"Try {n}" for n, seq in enumerate(seqs, 1)})
        older = self.get_ok(f"/swarms/{self.sid}/messages")["messages"]
        self.assertEqual({post["seq"]: post["picture"] for post in older if "picture" in post}, shown)
        self.assertEqual(seqs[0], before + 1)

    def test_a_swarm_without_pictures_gets_the_answer_of_before(self) -> None:
        detail = self.detail()
        self.assertNotIn("pictures", detail)
        self.assertEqual([post for post in detail["messages"] if "picture" in post], [])
        parts = self.detail(parts="")["parts"]
        self.assertNotIn("pictures", [part["key"] for part in parts])

    def test_a_poll_brings_the_list_once_and_never_the_bytes(self) -> None:
        client = PartsClient(self.ctx(), self.sid)
        client.ask()
        self.show("First try", png(77, size=MIB))
        client.poll()
        self.assertIn("pictures", client.came())
        self.assertLess(len(json.dumps(client.answer)), 10_000)
        quiet = client.poll()
        self.assertEqual((quiet["unchanged"], client.came()), (True, []))
        self.assertNotIn("pictures", client.answer)
        self.board().post_message(self.sid, MessageDraft(author="impl-1", text="no picture"))
        client.poll()
        self.assertNotIn("pictures", client.came(), "a post without a picture brings only the token")

    def test_a_closed_swarm_keeps_the_captions_and_no_picture(self) -> None:
        seq = self.show("First try")
        self.board().close_swarm(self.sid)
        detail = self.detail()
        self.assertEqual(detail["pictures"], [])
        self.assertEqual([p["picture"] for p in detail["messages"] if p["seq"] == seq], ["First try"])
        self.assertEqual(self.error(self.path(seq)), (404, "not_found"))


class TestPictureRoute(_PictureCase):
    def test_the_route_returns_one_stored_picture(self) -> None:
        for data, mime in ((png(1), "image/png"), (WEBP, "image/webp")):
            seq = self.show("Try", data)
            self.assertEqual(
                self.get_ok(self.path(seq)),
                {"seq": seq, "mime": mime, "data": base64.b64encode(data).decode("ascii")},
            )

    def test_only_a_kept_picture_of_that_post_in_that_swarm_is_served(self) -> None:
        seqs = [self.show(f"Try {n}") for n in range(5)]
        other = self.seed_swarm("lead-2")
        for path in (
            self.path(seqs[0]),
            self.path(1),
            self.path(2**62),
            self.path(seqs[1], other),
            self.path(seqs[1], "sw_missing"),
        ):
            self.assertEqual(self.error(path), (404, "not_found"), path)
        for bad in ("x", "0", "-1", str(2**63), "9" * 5000, "shot.png"):
            self.assertEqual(self.error(self.path(bad)), (400, "bad_request"), bad[:20])

    def test_no_other_route_carries_the_picture_and_the_export_not_even_its_caption(self) -> None:
        self.show("Private caption", png(77))
        needle = base64.b64encode(png(77)).decode("ascii")[40:80]
        # `hermes swarm-board show --json` prints the first of these answers.
        for path in ("", "/decisions", "/messages", "/raw", "/work"):
            self.assertNotIn(needle, json.dumps(self.get_ok(f"/swarms/{self.sid}{path}")), path)
        for path in (f"/swarms/{self.sid}/raw", "/activity", "/swarms", "/health"):
            self.assertNotIn("Private caption", json.dumps(self.get_ok(path)), path)

    def test_the_route_only_reads(self) -> None:
        seq = self.show("Try")
        with closing(sqlite3.connect(self.db_path)) as conn:
            before = list(conn.iterdump())
        for method in ("POST", "PUT", "PATCH", "DELETE"):
            self.assertEqual(dispatch(self.ctx(), method, self.path(seq), {}, b"{}").status, 405, method)
        self.get_ok(self.path(seq))
        with closing(sqlite3.connect(self.db_path)) as conn:
            self.assertEqual(list(conn.iterdump()), before)


class TestTheSwitchInTheApi(_PictureCase):
    def test_off_names_and_serves_nothing_and_on_again_brings_it_back(self) -> None:
        bare = self.detail()
        seq = self.show("Try", png(1))
        client = PartsClient(self.ctx(), self.sid)
        client.ask()
        for value in (False, "off", "no", 0):
            with self.subTest(value):
                self.turn(value)
                detail = self.detail()
                self.assertEqual(set(detail), set(bare))
                self.assertEqual([p for p in detail["messages"] if "picture" in p], [])
                self.assertEqual(self.error(self.path(seq)), (404, "not_found"))
        client.ctx = self.ctx()
        self.assertEqual((client.poll()["unchanged"], client.came()), (False, []))
        self.assertNotIn("pictures", [part["key"] for part in client.held], "the next poll drops the list")
        on_again: tuple[Any, ...] = (True, None, "on")
        for value in on_again:
            with self.subTest(value):
                self.turn(value)
                self.assertEqual([p["seq"] for p in self.detail()["pictures"]], [seq])
                self.assertEqual(base64.b64decode(self.get_ok(self.path(seq))["data"]), png(1))

    def test_the_token_of_the_swarm_list_has_the_setting_so_that_a_pane_reads_the_posts_again(self) -> None:
        for state in ("", "active"):
            query = {"state": state} if state else {}
            with self.subTest(state=state):
                self.turn(None)
                on = self.get_ok("/swarms", **query)
                self.assertNotIn("work_pictures", on, "the answer of before")
                self.turn("off")
                off = self.get_ok("/swarms", rev=on["rev"], **query)
                self.assertEqual({**off, "rev": on["rev"]}, {**on, "work_pictures": False})
                self.assertEqual(
                    self.get_ok("/swarms", rev=off["rev"], **query), {"rev": off["rev"], "unchanged": True}
                )
                self.turn(True)
                self.assertEqual(self.get_ok("/swarms", rev=off["rev"], **query), on)


class TestPictureRouteWithoutAStore(_ApiCase):
    def test_a_missing_store_stays_missing(self) -> None:
        self.assertEqual(self.get("/swarms/sw_1/pictures/1").status, 404)
        self.assertFalse(self.db_path.parent.exists())


class TestPictureRouteThroughTheRealRouter(_RouterCase):
    def test_a_full_size_picture_arrives_whole(self) -> None:
        data = png(5, size=MIB)
        draft = MessageDraft(author="impl-1", text="Look")
        picture = validate_image(image(data, "Full"), "picture")
        self.board().post_once(self.sid, draft, None, lambda *_: {}, picture=picture)
        head = self.board().get_swarm(self.sid)
        assert head is not None
        root = f"swarms/{self.sid}/pictures"
        served, absent = self.with_client(
            lambda client: [client.get(f"{root}/{head.head_seq}"), client.get(f"{root}/{head.head_seq + 1}")]
        )
        self.assertEqual((served.status_code, served.json()["mime"]), (200, "image/png"))
        self.assertEqual(base64.b64decode(served.json()["data"]), data)
        self.assertEqual(absent.status_code, 404)


if __name__ == "__main__":
    unittest.main()
