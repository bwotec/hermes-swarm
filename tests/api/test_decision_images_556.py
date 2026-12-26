"""The image route of a Decision, and what the list says about its images."""

from __future__ import annotations

import base64
import json
import sqlite3
import unittest
from contextlib import closing
from typing import Any

from swarm_board.api.handlers import dispatch
from tests.core.test_decision_images_556 import JPEG, MIB, WEBP, image, png

from .test_decisions_553 import _DecisionCase, _RouterCase, ask_fields
from .test_http_api import _ApiCase


class TestDecisionImageRoute(_DecisionCase):
    def path(self, n: object, k: object, sid: str | None = None) -> str:
        return f"/swarms/{sid or self.sid}/decisions/{n}/images/{k}"

    def listed(self) -> list[dict[str, Any]]:
        decisions: list[dict[str, Any]] = self.get_ok(f"/swarms/{self.sid}/decisions")["decisions"]
        return decisions

    def test_the_list_names_the_images_and_only_when_there_are_some(self) -> None:
        self.ask(images=[image(png(1), "Before"), image(JPEG, "After")])
        self.ask()
        pictured, plain = self.listed()
        self.assertEqual(pictured["images"], [{"k": 1, "caption": "Before"}, {"k": 2, "caption": "After"}])
        self.assertNotIn("images", plain)
        self.assertEqual(set(pictured) - set(plain), {"images"})

    def test_the_route_returns_one_stored_image(self) -> None:
        self.ask(images=[image(png(1), "Before"), image(WEBP, "After")])
        for k, mime, data in ((1, "image/png", png(1)), (2, "image/webp", WEBP)):
            body = self.get_ok(self.path(1, k))
            self.assertEqual(
                body, {"n": 1, "rev": 1, "k": k, "mime": mime, "data": base64.b64encode(data).decode("ascii")}
            )

    def test_a_revision_shows_in_the_answer(self) -> None:
        self.ask(images=[image(png(1), "Before"), image(png(2), "After")])
        self.board().revise_decision(self.sid, 1, {"images": [image(png(3), "Now")]})
        body = self.get_ok(self.path(1, 1))
        self.assertEqual((body["rev"], base64.b64decode(body["data"])), (2, png(3)))
        self.assertEqual(self.error(self.path(1, 2)), (404, "not_found"))

    def test_only_images_of_that_decision_in_that_swarm_are_served(self) -> None:
        self.ask(images=[image()])
        self.ask()
        other = self.seed_swarm("lead-2")
        self.board().ask_decision(other, ask_fields())
        for path in (
            self.path(1, 2),
            self.path(1, 2**62),
            self.path(2, 1),
            self.path(3, 1),
            self.path(1, 1, other),
            self.path(1, 1, "sw_missing"),
        ):
            self.assertEqual(self.error(path), (404, "not_found"), path)
        for bad in ("x", "0", "-1", str(2**63), "9" * 5000, "shot.png"):
            self.assertEqual(self.error(self.path(1, bad)), (400, "bad_request"), bad[:20])
            self.assertEqual(self.error(self.path(bad, 1)), (400, "bad_request"), bad[:20])

    def test_a_closed_swarm_still_serves_its_images(self) -> None:
        self.ask(images=[image(png(1), "Before")])
        self.board().close_swarm(self.sid)
        self.assertEqual(self.listed()[0]["status"], "withdrawn")
        self.assertEqual(base64.b64decode(self.get_ok(self.path(1, 1))["data"]), png(1))

    def test_no_other_route_carries_the_bytes(self) -> None:
        self.ask(images=[image(png(77), "Before")])
        needle = base64.b64encode(png(77)).decode("ascii")[40:80]
        for path in ("", "/decisions", "/decisions/1/details", "/messages", "/raw"):
            self.assertNotIn(needle, json.dumps(self.get_ok(f"/swarms/{self.sid}{path}")), path)

    def test_the_route_only_reads(self) -> None:
        self.ask(images=[image()])
        with closing(sqlite3.connect(self.db_path)) as conn:
            before = list(conn.iterdump())
        for method in ("POST", "PUT", "PATCH", "DELETE"):
            self.assertEqual(dispatch(self.ctx(), method, self.path(1, 1), {}, b"{}").status, 405, method)
        self.get_ok(self.path(1, 1))
        with closing(sqlite3.connect(self.db_path)) as conn:
            self.assertEqual(list(conn.iterdump()), before)


class TestImageRouteWithoutAStore(_ApiCase):
    def test_a_missing_store_stays_missing(self) -> None:
        self.assertEqual(self.get("/swarms/sw_1/decisions/1/images/1").status, 404)
        self.assertFalse(self.db_path.parent.exists())


class TestImageRouteThroughTheRealRouter(_RouterCase):
    def test_a_full_size_image_arrives_whole(self) -> None:
        data = png(5, size=MIB)
        self.board().ask_decision(self.sid, ask_fields(images=[image(data, "Full")]))
        root = f"swarms/{self.sid}/decisions/1/images"
        served, absent = self.with_client(
            lambda client: [client.get(f"{root}/1", params={"profile": "work"}), client.get(f"{root}/2")]
        )
        self.assertEqual((served.status_code, served.json()["mime"]), (200, "image/png"))
        self.assertEqual(base64.b64decode(served.json()["data"]), data)
        self.assertEqual((absent.status_code, absent.json()["detail"]["code"]), (404, "not_found"))


if __name__ == "__main__":
    unittest.main()
