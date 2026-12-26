"""One rule for names, citations and code: the shared table, the checks of a citation, the work per post."""

from __future__ import annotations

import json
import sqlite3
import tempfile
import time
import unittest
from contextlib import closing
from pathlib import Path
from typing import Any

from swarm_board.core.board import SwarmBoard
from swarm_board.core.mentions import parse_references
from swarm_board.core.models import (
    MemberSpec,
    MessageDraft,
    PostResult,
    ReadQuery,
    SwarmSpec,
    UnknownNamesError,
    ValidationError,
)
from swarm_board.core.verdicts import parse_accepts, parse_rejects

TABLE: dict[str, Any] = json.loads(
    (Path(__file__).resolve().parents[1] / "fixtures" / "post-references.json").read_text(encoding="utf-8")
)
EARLIER = 120


class BoardCase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-634-core-", dir="/var/tmp")
        self.addCleanup(self._tmpdir.cleanup)
        self.db_path = Path(self._tmpdir.name) / "swarm.db"
        self.board = SwarmBoard(self.db_path, clock=lambda: 1_700_000_000.0)
        members = tuple(MemberSpec(name=n, role="worker") for n in TABLE["roster"] if n != "coordinator")
        self.sid = self.board.create_swarm(
            SwarmSpec(title="Rule", lead_session_id="lead", lead_conversation_id="conv", members=members)
        ).id
        self.set_head(EARLIER)

    def set_head(self, seq: int) -> None:
        with closing(sqlite3.connect(self.db_path)) as conn, conn:
            conn.execute("UPDATE swarms SET head_seq = ? WHERE id = ?", (seq, self.sid))

    def head(self) -> int:
        swarm = self.board.get_swarm(self.sid)
        assert swarm is not None
        return swarm.head_seq

    def post(self, text: str, *refs: int, author: str = "coordinator") -> PostResult:
        return self.board.post_message(self.sid, MessageDraft(author=author, text=text, refs=refs))


class TestTable(BoardCase):
    def test_every_case_of_the_table(self) -> None:
        self.assertGreater(len(TABLE["cases"]), 80)
        for case in TABLE["cases"]:
            with self.subTest(group=case["group"], text=case["text"]):
                seq = self.head() + 1
                text = case["text"].replace("{self}", str(seq))
                author = "coordinator"
                if "unknown" in case:
                    with self.assertRaises(UnknownNamesError) as refused:
                        self.post(text)
                    self.assertEqual(list(refused.exception.texts[0].names), case["unknown"])
                    author = "system"  # a system post is not refused, so it shows how the rest is read
                result = self.post(text, author=author)
                called = [*(["all"] if result.message.mention_all else []), *result.message.mentions]
                self.assertEqual(sorted(called), sorted(case["calls"]))
                self.assertEqual(list(result.unknown_mentions), case.get("unknown", []))
                self.assertEqual(list(result.message.refs), case["refs"])
                stored = self.board.read_messages(
                    self.sid, query=ReadQuery(seqs=(seq,), advance_cursor=False)
                ).messages[0]
                self.assertEqual(list(stored.refs), case["refs"])
                warnings = " | ".join(result.warnings)
                for name in case.get("overlong", []):
                    self.assertIn(f"@{name} is longer than 24 characters", warnings)
                for later in case.get("later", []):
                    self.assertIn(f"#{seq if later == 'self' else later}", warnings)
                told = [*case.get("overlong", []), *case.get("later", [])[:1]]
                self.assertEqual(len(result.warnings), len(told), warnings)


class TestCitations(BoardCase):
    def test_a_later_number_in_the_text_is_dropped_and_the_result_says_how_to_write_it(self) -> None:
        result = self.post(f"see #7, #900 and #{EARLIER + 1}")
        self.assertEqual(result.message.refs, (7,))
        self.assertEqual(
            result.warnings,
            (
                "Not cited: #900, #121. No earlier post has that number. "
                "For an issue or a pull request write: issue 900",
            ),
        )

    def test_an_explicit_later_number_is_refused_before_the_write(self) -> None:
        for refs in ((900,), (7, EARLIER + 1), (900, 7, 901)):
            with self.subTest(refs=refs):
                with self.assertRaises(ValidationError) as caught:
                    self.post("@impl-1 look", *refs)
                bad = [n for n in refs if n > EARLIER]
                self.assertIn(", ".join(f"#{n}" for n in bad), str(caught.exception))
                self.assertIn(f"issue {bad[0]}", str(caught.exception))
        self.assertEqual(self.head(), EARLIER)
        self.assertEqual(self.board.count_unread_mentions(self.sid, "impl-1"), 0)

    def test_an_explicit_entry_stays_when_the_text_calls_that_number_an_issue(self) -> None:
        result = self.post("issue \x237 is settled, see #8", 7)
        self.assertEqual((result.message.refs, result.warnings), ((8, 7), ()))

    def test_an_explicit_later_number_is_refused_also_when_the_text_has_it(self) -> None:
        with self.assertRaises(ValidationError):
            self.post("see #900", 900)
        self.assertEqual(self.head(), EARLIER)


class TestVerdictLines(unittest.TestCase):
    def test_verdict_lines_and_names_agree_on_what_is_code(self) -> None:
        line = "REJECT @impl-1 ac-1"
        for before, after in (
            ("```", "```"),
            ("~~~", "~~~"),
            ("      ```", "```"),
            ("- ```", "  ```"),
            ("@impl-2 ```", "```"),
            ("```", "```text"),
        ):
            for eol in ("\n", "\r\n", "\r"):
                with self.subTest(before=before, after=after, eol=eol):
                    text = eol.join((before, line, "ACCEPT @impl-1", after, "REJECT @impl-2 ac-2"))
                    roster = ("impl-1", "impl-2")
                    self.assertEqual(parse_rejects(text, roster=roster), (("impl-2", "ac-2"),))
                    self.assertEqual(parse_accepts(text, roster=roster), ())
                    self.assertEqual(parse_references(text, roster=roster).members, ("impl-2",))

    def test_a_quoted_sample_with_inline_code_does_not_close_its_block(self) -> None:
        for mark in ("```", "~~~"):
            for eol in ("\n", "\r\n"):
                with self.subTest(mark=mark, eol=eol):
                    quoted = (f"{mark}markdown", f"{mark}sample{mark}", "REJECT @impl-1 ac-1 (see #1)", mark)
                    text = eol.join(("[done] @coordinator", *quoted, "ACCEPT @impl-2 (see #2)"))
                    roster = ("impl-1", "impl-2")
                    self.assertEqual(parse_accepts(text, roster=roster), ("impl-2",))
                    self.assertEqual(parse_rejects(text, roster=roster), ())


class TestWork(unittest.TestCase):
    def test_the_time_to_read_a_post_grows_with_its_length_only(self) -> None:
        """A post has at most 4,096 bytes; the longer texts here make a quadratic step visible."""
        # (start, repeated part, end): the repeated part fills the text up to the wanted length.
        shapes = {
            "backticks": ("", "`", ""),
            "pairs of backticks": ("", "` ", ""),
            "runs of many lengths": ("", " ".join("`" * n for n in range(1, 40)) + " ", ""),
            "fences": ("", "```\n", ""),
            "tildes": ("", "~~~~ ~~~\n", ""),
            "names": ("", "@" + "a" * 30 + " ", ""),
            "one long name": ("@", "a", ""),
            "leading names": ("", "@a ", ""),
            "numbers": ("", "issue \x231, ", ""),
            "one list": ("issue ", "#1, ", ""),
            "spaces after a label": ("issue", " ", "x"),
            "spaces after a run": ("x ```", " ", "x y"),
            "runs inside a block": ("```\n", "```` ", "```"),
            "asterisks in a URL": ("https://", "*a", ""),
            "bold in a URL": ("**https://", "a**.", ""),
            "bold URLs": ("", "**x://a** ", ""),
            "URLs": ("", "x://a ", ""),
        }

        def cost(shape: tuple[str, str, str], length: int) -> float:
            start, part, end = shape
            text = start + (part * length)[: length - len(start) - len(end)] + end
            best = float("inf")
            for _ in range(5):
                began = time.process_time()
                parse_references(text, roster=("impl-1",))
                parse_rejects(text, roster=("impl-1",))
                best = min(best, time.process_time() - began)
            return best

        for name, shape in shapes.items():
            with self.subTest(name):
                # 8 times the text: 8 times the time when it is linear, 64 times when it is quadratic.
                self.assertLess(cost(shape, 32768), 32 * max(cost(shape, 4096), 2e-5))


if __name__ == "__main__":
    unittest.main()
