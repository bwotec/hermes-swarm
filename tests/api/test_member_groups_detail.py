"""The Groups in the answer for one Swarm: each Member once, and no word of them while each has one Member."""

from __future__ import annotations

import sqlite3
from typing import Any

from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core.projection import read_snapshot
from tests.api.poll_story import PartsClient
from tests.hermes.test_refusals import RefusalCase

FRESH = {"session_id": "fresh-lead", "conversation_id": "fresh-conv"}
TASKS = [{"title": "The parser", "owner": "coder-1"}, {"title": "coder-2", "owner": "coder-2"}]
PLAN = {"threads": [{"title": "Build", "tasks": TASKS}]}


def worker(name: str, brief: str = "Build it.") -> dict[str, Any]:
    return {"name": name, "role": "worker", "brief": brief}


def checker(name: str, brief: str) -> dict[str, Any]:
    return {"name": name, "role": "verifier", "brief": brief}


class TestGroupsInTheDetail(RefusalCase):
    def begin(self, *members: dict[str, Any], lead: dict[str, str] = FRESH, **extra: Any) -> None:
        args = {"action": "start", "title": "Fresh", "members": list(members), **extra}
        started = self.lead("swarm_admin", args, **lead)
        self.assertTrue(started["ok"], started)
        self.swarm = started["swarm_id"]
        self.api = ApiContext(db_path=self.ctx.db_path, clock=self.ctx.clock)

    def enlist(self, *members: dict[str, Any]) -> None:
        added = self.lead("swarm_admin", {"action": "enlist", "members": list(members)}, **FRESH)
        self.assertTrue(added["ok"], added)

    def detail(self) -> dict[str, Any]:
        answer = dispatch(self.api, "GET", f"/swarms/{self.swarm}", {})
        self.assertEqual(answer.status, 200)
        return answer.body

    def test_each_member_of_a_group_is_there_once_with_the_title_of_the_work(self) -> None:
        self.begin(worker("coder-1"), worker("coder-2"), checker("rev-1", "Check everything."), plan=PLAN)
        self.assertNotIn("member_groups", self.detail())
        self.enlist(checker("rev-2", "Check @coder-1."), checker("rev-3", "Check @coder-1 and @coder-2."))
        self.assertEqual(
            self.detail()["member_groups"],
            [
                {"title": "The parser", "members": ["coder-1", "rev-2"]},
                {"title": None, "members": ["coder-2"]},
            ],
        )

    def test_a_group_of_a_call_is_found_as_the_tools_write_it(self) -> None:
        for language in ("en", "pt-BR"):
            with self.subTest(language):
                settings = {"settings": {"language": language}}
                self.ctx.config = {"plugins": {"entries": {"swarm-board": settings}}}
                slices = [{"slice": name, "owned_paths": [name]} for name in ("docs", "tests")]
                self.begin(
                    {"name": "mover", "role": "worker", "brief": "Move it.", "tasks": slices},
                    {"name": "eye", "role": "scout", "brief": "Read the open issues.", "n": 2},
                    lead={"session_id": f"lead-{language}", "conversation_id": f"conv-{language}"},
                )
                self.assertEqual(
                    self.detail()["member_groups"],
                    [
                        {"title": "mover", "members": ["mover-1", "mover-2"]},
                        {"title": "eye", "members": ["eye-1", "eye-2"]},
                    ],
                )

    def test_a_poll_with_parts_brings_the_groups_only_when_they_changed(self) -> None:
        self.begin(worker("coder-1"), checker("rev-1", "Check @coder-1."))
        client = PartsClient(self.api, self.swarm)
        client.ask()
        self.enlist(checker("scout-9", "Look around."))
        self.assertEqual(client.poll()["member_groups"], [{"title": None, "members": ["coder-1", "rev-1"]}])
        self.assertNotIn("member_groups", client.came())
        self.enlist(checker("rev-2", "Check @coder-1."))
        client.poll()
        self.assertIn("member_groups", client.came())

    def test_the_briefs_are_read_only_when_asked(self) -> None:
        self.begin(worker("coder-1"), checker("rev-1", "Check @coder-1."))
        db = self.core().db
        plain, full = read_snapshot(db, self.swarm), read_snapshot(db, self.swarm, include_briefs=True)
        assert plain is not None and full is not None
        self.assertEqual(plain.groups, ())
        self.assertEqual([group.members for group in full.groups], [("coder-1", "rev-1")])


class TestNoWrite(RefusalCase):
    def test_the_store_has_no_new_column_or_table(self) -> None:
        with sqlite3.connect(self.ctx.db_path) as conn:
            names = {row[0] for row in conn.execute("SELECT name FROM sqlite_master")}
        self.assertFalse([name for name in names if "group" in name])
