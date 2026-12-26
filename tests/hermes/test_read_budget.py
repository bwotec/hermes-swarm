"""Budget, partial-split, offset, status-yield, and cursor tests for ``swarm_read``."""

from __future__ import annotations

import json
import unittest
from collections.abc import Mapping
from typing import Any

from tests.hermes.test_tools import LEAD, LEAD_CONV, WAVE_MIXED, SwarmTestCase

READ_BUDGET, ENVELOPE_SLACK, MAX_POST_BYTES = 8_000, 256, 4_096
REFS_64 = list(range(1, 65))
WORST_FILLERS = (("quote", '"'), ("backslash", "\\"), ("ctrl01", "\u0001"), ("nl", "\n"))
_MIXED_BODIES = ("short update", "m" * 600, "a" * 3_480, "é" * 1_500, "\U0001f600" * 900, '"\\' * 900)


def _sized_post(head: str, filler: str) -> str:
    return head + filler * ((MAX_POST_BYTES - len(head.encode())) // len(filler.encode()))


class TestReadBudget(SwarmTestCase):
    """Every ``swarm_read`` result is <= 8,000 chars; oversized posts split with ``partial``."""

    def setUp(self) -> None:
        super().setUp()
        self._run, self._task_id, self._session_id = 0, "sa-0-impl", "child-impl-0"
        self.assertTrue(self.checkin("impl-1", task_id=self._task_id, session_id=self._session_id)["ok"])

    def _restart(self) -> None:
        self.assertTrue(self.admin({"action": "close"})["ok"])
        started = self.start(WAVE_MIXED)
        self.assertTrue(started["ok"], started)
        self.sid, self._run = str(started["swarm_id"]), self._run + 1
        self._task_id, self._session_id = f"sa-{self._run}-impl", f"child-impl-{self._run}"
        self.assertTrue(self.checkin("impl-1", task_id=self._task_id, session_id=self._session_id)["ok"])

    def _post(self, text: str, *, refs: list[int] | None = None) -> int:
        args: dict[str, Any] = {"text": text} if refs is None else {"text": text, "refs": refs}
        res = self.ctx.call_as_lead("swarm_post", args, session_id=LEAD, conversation_id=LEAD_CONV)
        self.assertTrue(res["ok"], res)
        self.ctx.clock.advance(2)
        return int(res["seq"])

    def _read_as(self, args: Mapping[str, Any], *, tid: str = "", sid: str = "") -> dict[str, Any]:
        res = self.child("swarm_read", args, task_id=tid or self._task_id, session_id=sid or self._session_id)
        self.assertTrue(res["ok"], res)
        self.assertLessEqual(len(self.ctx.last_raw), READ_BUDGET)
        self.assertNotIn("may_be_cut", res)
        return res

    def _check_page(self, res: dict[str, Any], seqs: list[int], before: int, after: int, more: bool) -> None:
        self.assertEqual([m["seq"] for m in res["messages"]], seqs)
        self.assertEqual((res["cursor_before"], res["cursor_after"], res["has_more"]), (before, after, more))
        self.assertNotIn("partial", res)

    def _enlist_scouts(self, name: str, count: int) -> None:
        self.ctx.set_setting("max_live_members", 200)
        wave = [{"name": f"{name}-{i}", "role": "scout"} for i in range(count)]
        self.assertTrue(self.admin({"action": "enlist", "members": wave})["ok"])

    def _status_payload_chars(self) -> int:
        return len(json.dumps(self._read_as({"action": "status"})["status"]))

    def _assert_partial(self, res: dict[str, Any], seq: int) -> dict[str, Any]:
        self.assertIn("partial", res)
        self.assertLess(self.ctx.last_raw.index('"partial":'), self.ctx.last_raw.index('"messages":'))
        self.assertEqual([m["seq"] for m in res["messages"]], [seq])
        meta: dict[str, Any] = res["partial"]
        self.assertEqual(meta["seq"], seq)
        return meta

    def _collect_parts(self, seq: int, text: str, first: dict[str, Any]) -> None:
        part, offset = first, 0
        pieces: list[str] = []
        for _ in range(32):
            meta = self._assert_partial(part, seq)
            self.assertEqual((meta["offset"], meta["total_chars"]), (offset, len(text)))
            chunk = part["messages"][0]["text"]
            self.assertTrue(isinstance(chunk, str) and bool(chunk))
            pieces.append(chunk)
            nxt = meta["next_offset"]
            if nxt is None:
                self.assertEqual(offset + len(chunk), len(text))
                break
            self.assertTrue(isinstance(nxt, int) and not isinstance(nxt, bool) and offset < nxt < len(text))
            self.assertEqual(nxt, offset + len(chunk))
            offset, part = nxt, self._read_as({"seqs": [seq], "offset": nxt})
        else:
            self.fail("partial read did not terminate with next_offset=None")
        self.assertGreaterEqual(len(pieces), 2)
        self.assertEqual("".join(pieces), text)

    def _last_part(self, args: Mapping[str, Any], part: dict[str, Any]) -> dict[str, Any]:
        """Repeat the same plain read until the post that `part` starts is complete."""
        reads = 0
        while part["partial"]["next_offset"] is not None:
            part, reads = self._read_as(args), reads + 1
            self.assertLess(reads, 8, "plain reads did not reach the last part")
        return part

    def _check_worst_fillers(self, args: Mapping[str, Any], *, status_err: bool) -> None:
        for label, filler in WORST_FILLERS:
            text = _sized_post(f"[{label}] ", filler)
            self.assertEqual(len(text.encode()), MAX_POST_BYTES)
            for trailing in (False, True):
                seq = self._post(text, refs=REFS_64)
                tail = self._post("short tail") if trailing else 0
                res = self._read_as(args)
                self._assert_partial(res, seq)
                self.assertEqual((res["cursor_after"], res["has_more"]), (seq - 1, True))
                if status_err:
                    self.assertEqual(("status" in res, "status_error" in res), (False, True))
                res = self._last_part(args, res)
                self.assertEqual((res["cursor_after"], res["has_more"]), (seq, trailing))
                if trailing:
                    self._check_page(self._read_as(args), [tail], seq, tail, False)

    def test_oversized_posts_never_exceed_budget(self) -> None:
        for _ in REFS_64:  # the posts that the long ones below cite
            self._post("ok")
        while self._read_as({})["has_more"]:
            pass
        with self.subTest(band="no_status"):
            self._check_worst_fillers({}, status_err=False)
        for name, scouts, in_pages in (("ss", 32, False), ("tt", 60, True)):
            with self.subTest(in_pages=in_pages):
                self._enlist_scouts(name, scouts)
                self.assertTrue(5_300 <= self._status_payload_chars() <= READ_BUDGET - 200)
                empty = self._read_as({"status": True})
                self.assertEqual(empty["messages"], [])
                self.assertEqual(("status" in empty, "status_error" in empty), (True, False))
                self.assertEqual("next" in empty["status"], in_pages)
                mid = self._post("x" * 3_000)
                yielded = self._read_as({"status": True})
                self.assertEqual(("status" in yielded, "status_error" in yielded), (False, True))
                self._check_page(yielded, [mid], mid - 1, mid, False)
                self._check_worst_fillers({"status": True}, status_err=True)

    def test_status_error_pushes_near_budget_post_into_partial(self) -> None:
        self._enlist_scouts("ss", 32)
        self.assertGreater(self._status_payload_chars(), READ_BUDGET - 7_950)
        probe = "[fit] " + "\u0001" * 1_250
        self._read_as({"seqs": [self._post(probe)]})
        pad = 7_990 - len(self.ctx.last_raw)
        text = probe + "x" * pad
        self.assertTrue(pad > 0 and len(text.encode()) <= MAX_POST_BYTES)
        seq = self._post(text)
        whole = self._read_as({"seqs": [seq]})
        self.assertGreaterEqual(len(self.ctx.last_raw), 7_950)
        self.assertEqual((whole["messages"][0]["text"], "partial" in whole), (text, False))
        split = self._read_as({"seqs": [seq], "status": True})
        self.assertEqual(("status" in split, "status_error" in split), (False, True))
        self._collect_parts(seq, text, split)

    def test_partial_reassembly_loses_nothing(self) -> None:
        for label, filler in (*WORST_FILLERS, ("mixed_unicode", "\u0001" * 4 + "\U0001f600e\u0301")):
            with self.subTest(filler=label):
                text = _sized_post(f"[{label}] ", filler)
                self.assertTrue(MAX_POST_BYTES - len(filler.encode()) < len(text.encode()) <= MAX_POST_BYTES)
                seq = self._post(text)
                first = self._read_as({})
                self.assertEqual(first["cursor_after"], seq - 1)
                self._collect_parts(seq, text, first)
                self._check_page(self._read_as({}), [], seq, seq, False)

    def test_progress_over_mixed_oversized_and_normal_posts(self) -> None:
        big, nxt = self._post(_sized_post("[q] ", '"')), self._post("follow up")
        first = self._read_as({})
        self._assert_partial(first, big)
        self.assertEqual((first["cursor_before"], first["cursor_after"], first["has_more"]), (0, 0, True))
        self.assertEqual(self._last_part({}, first)["cursor_after"], big)
        self._check_page(self._read_as({}), [nxt], big, nxt, False)

        for text in ("a", _sized_post("c", "\u0001"), _sized_post("b", "\\"), "d", _sized_post("n", "\n")):
            self._post(text)
        delivered: list[int] = []
        for _ in range(20):
            page = self._read_as({})
            seqs = [int(m["seq"]) for m in page["messages"]]
            text_left = page.get("partial", {}).get("next_offset") is not None
            self.assertTrue(seqs and page["cursor_after"] == seqs[-1] - text_left)
            if not text_left:
                delivered.extend(seqs)
            if not page["has_more"]:
                break
        else:
            self.fail("default-read loop did not terminate")
        self.assertEqual(delivered, list(range(3, 8)))
        self._check_page(self._read_as({}), [], 7, 7, False)

    def test_invalid_offset_arguments_return_validation_error(self) -> None:
        text = "hello world"
        self._post(text)
        self._post("second post")
        base: tuple[dict[str, Any], ...] = ({}, {"seqs": []})
        bad: list[dict[str, Any]] = [{"seqs": [999], "offset": 0}, *({**e, "offset": 0} for e in base)]
        for first in ({"seqs": [1]}, {"seqs": [1, 2]}, {"since": 0}):
            bad.extend({**first, "offset": v} for v in (-1, "0", True, len(text), len(text) + 10))
        for args in bad:
            with self.subTest(args=args):
                res = self.child("swarm_read", args, task_id=self._task_id, session_id=self._session_id)
                self.assertEqual((res["ok"], res.get("error")), (False, "validation_error"))
                self.assertNotIn("may_be_cut", res)
                self.assertLessEqual(len(self.ctx.last_raw), READ_BUDGET)
        self._check_page(self._read_as({}), [1, 2], 0, 2, False)

    def test_cursor_is_highest_contiguous_seq_at_budget_boundary(self) -> None:
        t1, t2, t4 = "a" * 2_500, "b" * 2_500, "d" * 500
        for body in (t1, t2, "c", t4):
            self._post(body)
        self._read_as({"limit": 3})
        exact = 1 + READ_BUDGET - ENVELOPE_SLACK - len(self.ctx.last_raw)
        self.assertTrue(0 < exact < MAX_POST_BYTES)
        for label, overflow, pages in (
            ("fits_with_envelope_slack", 0, (([1, 2, 3], 0, 3, True), ([4], 3, 4, False))),
            ("overflow_by_1_char", 1, (([1, 2], 0, 2, True), ([3, 4], 2, 4, False))),
        ):
            with self.subTest(case=label):
                self._restart()
                for body in (t1, t2, "c" * (exact + overflow), t4):
                    self._post(body)
                for seqs, before, after, more in pages:
                    self._check_page(self._read_as({}), seqs, before, after, more)

    def _drain_200(self, args: Mapping[str, Any], *, tid: str, sid: str) -> list[int]:
        delivered: list[int] = []
        for _ in range(250):
            res = self._read_as(args, tid=tid, sid=sid)
            self.assertNotIn("partial", res)
            if args.get("status"):
                self.assertEqual(("status" in res, "status_error" in res), (True, False))
            seqs = [int(m["seq"]) for m in res["messages"]]
            self.assertTrue(seqs)
            self.assertEqual((res["cursor_after"], res["has_more"]), (seqs[-1], seqs[-1] < 200))
            delivered.extend(seqs)
            if not res["has_more"]:
                break
        else:
            self.fail(f"did not finish draining 200 posts; got {len(delivered)}")
        self._check_page(self._read_as(args, tid=tid, sid=sid), [], 200, 200, False)
        return delivered

    def test_read_result_never_exceeds_budget_over_200_posts(self) -> None:
        self.assertTrue(self.checkin("rev-1", task_id="sa-1-rev", session_id="child-rev")["ok"])
        for seq in range(1, 201):
            text = f"post {seq}: {_MIXED_BODIES[(seq - 1) % len(_MIXED_BODIES)]}"
            self.assertLessEqual(len(text.encode()), MAX_POST_BYTES)
            self._post(text)
        runs: tuple[tuple[str, dict[str, Any], str, str], ...] = (
            ("without_status", {}, self._task_id, self._session_id),
            ("with_status", {"status": True}, "sa-1-rev", "child-rev"),
        )
        for mode, args, tid, sid in runs:
            with self.subTest(mode=mode):
                self.assertEqual(self._drain_200(args, tid=tid, sid=sid), list(range(1, 201)))

    def test_since_seqs_limit_unchanged(self) -> None:
        for i in range(1, 6):
            self._post(f"msg {i}")
        steps: tuple[tuple[dict[str, Any], list[int], int, int, bool], ...] = (
            ({"seqs": [1, 3]}, [1, 3], 0, 1, False),
            ({"since": 3}, [4, 5], 1, 1, False),
            ({"since": 1, "limit": 2}, [2, 3], 1, 3, True),
            ({"seqs": [4], "offset": 0}, [4], 3, 4, False),
            ({}, [5], 4, 5, False),
        )
        for args, seqs, before, after, more in steps:
            self._check_page(self._read_as(args), seqs, before, after, more)


if __name__ == "__main__":
    unittest.main()
