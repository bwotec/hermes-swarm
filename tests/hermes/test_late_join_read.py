"""What the first read of a late Member returns, and the reads from the end of the Board."""

from __future__ import annotations

import json
import random
import sqlite3
import unittest
from contextlib import closing
from typing import Any

from tests.hermes.test_hooks import LEAD_CONV
from tests.hermes.test_read_next_637 import BUDGET, PLAIN_LONG, ReadCase
from tests.hermes.test_read_receipts_636 import LONG


class LateCase(ReadCase):
    def join(self, name: str, *more: dict[str, Any], role: str = "worker") -> None:
        """Enlist `name` in a Wave with `more`, and dispatch it."""
        self.ctx.set_setting("max_live_members", 2_000)
        wave = [{"name": name, "role": role, "brief": f"Work of {name}."}, *more]
        self.lead("swarm_admin", action="enlist", members=wave)
        self.spawn(f"sa-{name}", f"child-{name}", goal=f"[swarm:{self.sid} member:{name}] Work.")

    def read_as(self, name: str, **args: Any) -> dict[str, Any]:
        got = self.ctx.call_as_child(
            "swarm_read", args, session_id=f"child-{name}", conversation_id=LEAD_CONV, task_id=f"sa-{name}"
        )
        self.assertTrue(got["ok"], got)
        self.assertLessEqual(len(self.ctx.last_raw), BUDGET)
        self.assertEqual("next" in got, got["has_more"])
        return got

    def row(self, name: str) -> dict[str, Any]:
        roster = self.lead("swarm_admin", action="status")["roster"]
        found: dict[str, Any] = next(m for m in roster if m["name"] == name)
        return found

    def seqs(self, got: dict[str, Any]) -> list[int]:
        return [m["seq"] for m in got["messages"]]


class TestFirstRead(LateCase):
    def test_it_returns_the_wave_and_says_how_to_read_the_older_posts(self) -> None:
        for n in range(1, 6):
            self.say(f"old {n}")
        self.join("late-1", {"name": "late-2", "brief": "Work of late-2."})
        got = self.read_as("late-1")
        self.assertEqual(self.seqs(got), [6, 7])
        self.assertEqual(got["older"], {"posts": 5, "read": {"before_seq": 6}})
        self.assertEqual(self.seqs(self.read_as("late-1", **got["older"]["read"])), [1, 2, 3, 4, 5])
        self.assertEqual(self.seqs(self.read_as("late-1", since=0)), [1, 2, 3, 4, 5, 6, 7])
        self.assertEqual(self.seqs(self.read_as("late-1", seqs=[2, 4])), [2, 4])
        self.say("later")
        after = self.read_as("late-1")
        self.assertEqual((self.seqs(after), "older" in after), ([8], False))

    def test_the_older_posts_are_named_until_the_first_read_brought_the_member_forward(self) -> None:
        self.say("old")
        self.join("late-1", {"name": "late-2", "brief": LONG})
        self.spawn("sa-late-2", "child-late-2", goal=f"[swarm:{self.sid} member:late-2] Work.")
        self.assertNotIn("older", self.read_as("late-2", seqs=[2]))
        first = self.read_as("late-1", limit=1)
        self.assertEqual((first["older"]["posts"], first["next"]), (1, {"since": 2}))
        self.assertNotIn("older", self.read_as("late-1", **first["next"]))

    def test_a_member_of_the_first_wave_has_no_older_posts(self) -> None:
        self.say("one")
        self.assertNotIn("older", self.read())
        self.assertNotIn("reads_from", self.row("impl-1"))

    def test_status_never_says_that_the_older_posts_were_read(self) -> None:
        self.say("old")
        self.join("late-1")
        for read_to in (1, 2):
            with self.subTest(read_to=read_to):
                row = self.row("late-1")
                self.assertEqual((row["read_to"], row["reads_from"]), (read_to, 2))
            self.read_as("late-1")

    def test_the_answer_fits_with_a_long_first_post(self) -> None:
        self.say("old")
        self.lead(
            "swarm_admin",
            action="enlist",
            members=[{"name": "late-1", "brief": "\x01" * 4_000}, {"name": "late-2"}],
        )
        self.spawn("sa-late-1", "child-late-1", goal=f"[swarm:{self.sid} member:late-1] Work.")
        got = self.read_as("late-1", status=True)
        self.assertEqual((got["older"]["posts"], got["partial"]["seq"]), (1, 2))


class TestFromTheEnd(LateCase):
    def test_tail_returns_the_newest_posts_and_next_goes_back(self) -> None:
        for n in range(1, 8):
            self.say(f"post {n}")
        got = self.read(tail=3)
        self.assertEqual(
            (self.seqs(got), got["next"], got["cut_by"]), ([5, 6, 7], {"before_seq": 5}, "limit")
        )
        self.assertEqual((got["cursor_before"], got["cursor_after"]), (0, 0))
        back = self.read(before_seq=5, limit=2)
        self.assertEqual((self.seqs(back), back["next"]), ([3, 4], {"before_seq": 3}))
        last = self.read(**back["next"])
        self.assertEqual((self.seqs(last), last["has_more"]), ([1, 2], False))
        self.assertEqual(self.seqs(self.read()), [1, 2, 3, 4, 5, 6, 7], "the Cursor did not move")

    def test_a_page_keeps_the_newest_posts_that_fit(self) -> None:
        for _ in range(7):
            self.say("x" * 2_500)
        got = self.read(tail=7)
        self.assertEqual((self.seqs(got), got["next"], got["cut_by"]), ([6, 7], {"before_seq": 6}, "size"))
        self.assertEqual(self.pages(got), [6, 7, 4, 5, 2, 3, 1])

    def pages(self, got: dict[str, Any]) -> list[int]:
        found = self.seqs(got)
        while "next" in got:
            got = self.read(**got["next"])
            found += self.seqs(got)
        return found

    def test_a_long_post_comes_in_parts_and_then_the_posts_before_it(self) -> None:
        self.say("one")
        self.say(PLAIN_LONG)
        self.say("three")
        got = self.read(tail=3)
        self.assertEqual((self.seqs(got), got["next"]), ([3], {"before_seq": 3}))
        part = self.read(**got["next"])
        at = part["partial"]["next_offset"]
        self.assertEqual((self.seqs(part), part["cut_by"]), ([2], "part"))
        self.assertEqual(part["next"], {"before_seq": 3, "offset": at})
        text, got = part["messages"][0]["text"], part
        while got["partial"]["next_offset"] is not None:
            got = self.read(**got["next"])
            text += got["messages"][0]["text"]
        self.assertEqual((text, got["next"]), (PLAIN_LONG, {"before_seq": 2}))
        self.assertEqual(self.seqs(self.read(**got["next"])), [1])
        self.assertEqual(self.read()["messages"][0]["seq"], 1)

    def test_a_post_that_calls_the_reader_is_read_and_the_cursor_stays(self) -> None:
        self.say("one")
        named = self.say("@impl-1 look")
        self.say("@impl-1 and here")
        self.assertEqual(self.unread(), 2)
        got = self.read(before_seq=3, limit=1)
        self.assertEqual((self.seqs(got), got["cursor_after"], got["calls_you"]["seq"]), ([named], 0, 3))
        self.assertEqual(self.unread(), 1)
        self.read(tail=1)
        self.assertEqual((self.unread(), self.receipts()), (0, [("impl-1", 2, None), ("impl-1", 3, None)]))

    def test_the_next_post_of_the_cursor_does_not_move_it(self) -> None:
        self.say("one")
        got = self.read(tail=5)
        self.assertEqual((self.seqs(got), got["cursor_after"], got["has_more"]), ([1], 0, False))
        self.assertEqual((self.seqs(self.read()), self.read()["messages"]), ([1], []))

    def test_following_next_returns_every_post_once_from_the_end(self) -> None:
        rng = random.Random(638)
        texts = ["short", "@impl-1 " + "\x01" * 3_000, "x" * 2_500, PLAIN_LONG, "\u20ac" * 1_300, "@all hi"]
        for _ in range(3):
            stored = {self.say(text): text for text in rng.choices(texts, k=12)}
            head, low = max(stored), min(stored)
            got = self.read(tail=rng.randint(1, 12), status=rng.random() < 0.5)
            found: list[tuple[int, str]] = []
            for _ in range(200):
                page = [(m["seq"], m["text"]) for m in got["messages"]]
                self.assertEqual(sorted(page), page)
                if got.get("partial", {}).get("offset"):
                    seq, before = found.pop(0)
                    page = [(seq, before + page[0][1])]
                found = page + found
                if "next" not in got or got["next"]["before_seq"] <= low:
                    break
                got = self.read(**got["next"])
            self.assertEqual([seq for seq, _ in found][-12:], list(range(low, head + 1)))
            self.assertEqual({seq: text for seq, text in found if seq >= low}, stored)
            self.assertEqual((got["cursor_after"], self.unread()), (0, 0))

    def test_an_empty_board_and_a_number_after_the_head(self) -> None:
        self.assertEqual(self.read(tail=5)["messages"], [])
        self.say("one")
        self.assertEqual(self.seqs(self.read(before_seq=900)), [1])
        self.assertEqual(self.read(before_seq=1)["messages"], [])

    def test_a_wrong_form_is_refused_with_the_right_one(self) -> None:
        self.say("one")
        for args, form in (
            ({"tail": 0}, '{"tail": 10}'),
            ({"tail": 101}, '{"tail": 10}'),
            ({"tail": 3, "limit": 3}, '{"tail": 10}'),
            ({"before_seq": 0}, '{"before_seq": 12}'),
            ({"before_seq": 2**63}, '{"before_seq": 12}'),
            ({"tail": 3, "since": 0}, "mutually exclusive"),
            ({"tail": 3, "before_seq": 2}, "mutually exclusive"),
            ({"before_seq": 2, "seqs": [1]}, "mutually exclusive"),
            ({"tail": 1, "offset": 1}, "offset needs"),
        ):
            with self.subTest(args=args):
                self.assertIn(form, self.refuse(**args))


class TestVerifierOnItsFirstPass(LateCase):
    def test_a_read_by_number_says_nothing_about_the_rest_of_the_board(self) -> None:
        contract = self.say("the contract")
        self.join("late-1", role="verifier")
        self.say("[done] the claims of the producer")
        got = self.read_as("late-1", seqs=[contract, 2])
        self.assertEqual(self.seqs(got), [contract, 2])
        self.assertEqual(
            set(got),
            {"ok", "swarm_id", "member", "messages", "head_seq", "rev", "cursor_before", "cursor_after"}
            | {"has_more"},
        )
        self.assertNotIn("claims", json.dumps(got))

    def test_the_reads_from_the_end_return_what_a_read_by_number_returns(self) -> None:
        for text in ("one", "@all two", "`@late-1` three", "four"):
            self.say(text)
        self.join("late-1", role="verifier")

        def fresh(**args: Any) -> dict[str, Any]:
            """The answer to a Member that has not read anything yet."""
            with closing(sqlite3.connect(self.db_path)) as conn, conn:
                conn.execute("DELETE FROM read_receipts")
                conn.execute("UPDATE cursors SET last_read_seq = 4 WHERE member = 'late-1'")
            got = self.read_as("late-1", **args)
            return {k: v for k, v in got.items() if k not in ("next", "cut_by", "has_more", "rev")}

        by_number = fresh(seqs=[3, 4])
        self.assertEqual(fresh(before_seq=5, limit=2), by_number)
        self.assertEqual(set(fresh(tail=2)), set(by_number))


if __name__ == "__main__":
    unittest.main()
