"""Tests for pure mention and sequence-reference parsing."""

from __future__ import annotations

import unittest

from swarm_board.core.mentions import ParsedReferences, parse_references


class TestParseReferences(unittest.TestCase):
    def test_extracts_exact_member_mentions_and_seq_refs(self) -> None:
        roster = ["coordinator", "impl-1", "impl-2", "verifier"]
        parsed = parse_references(
            "Fixed parser bug; see #12 and #45. @verifier please check, cc @impl-2.",
            roster=roster,
        )
        self.assertEqual(
            parsed,
            ParsedReferences(
                members=("verifier", "impl-2"),
                mention_all=False,
                unknown_mentions=(),
                seq_refs=(12, 45),
            ),
        )

    def test_resolves_prefix_mentions_and_deduplicates(self) -> None:
        roster = ["coordinator", "impl-1", "impl-2", "verifier"]
        parsed = parse_references(
            "@impl ready to review #7 — @impl-1 already synced with #7",
            roster=roster,
        )
        self.assertEqual(parsed.members, ("impl-1", "impl-2"))
        self.assertEqual(parsed.seq_refs, (7,))
        self.assertEqual(parsed.unknown_mentions, ())

    def test_handles_mention_all_and_ignores_emails_and_code_blocks(self) -> None:
        roster = ["coordinator", "impl-1", "verifier"]
        text = (
            "Email dev@verifier.com should not trigger.\n"
            "```python\n"
            "# @impl-1 and #99 inside fenced code\n"
            "```\n"
            "Inline `@impl-1 #88` also ignored.\n"
            "@all wave 1 is done, see #3."
        )
        parsed = parse_references(text, roster=roster)
        self.assertTrue(parsed.mention_all)
        self.assertEqual(parsed.members, ())
        self.assertEqual(parsed.unknown_mentions, ())
        self.assertEqual(parsed.seq_refs, (3,))

    def test_reports_unknown_mentions_and_rejects_zero_seq(self) -> None:
        roster = ["coordinator", "impl-1"]
        parsed = parse_references("@ghost check #0 and #4", roster=roster)
        self.assertEqual(parsed.members, ())
        self.assertEqual(parsed.unknown_mentions, ("ghost",))
        self.assertEqual(parsed.seq_refs, (4,))

    def test_strips_inline_code_spans_for_seq_refs(self) -> None:
        roster = ["coordinator", "impl-1"]
        cases: tuple[tuple[str, tuple[int, ...]], ...] = (
            ("`#7`", ()),
            ("see `#7` and #8", (8,)),
            ("```python\n#7\n```\n`#8` and #9", (9,)),
            ("`@impl-1 #7` then #8", (8,)),
        )
        for text, expected in cases:
            with self.subTest(text=text):
                parsed = parse_references(text, roster=roster)
                self.assertEqual(parsed.seq_refs, expected)
                self.assertEqual(parsed.members, ())

    def test_mention_routing_preserves_paired_fence_stripping(self) -> None:
        roster = ["coordinator", "impl-1"]
        cases: tuple[tuple[str, tuple[str, ...], bool], ...] = (
            ("```ok```\n@coordinator please review", ("coordinator",), False),
            ("Example: ```js\n@all\n```", (), False),
            ("@coordinator please review", ("coordinator",), False),
        )
        for text, expected_members, expected_mention_all in cases:
            with self.subTest(text=text):
                parsed = parse_references(text, roster=roster)
                self.assertEqual(parsed.members, expected_members)
                self.assertIs(parsed.mention_all, expected_mention_all)


if __name__ == "__main__":
    unittest.main()
