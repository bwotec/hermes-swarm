"""A read says what is left and the exact next call."""

from __future__ import annotations

import itertools
import json
import random
import re
import sqlite3
import string
import unittest
from collections.abc import Iterator, Sequence
from contextlib import closing
from typing import Any
from unittest import mock

from swarm_board.core.board import SwarmBoard
from swarm_board.core.db import SwarmDB
from swarm_board.core.models import BusyTimeoutError, MessageDraft
from swarm_board.hermes import tools
from swarm_board.hermes.status import status_page
from tests.hermes.test_hooks import LEAD_CONV
from tests.hermes.test_read_receipts_636 import LONG, ReceiptCase

BUDGET, MAX_POST_BYTES, MAX_CALLS = 8_000, 4_096, 400
PLAIN_LONG = LONG.replace("@impl-1", "nobody")
MISSING = [2**63 - 1 - n for n in range(99)]  # numbers in range that no post has


class ReadCase(ReceiptCase):
    def read(self, **args: Any) -> dict[str, Any]:
        got = super().read(**args)
        self.assertLessEqual(len(self.ctx.last_raw), BUDGET, args)
        self.assertEqual("next" in got, got["has_more"], "a page that leaves something out has a next call")
        self.assertEqual("next" in got, "cut_by" in got)
        if got.get("partial", {}).get("next_offset"):
            self.assertGreaterEqual(len(got["messages"][0]["text"]), 256, "a part brings the reader forward")
        return got

    def refuse(self, **args: Any) -> str:
        got = self.ctx.call_as_child(
            "swarm_read", args, session_id="child-1", conversation_id=LEAD_CONV, task_id="sa-impl-1"
        )
        self.assertEqual((got["ok"], got["error"]), (False, "validation_error"), got)
        return str(got["message"])

    def enlist(self, names: list[str]) -> None:
        self.ctx.set_setting("max_live_members", 2_000)
        self.lead("swarm_admin", action="enlist", members=[{"name": name} for name in names])

    def stored_post(self, text: str, refs: Sequence[int]) -> int:
        """A post with refs that an older version stored: a new one cannot cite a later number."""
        seq = self.say(text)
        with closing(sqlite3.connect(self.db_path)) as conn, conn:
            conn.execute("UPDATE messages SET refs_json = ? WHERE seq = ?", (json.dumps(refs), seq))
        return seq

    def follow(self, got: dict[str, Any], before: str = "") -> list[tuple[int, str]]:
        """Every post of `got` and of the calls after it, in the order of arrival, parts joined.

        `before` is the text of the first post that an earlier read returned.
        """
        posts = [(got["messages"][0]["seq"], before)] if before else []
        for _ in range(MAX_CALLS):
            for message in got["messages"]:
                seq, text = message["seq"], message["text"]
                if got.get("partial", {}).get("offset"):
                    self.assertEqual((posts[-1][0], len(posts[-1][1])), (seq, got["partial"]["offset"]))
                    text = posts.pop()[1] + text
                posts.append((seq, text))
            if "next" not in got:
                return posts
            got = self.read(**got["next"])
        raise AssertionError("following next did not end")


class TestNextCall(ReadCase):
    def test_a_page_with_everything_has_no_next_call(self) -> None:
        for text in ("one", "two", "three"):
            self.say(text)
        got = self.read()
        self.assertEqual([m["seq"] for m in got["messages"]], [1, 2, 3])
        self.assertEqual(set(got) & {"next", "cut_by", "calls_you", "missing_seqs", "partial"}, set())

    def test_a_feed_goes_on_after_the_last_returned_number(self) -> None:
        for _ in range(5):
            self.say("x" * 2_500)
        by_size = self.read()
        self.assertEqual([m["seq"] for m in by_size["messages"]], [1, 2])
        self.assertEqual((by_size["next"], by_size["cut_by"]), ({"since": 2}, "size"))
        by_limit = self.read(since=1, limit=1)
        self.assertEqual((by_limit["next"], by_limit["cut_by"]), ({"since": 2}, "limit"))
        self.assertEqual([seq for seq, _ in self.follow(by_size)], [1, 2, 3, 4, 5])

    def test_a_list_goes_on_with_the_numbers_that_are_left(self) -> None:
        for _ in range(6):
            self.say("x" * 2_500)
        got = self.read(seqs=[6, 5, 3, 2, 2])
        self.assertEqual([m["seq"] for m in got["messages"]], [2, 3])
        self.assertEqual((got["next"], got["cut_by"]), ({"seqs": [5, 6]}, "size"))
        self.assertEqual([seq for seq, _ in self.follow(got)], [2, 3, 5, 6])

    def test_a_list_longer_than_the_page_goes_on_too(self) -> None:
        for n in range(1, 61):
            self.say(f"post {n}")
            self.ctx.clock.advance(2)
        got = self.read(seqs=list(range(1, 61)))
        self.assertEqual((got["next"], got["cut_by"]), ({"seqs": list(range(51, 61))}, "limit"))
        self.assertEqual([seq for seq, _ in self.follow(got)], list(range(1, 61)))

    def test_a_long_post_keeps_what_comes_after_it(self) -> None:
        for text in ("one", PLAIN_LONG, "three", "four"):
            self.say(text)
        at = self.read(seqs=[2])["partial"]["next_offset"]
        for args, further in (
            ({"since": 1}, {"since": 1, "offset": at}),
            ({"seqs": [2]}, {"seqs": [2], "offset": at}),
            ({"seqs": [4, 2]}, {"seqs": [2, 4], "offset": at}),
        ):
            with self.subTest(args=args):
                got = self.read(**args)
                self.assertEqual((got["next"], got["cut_by"]), (further, "part"))
                expected = {1: [2, 3, 4], 2: [2] if args == {"seqs": [2]} else [2, 4]}
                posts = self.follow(got)
                self.assertEqual([seq for seq, _ in posts], expected[1 if "since" in args else 2])
                self.assertEqual(posts[0][1], PLAIN_LONG)

    def test_a_part_that_ends_the_feed_has_a_next_call_until_the_last(self) -> None:
        self.say("one")
        self.say(PLAIN_LONG)
        self.read(limit=1)
        got = self.read()
        self.assertEqual(got["next"], {"since": 1, "offset": got["partial"]["next_offset"]})
        self.assertEqual(self.follow(got), [(2, PLAIN_LONG)])
        self.assertEqual((self.read()["messages"], self.read()["cursor_after"]), ([], 2))


class TestCallsYou(ReadCase):
    def test_it_names_the_first_unread_post_that_calls_the_reader(self) -> None:
        self.say("one")
        named, everyone = self.say("@impl-1 fix the parser"), self.say("@all report back")
        self.say("@rev-1 look")
        got = self.read(seqs=[4])
        self.assertFalse(got["has_more"])
        self.assertEqual(got["calls_you"], {"seq": named, "read": {"seqs": [named]}})
        got = self.read(**got["calls_you"]["read"])
        self.assertEqual(([m["seq"] for m in got["messages"]], got["cursor_after"]), ([named], 0))
        self.assertEqual(got["calls_you"], {"seq": everyone, "read": {"seqs": [everyone]}})
        self.assertNotIn("calls_you", self.read(**got["calls_you"]["read"]))
        self.assertNotIn("calls_you", self.read(limit=1), "a post returned in full does not come back")

    def test_own_posts_and_the_own_brief_do_not_count(self) -> None:
        self.say("one")
        self.lead("swarm_admin", action="enlist", members=[{"name": "impl-7", "brief": "Build @impl-7"}])
        self.post("@all from impl-1 to @impl-1", "sa-impl-1", "child-1")
        self.spawn("sa-7", "child-7", goal=f"[swarm:{self.sid} member:impl-7] Work.")
        who = {"session_id": "child-7", "conversation_id": LEAD_CONV, "task_id": "sa-7"}
        self.assertNotIn("calls_you", self.read(limit=1))
        late = self.ctx.call_as_child("swarm_read", {"seqs": [1]}, **who)
        self.assertEqual(late["calls_you"], {"seq": 3, "read": {"seqs": [3]}})
        late = self.ctx.call_as_child("swarm_read", {"seqs": [3]}, **who)
        self.assertEqual((late["head_seq"], "calls_you" in late), (3, False), "post 2 is its own brief")

    def test_a_long_post_is_named_unless_the_next_call_goes_on_with_it(self) -> None:
        self.say("one")
        seq, later = self.say(LONG), self.say("@impl-1 later")
        first = self.read(seqs=[seq])
        at = first["partial"]["next_offset"]
        self.assertEqual(first["calls_you"]["seq"], later, "next goes on with the long post")
        elsewhere = self.read(limit=1)
        self.assertEqual(elsewhere["calls_you"], {"seq": seq, "read": {"seqs": [seq], "offset": at}})
        middle = self.read(seqs=[seq], offset=at + 100)
        self.assertGreater(middle["next"]["offset"], at + 100)
        self.assertEqual(middle["calls_you"], elsewhere["calls_you"], "100 characters were left out")
        jump = self.read(seqs=[seq], offset=len(LONG) - 1)
        self.assertEqual((jump["has_more"], jump["calls_you"]["seq"]), (False, seq), "its middle is unread")
        rest = self.follow(self.read(**jump["calls_you"]["read"]), before=LONG[:at])
        self.assertEqual(rest, [(seq, LONG)])
        self.assertEqual(self.read(seqs=[1])["calls_you"]["seq"], later)


class TestNumbers(ReadCase):
    def test_numbers_that_do_not_exist_are_apart_from_those_that_did_not_fit(self) -> None:
        for _ in range(4):
            self.say("x" * 2_500)
        got = self.read(seqs=[70, 4, 1, 3, 71])
        self.assertEqual([m["seq"] for m in got["messages"]], [1, 3])
        self.assertEqual((got["next"], got["missing_seqs"]), ({"seqs": [4]}, [70, 71]))
        self.assertNotIn("missing_seqs", self.read(**got["next"]))
        none = self.read(seqs=[70])
        self.assertEqual((none["messages"], none["missing_seqs"]), ([], [70]))

    def test_numbers_and_offsets_that_cannot_work_are_refused_with_the_form_to_use(self) -> None:
        self.say("hello world")
        huge = 2**63
        for args, form in (
            ({"seqs": [0]}, '{"seqs": [12, 15]}'),
            ({"seqs": [huge]}, '{"seqs": [12, 15]}'),
            ({"seqs": ["1"]}, '{"seqs": [12, 15]}'),
            ({"seqs": list(range(1, 102))}, '{"seqs": [12, 15]}'),
            ({"since": -1}, '{"since": 12}'),
            ({"since": huge}, '{"since": 12}'),
            ({"seqs": [1], "offset": 11}, '{"seqs": [1]}'),
            ({"since": 0, "offset": 400}, '{"seqs": [1]}'),
            ({"seqs": [1], "offset": -1}, "next"),
            ({"offset": 3}, "next"),
            ({"seqs": [9], "offset": 3}, "next"),
        ):
            with self.subTest(args=str(args)[:60]):
                self.assertIn(form, self.refuse(**args))
                self.assertLess(len(self.ctx.last_raw), 400)
        self.assertIn("100", self.refuse(seqs=list(range(1, 102))))
        self.assertEqual(self.read()["cursor_before"], 0, "a refused call records nothing")


class TestWidePosts(ReadCase):
    """The names and the refs of one post, with the numbers asked for, can pass the limit on their own."""

    def check_numbers_first(self, text: str, refs: list[int]) -> None:
        for status in (False, True):
            with self.subTest(status=status):
                seq = self.stored_post(text, refs)
                got = self.read(seqs=[seq, *MISSING], status=status)
                self.assertEqual((got["messages"], got["missing_seqs"]), ([], sorted(MISSING)))
                self.assertEqual((got["next"], got["cut_by"]), ({"seqs": [seq]}, "size"))
                self.assertEqual((got["cursor_before"], got["cursor_after"]), (seq - 1, seq - 1))
                self.assertEqual((self.receipts(), got["calls_you"]["seq"]), ([], seq), "nothing is recorded")
                self.assertEqual(self.follow(got), [(seq, text)])
                self.assertEqual(self.read(seqs=[seq, 1])["cursor_after"], seq)

    def test_long_names_and_refs_wait_for_the_missing_numbers(self) -> None:
        names = [f"worker{n:018}" for n in range(156)]
        self.enlist(names)
        self.check_numbers_first(" ".join(f"@{name}" for name in ("impl-1", *names)), MISSING[:64])

    def test_many_short_names_wait_for_the_missing_numbers(self) -> None:
        letters = itertools.product(string.ascii_lowercase, repeat=3)
        names = [name for name in map("".join, itertools.islice(letters, 817)) if name != "all"]
        self.enlist(names)
        self.check_numbers_first(" ".join(f"@{name}" for name in ("impl-1", *names)), [])

    def test_the_numbers_that_go_first_keep_the_offset_and_the_other_posts(self) -> None:
        names = [f"worker{n:018}" for n in range(156)]
        self.enlist(names)
        self.say("one")
        text = " ".join(f"@{name}" for name in names)
        wide, last = self.stored_post(text, MISSING[:64]), self.say("three")
        got = self.read(seqs=[last, wide, *MISSING[:98]], offset=30)
        self.assertEqual((got["messages"], got["next"]), ([], {"seqs": [wide, last], "offset": 30}))
        self.assertEqual(
            self.follow(self.read(**got["next"]), before=text[:30]), [(wide, text), (last, "three")]
        )

    def test_names_that_do_not_fit_are_left_out_and_the_answer_says_so(self) -> None:
        names = [f"team-{n:019}" for n in range(300)]
        self.enlist(names)
        text = "@team @impl-1 " + "\u0001" * 3_000
        seq = self.stored_post(text, [7, 8])
        got = self.read()
        message = got["messages"][0]
        self.assertEqual((message["omitted"], "mentions" in message), (["mentions"], False))
        self.assertEqual((message["refs"], message["mention_all"]), ([7, 8], False))
        self.assertEqual(self.follow(got), [(seq, text)])
        self.say("@impl-1 short")
        self.assertNotIn("omitted", self.read()["messages"][0])

    def test_refs_are_left_out_only_when_the_names_were_not_enough(self) -> None:
        text = "@rev-1 " + "\u0001" * 300 + " ".join(f"#{n}" for n in range(1_000, 1_600))
        seq = self.stored_post(text, [*range(1_000, 1_600), *MISSING[:64]])
        self.assertNotIn("omitted", self.read(seqs=[seq])["messages"][0])
        # Of a failed status only the name of the error is in the answer: a long one takes the room.
        failure = type("\u0001" * 270, (RuntimeError,), {})
        with mock.patch.object(tools, "status_page", side_effect=failure()):
            got = self.read(seqs=[seq], status=True)
        self.assertIn("status_error", got)
        self.assertEqual(got["messages"][0]["omitted"], ["mentions", "refs"])
        self.assertEqual(self.follow(got), [(seq, text)])


class TestOneState(ReadCase):
    def test_the_status_is_from_after_the_read(self) -> None:
        self.say("@impl-1 fix the parser")
        for args in ({"seqs": [1]}, {}):
            with self.subTest(args=args):
                got = self.read(status=True, **args)
                swarm, roster = got["status"]["swarm"], got["status"]["roster"]
                self.assertEqual((swarm["rev"], swarm["head_seq"]), (got["rev"], got["head_seq"]))
                self.assertEqual(next(m for m in roster if m["name"] == "impl-1")["unread_mentions"], 0)
        self.assertEqual(self.lead("swarm_admin", action="status")["swarm"]["rev"], got["rev"])

    def test_a_post_during_the_read_is_in_all_of_the_answer_or_in_none(self) -> None:
        self.say("one")
        written: list[bool] = []

        def post_now() -> None:
            other = SwarmBoard(SwarmDB(self.db_path, busy_timeout_ms=1, max_retries=0), clock=self.ctx.clock)
            try:
                other.post_message(self.sid, MessageDraft(author="coordinator", text="@impl-1 now"))
                written.append(True)
            except BusyTimeoutError:
                written.append(False)

        def interleaved(*args: Any, **kwargs: Any) -> dict[str, Any]:
            post_now()
            view = status_page(*args, **kwargs)
            post_now()
            return view

        with mock.patch.object(tools, "status_page", interleaved):
            got = self.read(status=True)
        self.assertGreaterEqual(len(written), 2)
        swarm = got["status"]["swarm"]
        self.assertEqual((swarm["rev"], swarm["head_seq"]), (got["rev"], got["head_seq"]))
        unread = next(m for m in got["status"]["roster"] if m["name"] == "impl-1")["unread_mentions"]
        self.assertEqual(unread, int("calls_you" in got))
        self.assertEqual(got["has_more"], got["cursor_after"] < got["head_seq"])

    def test_a_status_that_grows_with_the_read_gives_way(self) -> None:
        self.say("@impl-1 " + "x" * 3_000)
        views: Iterator[dict[str, Any]] = iter(({"roster": []}, {"roster": ["x" * 5_000]}))
        with mock.patch.object(tools, "status_page", lambda *a, **k: next(views)):
            got = self.read(status=True)
        self.assertEqual((len(got["messages"]), got["cursor_after"]), (1, 1))
        self.assertEqual(("status" in got, "status_error" in got), (False, True))


class TestWholeBoard(ReadCase):
    """Random Boards, followed to the end."""

    FILLERS = ("x", "\u0001", '"', "\\", "\n", "é", "\U0001f600", "\u0001x")

    def setUp(self) -> None:
        super().setUp()
        self.stored: list[tuple[int, str]] = []
        self.returned: dict[int, int] = {}  # how much of each post came without a hole

    def read(self, **args: Any) -> dict[str, Any]:
        got = super().read(**args)
        part = got.get("partial", {"offset": 0, "next_offset": None})
        for message in got["messages"]:
            if part["offset"] <= self.returned.get(message["seq"], 0):
                end = part["offset"] + len(message["text"])
                self.returned[message["seq"]] = max(end, self.returned.get(message["seq"], 0))
        going_on = got["partial"]["seq"] if part["next_offset"] else None
        unread = [
            seq
            for seq, text in self.stored
            if text.startswith(("@impl-1 ", "@all "))
            and got["cursor_after"] < seq != going_on
            and self.returned.get(seq, 0) < len(text)
        ]
        self.assertEqual(got.get("calls_you", {}).get("seq"), min(unread, default=None))
        return got

    def random_text(self, rng: random.Random) -> str:
        head = rng.choice(("", "", "@impl-1 ", "@all ", "@rev-1 "))
        filler = rng.choice(self.FILLERS)
        most = (MAX_POST_BYTES - len(head.encode()) - 1) // len(filler.encode())
        return head + "." + filler * rng.choice((0, 9, 300, most // 2, most - 1, most, rng.randint(0, most)))

    def test_following_next_returns_every_post_once(self) -> None:
        for seed in range(8):
            rng = random.Random(seed)
            for _ in range(rng.randint(1, 7)):
                text = self.random_text(rng)
                refs = list(range(1, 65)) if rng.random() < 0.2 else []
                self.stored.append((self.stored_post(text, refs), text))
            head = self.stored[-1][0]
            wanted = rng.sample(range(1, head + 9), k=rng.randint(1, min(head, 8)))
            since = rng.randint(max(0, head - 8), head)
            for args in ({"seqs": wanted}, {"since": since}, {}):
                extra: dict[str, Any] = {}
                if rng.random() < 0.5:
                    extra["limit"] = rng.randint(1, 4)
                if rng.random() < 0.5:
                    extra["status"] = True
                start = self.cursor() if not args else since
                expected = [
                    post for post in self.stored if (post[0] in wanted if "seqs" in args else post[0] > start)
                ]
                with self.subTest(seed=seed, args=args, extra=extra):
                    self.assertEqual(self.follow(self.read(**args, **extra)), expected)
            self.assertEqual((self.cursor(), self.read()["messages"], self.unread()), (head, [], 0))

    def test_wide_posts_come_once_and_complete_whatever_is_asked(self) -> None:
        pairs = ["".join(pair) for pair in itertools.product(string.ascii_lowercase, repeat=2)]
        groups = (pairs, [f"team-{n:019}" for n in range(300)], [f"worker{n:018}" for n in range(160)])
        self.enlist([name for group in groups for name in group])
        forms: set[str] = set()
        for seed in range(12):
            rng = random.Random(seed)
            for _ in range(rng.randint(1, 3)):
                text = self.wide_text(rng, [*groups, ["team"]])
                refs = rng.sample(MISSING, k=rng.choice((0, 20, 64)))
                self.stored.append((self.stored_post(text, refs), text))
            head = self.stored[-1][0]
            wanted = rng.sample(range(1, head + 1), k=rng.randint(1, min(head, 4)))
            missing = sorted(rng.sample(MISSING, k=rng.choice((1, 50, 100 - len(wanted)))))
            for args in ({"seqs": wanted + missing}, {"since": max(0, head - 2)}, {}):
                start = self.cursor() if not args else head - 2
                expected = [
                    post for post in self.stored if (post[0] in wanted if "seqs" in args else post[0] > start)
                ]
                status = rng.random() < 0.5
                with self.subTest(seed=seed, args=str(args)[:60], status=status):
                    got = self.read(**args, status=status)
                    self.assertEqual(got.get("missing_seqs", []), missing if "seqs" in args else [])
                    self.assertEqual(self.follow(got), expected)
                    if got["messages"]:
                        forms.add("names left out" if "omitted" in got["messages"][0] else "all fields")
                    else:
                        forms.add("numbers alone")
        self.assertEqual(
            forms, {"numbers alone", "names left out", "all fields"}, "the sweep reaches every form"
        )

    def wide_text(self, rng: random.Random, groups: list[list[str]]) -> str:
        """A post that calls a whole group, one prefix, or as many of them as fit, and more text."""
        names = rng.choice(groups)
        text = rng.choice(("", "@impl-1 ", "@all "))
        text += " ".join(f"@{name}" for name in rng.sample(names, k=len(names)))
        whole = text
        text = text[: rng.choice((MAX_POST_BYTES, rng.randint(1, MAX_POST_BYTES)))]
        if text != whole:
            text = re.sub(r"@(?=[\w-]*\Z)", "x", text)  # a name cut in two calls nobody
        return (
            text
            + rng.choice(("", " " + rng.choice(self.FILLERS[:5]) * MAX_POST_BYTES))[
                : MAX_POST_BYTES - len(text)
            ]
        )

    def cursor(self) -> int:
        record = self.core().get_cursor(self.sid, "impl-1")
        assert record is not None
        return record.last_read_seq


if __name__ == "__main__":
    unittest.main()
