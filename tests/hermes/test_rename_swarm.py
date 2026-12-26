"""The Lead renames an active Swarm, and the pane and the list read the new title at the next poll."""

from __future__ import annotations

import json
from typing import Any

from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core import ConflictError, SwarmBoard
from tests.hermes.test_tools import AdminTestCase, SwarmTestCase

PLAN = {
    "goal": {"title": "Make checkout reliable", "summary": "Fewer failed payments"},
    "threads": [{"title": "Form", "tasks": [{"title": "Rewrite the form", "owner": "impl-1"}]}],
}


class RenameCase(SwarmTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.assertTrue(self.admin({"action": "plan", "plan": PLAN})["ok"])
        self.api = ApiContext(db_path=self.ctx.db_path, config_reader=lambda: None, clock=self.ctx.clock)

    def rename(self, title: Any, **kw: Any) -> dict[str, Any]:
        return self.admin({"action": "title", "title": title}, **kw)

    def get(self, path: str, **query: str) -> dict[str, Any]:
        answer = dispatch(self.api, "GET", path, query)
        self.assertEqual(answer.status, 200, answer.body)
        return answer.body

    def detail(self, **query: str) -> dict[str, Any]:
        return self.get(f"/swarms/{self.sid}", **query)

    def stored(self) -> dict[str, Any]:
        body = self.detail()
        return {"rev": body["rev"], "title": body["swarm"]["title"], "plan": body["plan"]}


class TestRename(RenameCase):
    def test_it_is_one_new_revision_and_leaves_the_plan_the_goal_and_the_posts(self) -> None:
        before = self.detail()
        answer = self.rename("  Checkout and refunds ")
        self.assertEqual(
            answer,
            {"ok": True, "swarm_id": self.sid, "title": "Checkout and refunds", "rev": before["rev"] + 1},
        )
        after = self.detail()
        self.assertEqual((after["rev"], after["swarm"]["title"]), (before["rev"] + 1, "Checkout and refunds"))
        self.assertEqual(after["swarm"]["goal"], before["swarm"]["goal"])
        for field in ("plan", "head_seq", "messages", "members", "runs", "thread_times"):
            self.assertEqual(after[field], before[field], field)

    def test_the_same_title_again_is_no_new_revision(self) -> None:
        first = self.rename("Checkout and refunds")
        self.assertEqual(self.rename("Checkout and refunds"), first)
        self.assertEqual(self.stored()["rev"], first["rev"])

    def test_an_empty_or_a_longer_than_one_line_title_is_refused_and_changes_nothing(self) -> None:
        before = self.stored()
        for title in (None, "", "   ", 7, "Two\nlines", "Two\u2028lines"):
            with self.subTest(title=title):
                self.assertEqual(self.rename(title).get("error"), "validation_error")
        self.assertEqual(self.stored(), before)

    def test_it_takes_every_length_that_start_takes(self) -> None:
        title = "word " * 60 + "end"
        self.assertEqual(self.rename(title)["title"], title)
        self.assertTrue(self.admin({"action": "close"})["ok"])
        self.assertEqual(self.admin({"action": "start", "title": title, "members": []})["title"], title)

    def test_history_says_that_it_was_renamed_and_never_the_title(self) -> None:
        self.rename("Private words")
        event = self.get("/activity", swarm_id=self.sid)["events"][0]
        self.assertEqual(
            (event["action"], event["actor"], event["detail"]), ("rename", "coordinator", {"title_chars": 13})
        )
        self.assertNotIn("Private", json.dumps(event))


class TestWhoRenames(RenameCase):
    def test_a_member_and_another_session_are_refused(self) -> None:
        self.checkin("impl-1")
        before = self.stored()
        args = {"action": "title", "title": "Mine now"}
        self.assertEqual(self.child("swarm_admin", args)["error"], "forbidden")
        other = self.rename("Mine now", session_id="other-lead", conversation_id="other-conv")
        self.assertEqual(other["error"], "not_found")
        self.assertEqual(self.stored(), before)

    def test_a_closed_swarm_keeps_its_title(self) -> None:
        self.admin({"action": "close"})
        before = self.stored()
        self.assertEqual(self.rename("Too late")["error"], "not_found")
        # The write asks again: a close may come between the look and the write.
        with self.assertRaises(ConflictError):
            SwarmBoard(self.ctx.db_path, clock=self.ctx.clock).rename_swarm(self.sid, "Too late")
        self.assertEqual(self.stored(), before)


class TestTheNextPoll(RenameCase):
    def test_the_list_and_the_open_swarm_get_the_title_once_and_then_nothing_changed(self) -> None:
        listed, opened = self.get("/swarms"), self.detail()
        quiet = {"rev": str(opened["rev"]), "since": str(opened["head_seq"])}
        self.assertTrue(self.get("/swarms", rev=listed["rev"])["unchanged"])
        self.assertTrue(self.detail(**quiet)["unchanged"])

        self.rename("Checkout and refunds")

        listed = self.get("/swarms", rev=listed["rev"])
        self.assertFalse(listed["unchanged"])
        self.assertEqual([s["title"] for s in listed["swarms"]], ["Checkout and refunds"])
        opened = self.detail(**quiet)
        self.assertEqual(
            (opened["unchanged"], opened["mode"], opened["swarm"]["title"], opened["messages"]),
            (False, "delta", "Checkout and refunds", []),
        )

        self.assertTrue(self.get("/swarms", rev=listed["rev"])["unchanged"])
        quiet["rev"] = str(opened["rev"])
        self.assertTrue(self.detail(**quiet)["unchanged"])


class TestTheTitleInTheSchema(AdminTestCase):
    def test_the_parameter_names_both_actions(self) -> None:
        properties = self.ctx.tools["swarm_admin"].schema["parameters"]["properties"]
        self.assertIn("title", properties["action"]["enum"])
        text = "start/title: short Swarm title; title: one line"
        self.assertEqual(properties["title"]["description"], text)
        self.assertIn(
            " title: rename the active Swarm. ", self.ctx.tools["swarm_admin"].schema["description"]
        )
