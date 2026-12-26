"""Verdict parsing and the Reject cap: the pure counter, then the Board transaction that uses it."""

from __future__ import annotations

import dataclasses
import tempfile
import unittest
from collections.abc import Mapping
from pathlib import Path

from swarm_board.core.board import SwarmBoard
from swarm_board.core.mentions import parse_references
from swarm_board.core.models import (
    MemberRole,
    MemberSpec,
    MessageDraft,
    MessageRecord,
    PostResult,
    ReadQuery,
    SwarmSpec,
    ValidationError,
)
from swarm_board.core.projection import opening_marker
from swarm_board.core.verdicts import REJECT_CAP, UNKEYED, is_verdict, parse_rejects, tally_rejects

ROSTER = ("coordinator", "impl-1", "impl-2", "rev-1", "rev-2")
ROLES: Mapping[str, MemberRole] = {
    "coordinator": "coordinator",
    "impl-1": "worker",
    "impl-2": "worker",
    "rev-1": "verifier",
    "rev-2": "verifier",
}


def _msg(seq: int, author: str, text: str) -> MessageRecord:
    """A stored post whose recipients resolved against `ROSTER` when it was written, as the Board does."""
    return MessageRecord(
        swarm_id="sw_test",
        seq=seq,
        author=author,
        kind="post",
        text=text,
        mentions=parse_references(text, roster=ROSTER).members,
        mention_all=False,
        refs=(),
        created_at=1_700_000_000,
    )


def _post(*lines: str, eol: str = "\n") -> str:
    """A verifier's `[done]` post with each verdict on its own line."""
    return eol.join(("[done] @coordinator", *lines, "not exercised: live install."))


class TestParseRejects(unittest.TestCase):
    def parse(self, text: str) -> tuple[tuple[str, str], ...]:
        return parse_rejects(text, roster=ROSTER)

    def assert_line_counts_and_inline_does_not(self, line: str, want: tuple[tuple[str, str], ...]) -> None:
        self.assertEqual(self.parse(_post(line)), want)
        self.assertEqual(self.parse(f"[done] {line} @coordinator"), ())
        self.assertEqual(self.parse(f"[done] ACCEPT @impl-2. {line}"), ())

    def test_one_verdict_per_line_counts(self) -> None:
        text = _post("ACCEPT @impl-2 (#16; advisories #21).", "REJECT @impl-1 ac-3 (#19, #20).")
        self.assertEqual(self.parse(text), (("impl-1", "ac-3"),))

    def test_a_verdict_inline_in_prose_counts_nothing(self) -> None:
        for text in (
            "[done] ACCEPT @impl-2 (#16; advisories #21). REJECT @impl-1 ac-3 (#19, #20). @coordinator",
            "[done] REJECT @impl-1 ac-1, REJECT @impl-2 perf (#1). not exercised: install. @coordinator",
            _post("See REJECT @impl-1 ac-3 above.", "ACCEPT @impl-2. REJECT @impl-1 ac-4."),
        ):
            with self.subTest(text=text):
                self.assertEqual(self.parse(text), ())

    def test_several_keys_separated_by_commas_without_spaces(self) -> None:
        self.assert_line_counts_and_inline_does_not(
            "REJECT @impl-1 ac-1,perf,ac-2.b (#19).",
            (("impl-1", "ac-1"), ("impl-1", "perf"), ("impl-1", "ac-2.b")),
        )
        self.assertEqual(self.parse(_post("REJECT @impl-1 ac-1, perf.")), (("impl-1", UNKEYED),))

    def test_dots_inside_a_key_stay_in_the_key(self) -> None:
        cases = (
            ("REJECT @impl-1 ac..2,perf (#3).", (("impl-1", "ac..2"), ("impl-1", "perf"))),
            ("REJECT @impl-1 ac._2 (#3).", (("impl-1", "ac._2"),)),
            ("REJECT @impl-1 ac.-2.", (("impl-1", "ac.-2"),)),
            ("REJECT @impl-1 ac.2,ac..3.", (("impl-1", "ac.2"), ("impl-1", "ac..3"))),
            ("  REJECT @impl-1 ac-3.  ", (("impl-1", "ac-3"),)),
        )
        for line, want in cases:
            with self.subTest(line=line):
                self.assert_line_counts_and_inline_does_not(line, want)

    def test_other_key_text_on_a_reject_line_makes_it_unkeyed(self) -> None:
        for line in (
            "REJECT @impl-1 ac/2 (#3).",
            "REJECT @impl-1 ac:2",
            "REJECT @impl-1 aC-2",
            "REJECT @impl-1 ac-1; not exercised: install.",
            "REJECT @impl-1 ac-1;",
            "REJECT @impl-1 ac-1, REJECT @impl-2 perf (#1).",
            "REJECT @impl-1 ac-1 because parse('') panics.",
        ):
            with self.subTest(line=line):
                self.assertEqual(self.parse(_post(line)), (("impl-1", UNKEYED),))

    def test_missing_or_invalid_key_counts_as_unkeyed(self) -> None:
        for line in (
            "REJECT @impl-1 (#19).",
            "REJECT @impl-1.",
            "REJECT @impl-1",
            "REJECT @impl-1 AC-3 (#19)",
            "REJECT @impl-1 -x (#19)",
        ):
            with self.subTest(line=line):
                self.assertEqual(self.parse(_post(line)), (("impl-1", UNKEYED),))

    def test_key_longer_than_32_characters_is_unkeyed(self) -> None:
        self.assertEqual(self.parse(f"REJECT @impl-1 {'a' * 33}"), (("impl-1", UNKEYED),))
        self.assertEqual(self.parse(f"REJECT @impl-1 {'a' * 32}"), (("impl-1", "a" * 32),))

    def test_unknown_or_prefix_handle_is_ignored(self) -> None:
        lines = ("REJECT @ghost ac-1.", "REJECT @impl ac-2.", "REJECT @impl-1x ac-1", "REJECT @impl-1: ac-1")
        self.assertEqual(self.parse(_post(*lines)), ())

    def test_crlf_and_cr_posts_parse_the_same_as_lf(self) -> None:
        lines = (
            "ACCEPT @impl-2, see `x",
            "",
            "REJECT @impl-1 ac-1,perf (#3).",
            "not `y`.",
            "REJECT @impl-2 ac-9.",
        )
        want = (("impl-1", "ac-1"), ("impl-1", "perf"), ("impl-2", "ac-9"))
        for eol in ("\n", "\r\n", "\r"):
            with self.subTest(eol=eol):
                self.assertEqual(self.parse(_post(*lines, eol=eol)), want)

    def test_an_unmatched_backtick_earlier_in_the_post_hides_nothing(self) -> None:
        for eol in ("\n", "\r\n"):
            with self.subTest(eol=eol):
                text = eol.join(
                    (
                        "[done] ACCEPT @impl-1, see `x",
                        "",
                        "REJECT @impl-2 ac-9 (#3).",
                        "not `y`. @coordinator",
                    )
                )
                self.assertEqual(self.parse(text), (("impl-2", "ac-9"),))
                inline = (
                    f"[done] ACCEPT @impl-1, see `x{eol}{eol}REJECT @impl-2 ac-9 (#3), not `y`. @coordinator"
                )
                self.assertEqual(self.parse(inline), ())

    def test_a_verdict_line_between_code_spans_counts_and_the_inline_one_does_not(self) -> None:
        text = _post("See ``a`b``.", "REJECT @impl-2 ac-9 (#3).", "not exercised: `pytest`.")
        self.assertEqual(self.parse(text), (("impl-2", "ac-9"),))
        inline = "[done] See ``a`b``. REJECT @impl-2 ac-9 (#3). not exercised: `pytest`. @coordinator"
        self.assertEqual(self.parse(inline), ())

    def test_a_verdict_line_inside_a_fenced_block_counts_nothing_but_one_after_it_counts(self) -> None:
        quoted = (
            "```\nREJECT @impl-1 ac-1\n```",
            "~~~text\nREJECT @impl-1 ac-3\n~~~",
            "````\n```\nREJECT @impl-1 ac-5\n```\n````",
            "  ~~~~\nREJECT @impl-1 ac-6\n~~~\n~~~~~",
            "```text\nREJECT @impl-1 ac-7\n(fence never closed)",
        )
        for example in quoted:
            with self.subTest(example=example):
                head = f"[done] ACCEPT @impl-1. Example:\n{example}"
                self.assertEqual(self.parse(head), ())
                after = f"{head}\nREJECT @impl-2 ac-9."
                self.assertEqual(
                    self.parse(after), () if "never closed" in example else (("impl-2", "ac-9"),)
                )

    def test_a_reject_line_with_a_backtick_in_its_extra_text_counts_nothing(self) -> None:
        for example in (
            "``example `REJECT @impl-1 ac-2` ``",
            "`x\nREJECT @impl-1 perf`",
            "```REJECT @impl-1 ac-4```",
        ):
            with self.subTest(example=example):
                head = f"[done] ACCEPT @impl-1. Example:\n{example}"
                self.assertEqual(self.parse(head), ())
                self.assertEqual(self.parse(f"{head}\nREJECT @impl-2 ac-9."), (("impl-2", "ac-9"),))
                self.assertEqual(self.parse(f"{head} REJECT @impl-2 ac-9."), ())
        self.assertEqual(self.parse(_post("REJECT @impl-1 ac-3 (see `x`).")), (("impl-1", "ac-3"),))

    def test_lower_case_or_mixed_case_reject_is_ignored(self) -> None:
        for word in ("reject", "Reject", "REJECTED", "xREJECT"):
            with self.subTest(word=word):
                self.assertEqual(self.parse(_post(f"{word} @impl-1 ac-1")), ())

    def test_accept_counts_nothing(self) -> None:
        self.assertEqual(self.parse(_post("ACCEPT @impl-1 (#16; advisories #21).")), ())

    def test_several_producers_and_repeats_in_one_post(self) -> None:
        text = _post("REJECT @impl-1 ac-1,ac-1.", "REJECT @impl-2 perf.", "REJECT @impl-1 ac-1.")
        self.assertEqual(self.parse(text), (("impl-1", "ac-1"), ("impl-2", "perf")))


class TestIsVerdict(unittest.TestCase):
    def test_only_a_verifier_done_post_is_a_verdict(self) -> None:
        text = "[done] REJECT @impl-1 ac-1. @coordinator"
        self.assertTrue(is_verdict(_msg(1, "rev-1", text), ROLES))
        self.assertFalse(is_verdict(_msg(1, "impl-2", text), ROLES))
        self.assertFalse(is_verdict(_msg(1, "coordinator", text), ROLES))
        self.assertFalse(is_verdict(_msg(1, "system", text), ROLES))
        self.assertFalse(is_verdict(_msg(1, "rev-1", "[checkpoint] REJECT @impl-1 ac-1"), ROLES))
        self.assertFalse(is_verdict(_msg(1, "rev-1", "REJECT @impl-1 ac-1. [done]"), ROLES))

    def test_done_detection_matches_the_projection_marker(self) -> None:
        for text in (
            "[done] REJECT @impl-1 ac-1",
            "@coordinator [done] REJECT @impl-1 ac-1",
            "**[done]** REJECT @impl-1 ac-1",
            "`[done]` REJECT @impl-1 ac-1",
            "[DONE] REJECT @impl-1 ac-1",
            "  [done]: REJECT @impl-1 ac-1",
            "[done]x REJECT @impl-1 ac-1",
            "[checkpoint] REJECT @impl-1 ac-1",
            "done REJECT @impl-1 ac-1",
        ):
            with self.subTest(text=text):
                want = opening_marker(text) == "[done]"
                self.assertEqual(is_verdict(_msg(1, "rev-1", text), ROLES), want)


class TestTallyRejects(unittest.TestCase):
    def test_counts_across_posts_per_producer_and_key(self) -> None:
        posts = [
            _msg(3, "rev-1", _post("REJECT @impl-1 ac-1.", "ACCEPT @impl-2.")),
            _msg(5, "impl-1", "[done] fixed ac-1"),
            _msg(7, "rev-1", _post("REJECT @impl-1 ac-1,perf.")),
            _msg(9, "rev-2", _post("REJECT @impl-1 ac-1.", "REJECT @impl-2 (#8).")),
        ]
        rounds = tally_rejects(posts, ROLES)
        self.assertEqual(
            [(r.producer, r.key, r.seqs, r.count, r.capped) for r in rounds],
            [
                ("impl-1", "ac-1", (3, 7, 9), 3, True),
                ("impl-1", "perf", (7,), 1, False),
                ("impl-2", UNKEYED, (9,), 1, False),
            ],
        )
        self.assertEqual(REJECT_CAP, 3)

    def test_posts_that_are_not_verifier_done_posts_count_nothing(self) -> None:
        posts = [
            _msg(1, "impl-2", _post("REJECT @impl-1 ac-1")),
            _msg(2, "coordinator", _post("REJECT @impl-1 ac-1")),
            _msg(3, "rev-1", "[checkpoint] @coordinator\nREJECT @impl-1 ac-1"),
            _msg(4, "rev-1", "REJECT @impl-1 ac-1"),
            _msg(5, "ghost", _post("REJECT @impl-1 ac-1")),
        ]
        self.assertEqual(tally_rejects(posts, ROLES), ())

    def test_one_count_per_post_and_pair_and_never_resets(self) -> None:
        posts = [
            _msg(seq, "rev-1", _post("REJECT @impl-1 ac-1,ac-1.", "REJECT @impl-1 ac-1")) for seq in (2, 4)
        ]
        posts.append(_msg(6, "rev-1", _post("ACCEPT @impl-1.")))
        posts.extend(_msg(seq, "rev-1", _post("REJECT @impl-1 ac-1")) for seq in (8, 10))
        (only,) = tally_rejects(posts, ROLES)
        self.assertEqual((only.seqs, only.count, only.capped), ((2, 4, 8, 10), 4, True))

    def test_a_producer_counts_only_from_the_first_post_that_resolved_it_as_a_recipient(self) -> None:
        unresolved = _msg(1, "rev-1", _post("REJECT @impl-1 ac-1."))
        unresolved = dataclasses.replace(unresolved, mentions=("coordinator",))
        resolved = _msg(2, "rev-1", _post("REJECT @impl-1 ac-1."))
        (only,) = tally_rejects([unresolved, resolved], ROLES)
        self.assertEqual((only.producer, only.key, only.seqs), ("impl-1", "ac-1", (2,)))

    def test_a_verdict_line_counts_for_a_producer_an_earlier_post_resolved(self) -> None:
        first = _msg(1, "rev-1", _post("REJECT @impl-1 ac-1."))
        unresolved = dataclasses.replace(
            _msg(2, "rev-1", _post("REJECT @impl-1 ac-1.")), mentions=("coordinator",)
        )
        (only,) = tally_rejects([unresolved, first], ROLES)
        self.assertEqual((only.producer, only.key, only.seqs), ("impl-1", "ac-1", (1, 2)))


class TestRejectCapOnTheBoard(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-410-verdicts-", dir="/var/tmp")
        self.board = SwarmBoard(Path(self._tmpdir.name) / "swarm.db", clock=lambda: 1_700_000_000.0)
        members = (
            MemberSpec(name="impl-1", role="worker"),
            MemberSpec(name="impl-2", role="worker"),
            MemberSpec(name="rev-1", role="verifier"),
        )
        self.sid = self.board.create_swarm(
            SwarmSpec(title="Cap", lead_session_id="lead", lead_conversation_id="conv", members=members)
        ).id

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def post(self, author: str, text: str) -> PostResult:
        return self.board.post_message(self.sid, MessageDraft(author=author, text=text))

    def head(self) -> int:
        swarm = self.board.get_swarm(self.sid)
        assert swarm is not None
        return swarm.head_seq

    def system_posts(self) -> list[MessageRecord]:
        read = self.board.read_messages(self.sid, query=ReadQuery(since=0, limit=100, advance_cursor=False))
        return [m for m in read.messages if m.author == "system"]

    def test_rejects_from_a_worker_or_the_lead_count_nothing(self) -> None:
        for author in ("impl-2", "coordinator", "impl-2", "coordinator"):
            result = self.post(author, _post("REJECT @impl-1 ac-1."))
            self.assertEqual(result.reject_rounds, ())
        self.post("impl-2", _post("REJECT @impl-1 ac-1."))
        self.assertEqual((self.head(), self.system_posts()), (5, []))

    def test_a_verifier_post_that_is_not_done_counts_nothing(self) -> None:
        for _ in range(3):
            result = self.post("rev-1", "[checkpoint] @coordinator\nREJECT @impl-1 ac-1.")
            self.assertEqual(result.reject_rounds, ())
        self.assertEqual((self.head(), self.system_posts()), (3, []))

    def test_verdict_result_returns_the_rounds_it_changed(self) -> None:
        first = self.post("rev-1", _post("REJECT @impl-1 ac-1.", "ACCEPT @impl-2."))
        self.assertEqual(
            [(r.producer, r.key, r.seqs) for r in first.reject_rounds], [("impl-1", "ac-1", (1,))]
        )
        self.post("rev-1", _post("REJECT @impl-2 perf."))
        third = self.post("rev-1", _post("REJECT @impl-1 ac-1,ac-2."))
        self.assertEqual(
            [(r.producer, r.key, r.seqs, r.capped) for r in third.reject_rounds],
            [("impl-1", "ac-1", (1, 3), False), ("impl-1", "ac-2", (3,), False)],
        )
        self.assertEqual(self.post("rev-1", _post("ACCEPT @impl-1.")).reject_rounds, ())

    def test_third_reject_appends_one_system_post_in_the_same_transaction(self) -> None:
        seqs = []
        for _ in range(2):
            seqs.append(self.post("rev-1", _post("REJECT @impl-1 ac-3 (#1).")).message.seq)
            self.post("impl-1", "[done] fixed ac-3")
        third = self.post("rev-1", _post("REJECT @impl-1 ac-3."))
        seqs.append(third.message.seq)
        (notice,) = self.system_posts()
        self.assertEqual(
            (notice.seq, notice.kind, self.head()), (third.message.seq + 1, "system", notice.seq)
        )
        swarm = self.board.get_swarm(self.sid)
        assert swarm is not None
        self.assertEqual(third.rev, swarm.rev)
        self.assertEqual(notice.mentions, ("coordinator",))
        self.assertEqual(notice.refs, tuple(seqs))
        self.assertIn("impl-1", notice.text)
        self.assertIn("`ac-3`", notice.text)
        self.assertIn("accept with a recorded caveat", notice.text)
        self.assertIn("change strategy", notice.text)
        self.assertEqual([(r.count, r.capped) for r in third.reject_rounds], [(REJECT_CAP, True)])

        fourth = self.post("rev-1", _post("REJECT @impl-1 ac-3."))
        self.assertEqual([(r.count, r.capped) for r in fourth.reject_rounds], [(4, True)])
        self.assertEqual((len(self.system_posts()), self.head()), (1, fourth.message.seq))

    def test_a_reject_of_a_handle_unknown_when_posted_never_counts_after_it_is_enlisted(self) -> None:
        with self.assertRaisesRegex(ValidationError, "@impl-3$"):
            self.post("rev-1", _post("REJECT @impl-3 ac-1."))
        early = self.post("rev-1", _post("REJECT `@impl-3` ac-1.")).message
        self.board.db.write_transaction(  # as a version that did not refuse unknown names stored it
            lambda conn: conn.execute(
                "UPDATE messages SET text = ? WHERE swarm_id = ? AND seq = ?",
                (_post("REJECT @impl-3 ac-1."), self.sid, early.seq),
            )
        )
        self.assertEqual(self.board.reject_rounds(self.sid), ())
        self.board.enlist_members(self.sid, (MemberSpec(name="impl-3", role="worker"),))
        self.assertEqual(self.board.reject_rounds(self.sid), ())
        seqs = [self.post("rev-1", _post("REJECT @impl-3 ac-1.")).message.seq for _ in range(2)]
        want = [("impl-3", "ac-1", tuple(seqs), False)]
        rounds = self.board.reject_rounds(self.sid)
        self.assertEqual([(r.producer, r.key, r.seqs, r.capped) for r in rounds], want)
        self.assertEqual(self.system_posts(), [])

    def test_counts_survive_the_producer_being_retired(self) -> None:
        seqs = [self.post("rev-1", _post("REJECT @impl-1 ac-1.")).message.seq for _ in range(2)]
        self.board.kill_member(self.sid, "impl-1")
        rounds = self.board.reject_rounds(self.sid)
        self.assertEqual([(r.producer, r.key, r.seqs) for r in rounds], [("impl-1", "ac-1", tuple(seqs))])

    def test_a_reject_of_a_retired_producer_resolved_before_still_counts(self) -> None:
        seqs = [self.post("rev-1", _post("REJECT @impl-1 ac-1.")).message.seq for _ in range(2)]
        self.board.kill_member(self.sid, "impl-1")
        third = self.post("rev-1", _post("REJECT @impl-1 ac-1."))
        self.assertEqual((third.message.mentions, third.killed_mentions), (("coordinator",), ("impl-1",)))
        self.assertEqual([r.seqs for r in third.reject_rounds], [(*seqs, third.message.seq)])
        self.assertEqual(len(self.system_posts()), 1)

    def assert_one_cap(self, producer: str, key: str, seqs: tuple[int, ...]) -> None:
        rounds = [(r.producer, r.key, r.seqs) for r in self.board.reject_rounds(self.sid) if r.capped]
        self.assertEqual(rounds, [(producer, key, seqs)])
        (notice,) = self.system_posts()
        self.assertIn(f"{producer} has 3 rejected deliveries on `{key}`", notice.text)

    def test_probe_a_verdicts_separated_by_a_comma_count_nothing_and_one_per_line_counts_each(self) -> None:
        for n in (1, 2, 3):
            inline = f"[done] REJECT @impl-1 ac-{n}, REJECT @impl-2 perf (#1). not exercised: install. "
            inline += "@coordinator"
            self.assertEqual(self.post("rev-1", inline).reject_rounds, ())
        self.assertEqual((self.board.reject_rounds(self.sid), self.system_posts()), ((), []))
        for n in (1, 2, 3):
            self.post("rev-1", _post(f"REJECT @impl-1 ac-{n}.", "REJECT @impl-2 perf (#1)."))
        self.assert_one_cap("impl-2", "perf", (4, 5, 6))
        counts = {(r.producer, r.key): r.count for r in self.board.reject_rounds(self.sid)}
        self.assertEqual(
            counts,
            {("impl-1", "ac-1"): 1, ("impl-2", "perf"): 3, ("impl-1", "ac-2"): 1, ("impl-1", "ac-3"): 1},
        )

    def test_probe_b_an_unmatched_backtick_before_a_crlf_blank_line_hides_no_verdict_line(self) -> None:
        for _ in range(2):
            self.post("rev-1", _post("REJECT @impl-2 ac-9."))
        lines = ("[done] ACCEPT @impl-1, see `x", "", "REJECT @impl-2 ac-9 (#3).", "not `y`. @coordinator")
        self.assertEqual(self.post("rev-1", "\r\n".join(lines)).message.seq, 3)
        self.assert_one_cap("impl-2", "ac-9", (1, 2, 3))

    def test_probe_c_a_verdict_line_between_code_spans_counts_and_the_inline_one_does_not(self) -> None:
        for _ in range(2):
            self.post("rev-1", _post("REJECT @impl-2 ac-9."))
        inline = "[done] See ``a`b``. REJECT @impl-2 ac-9 (#3). not exercised: `pytest`. @coordinator"
        self.assertEqual(self.post("rev-1", inline).reject_rounds, ())
        self.post("rev-1", _post("See ``a`b``.", "REJECT @impl-2 ac-9 (#3).", "not exercised: `pytest`."))
        self.assert_one_cap("impl-2", "ac-9", (1, 2, 4))

    def test_a_verdict_line_after_a_closed_longer_fence_also_calls_its_member(self) -> None:
        for _ in range(2):
            self.post("rev-1", _post("REJECT @impl-2 ac-9."))
        quoted = ("Example:", "````", "```", "````", "REJECT @impl-2 ac-9.", "```", "x", "```")
        third = self.post("rev-1", _post(*quoted))
        self.assertEqual(third.message.mentions, ("coordinator", "impl-2"))
        self.assertEqual([r.seqs for r in third.reject_rounds], [(1, 2, 3)])
        self.assert_one_cap("impl-2", "ac-9", (1, 2, 3))

    def test_two_pairs_reaching_the_cap_in_one_post_append_one_system_post_each(self) -> None:
        for _ in range(2):
            self.post("rev-1", _post("REJECT @impl-1 ac-1.", "REJECT @impl-2."))
        third = self.post("rev-1", _post("REJECT @impl-1 ac-1.", "REJECT @impl-2 (#2)."))
        notices = self.system_posts()
        self.assertEqual([m.seq for m in notices], [third.message.seq + 1, third.message.seq + 2])
        self.assertIn("`ac-1`", notices[0].text)
        self.assertIn("impl-2", notices[1].text)
        self.assertIn(f"`{UNKEYED}`", notices[1].text)
        self.assertEqual(self.head(), third.message.seq + 2)


if __name__ == "__main__":
    unittest.main()
