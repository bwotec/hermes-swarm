"""Tests for pure mention and sequence-reference parsing."""

from __future__ import annotations

import json
import unittest

from swarm_board.core.mentions import ParsedReferences, parse_references

SHARED_SEQ_REF_CASES_JSON = r"""
[
  ["#7", [7]],
  ["(#7)", [7]],
  ["#7,", [7]],
  ["see #7.", [7]],
  ["#123456789", [123456789]],
  ["```\n#7\n```\nsee #7", [7]],
  ["```js\nconst n = #7\n```\nafter #8", [8]],
  ["  ```\n#7\n  ```\nsee #8", [8]],
  ["```#7\nbody #8\n```#9\nafter #10", [10]],
  ["```\r\n#7\r\n```\r\nsee #8", [8]],
  ["Don&#39;t", []],
  ["&#39;", []],
  ["a/#7", []],
  ["x-#7", []],
  ["#7-x", []],
  ["#1234567890", []],
  ["#12345678901234567890", []],
  ["#0", []],
  ["#012", []],
  ["abc#7", []],
  ["#7abc", []],
  ["##7", []],
  ["_#7", []],
  ["#7_", []],
  ["1#7", []],
  ["café#7", []],
  ["#7é", []],
  ["```\n#7\n```", []],
  ["```\n#7", []],
  ["  ```\n#7\n  ```", []],
  ["\ufeff```\n#7\n```", []],
  ["\ufeff```\nexample\n```\n#7", [7]],
  ["```\ncode\n\ufeff```\n#7", [7]],
  ["```\ncode\n\u0085```\n#7", []],
  ["@impl-1 ```js\n#7\n```\nsee #8", [8], ["impl-1"]],
  ["Compare ```a``` with #7 and `b`", [7]],
  ["see `#7` and #8", [8], [], [7, 8]],
  ["@impl ```js\n#7\n```\nsee #8", [8], ["impl-1"]],
  ["@all ```js\n#7\n```\nsee #8", [8], ["all"]],
  ["@impl-1, @verifier ```js\n#7\n```\nsee #8", [8], ["impl-1", "verifier"]],
  ["@ghost ```js\n#7\n```\nsee #8", [7], ["impl-1"]],
  ["@killed-member ```js\n#7\n```\nsee #8", [7], []],
  ["@killed-member ```ok```\n```\n#7\n```", [], []],
  ["@killed-member ```ok```\n```js\n#7\n```\nsee #8", [8], []]
]
"""


def _parse_int_tuple(raw: object, *, label: str) -> tuple[int, ...]:
    if not isinstance(raw, list):
        raise AssertionError(f"Expected list for {label} in shared case, got {raw!r}")
    seqs: list[int] = []
    for item in raw:
        if not isinstance(item, int) or isinstance(item, bool):
            raise AssertionError(f"Expected int in {label} of shared case, got {item!r}")
        seqs.append(item)
    return tuple(seqs)


def _parse_str_tuple(raw: object, *, label: str) -> tuple[str, ...]:
    if not isinstance(raw, list):
        raise AssertionError(f"Expected list for {label} in shared case, got {raw!r}")
    names: list[str] = []
    for item in raw:
        if not isinstance(item, str):
            raise AssertionError(f"Expected str in {label} of shared case, got {item!r}")
        names.append(item)
    return tuple(names)


def _load_shared_seq_ref_cases() -> list[tuple[str, tuple[int, ...], tuple[str, ...]]]:
    raw: object = json.loads(SHARED_SEQ_REF_CASES_JSON)
    if not isinstance(raw, list) or not raw:
        raise AssertionError("SHARED_SEQ_REF_CASES_JSON must be a non-empty JSON list")
    cases: list[tuple[str, tuple[int, ...], tuple[str, ...]]] = []
    for entry in raw:
        if not isinstance(entry, list) or len(entry) not in {2, 3, 4}:
            raise AssertionError(f"Expected [text, seqs[, recipients[, desktop_seqs]]], got {entry!r}")
        text = entry[0]
        if not isinstance(text, str):
            raise AssertionError(f"Invalid text in shared case: {entry!r}")
        expected = _parse_int_tuple(entry[1], label="expected")
        recipients = _parse_str_tuple(entry[2], label="recipients") if len(entry) >= 3 else ()
        if len(entry) == 4:
            _parse_int_tuple(entry[3], label="desktop_expected")
        cases.append((text, expected, recipients))
    return cases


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

    def test_shared_seq_ref_cases(self) -> None:
        for text, expected, recipients in _load_shared_seq_ref_cases():
            roster = [r for r in recipients if r != "all"]
            with self.subTest(text=text, recipients=recipients):
                parsed = parse_references(text, roster=roster)
                self.assertEqual(parsed.seq_refs, expected)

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
