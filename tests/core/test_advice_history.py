"""What of a Member's history goes to the advisor: which parts, and how short."""

from __future__ import annotations

import json
import unittest
from typing import Any

from swarm_board.core.advice_history import TOTAL_CHARS, history_rows, shorten

CHAT, ANTHROPIC, RESPONSES, BEDROCK = (
    "chat_completions",
    "anthropic_messages",
    "codex_responses",
    "bedrock_converse",
)
FORMATS = (CHAT, ANTHROPIC, RESPONSES, BEDROCK)
SYSTEM, THOUGHT, PICTURE = "SYSTEM-PROMPT-TEXT", "PRIVATE-THOUGHT", "UElDVFVSRQ=="
COMMAND = {"command": "make test"}


def history(mode: str, *, result: str = "2 failed") -> list[dict[str, Any]]:
    """One brief, one step with thinking, a text and a tool call, and its result with a picture.

    The shapes are those that Hermes 1.0 sends to each kind of provider.
    """
    if mode == CHAT:
        return [
            {"role": "system", "content": SYSTEM},
            {"role": "developer", "content": SYSTEM},
            {"role": "user", "content": "Write the list."},
            {
                "role": "assistant",
                "content": f"<think>{THOUGHT}</think>I run the tests.",
                "reasoning": THOUGHT,
                "reasoning_content": THOUGHT,
                "reasoning_details": [{"type": "reasoning.text", "text": THOUGHT}],
                "tool_calls": [
                    {
                        "id": "c1",
                        "type": "function",
                        "function": {"name": "terminal", "arguments": json.dumps(COMMAND)},
                    }
                ],
            },
            {
                "role": "tool",
                "tool_call_id": "c1",
                "content": [
                    {"type": "text", "text": result, "cache_control": {"type": "ephemeral"}},
                    {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{PICTURE}"}},
                ],
            },
        ]
    if mode == ANTHROPIC:
        source = {"type": "base64", "media_type": "image/png", "data": PICTURE}
        return [
            {"role": "user", "content": "Write the list."},
            {
                "role": "assistant",
                "content": [
                    {"type": "thinking", "thinking": THOUGHT, "signature": THOUGHT},
                    {"type": "redacted_thinking", "data": THOUGHT},
                    {"type": "text", "text": "I run the tests."},
                    {"type": "tool_use", "id": "c1", "name": "terminal", "input": COMMAND},
                ],
            },
            {
                "role": "user",
                "content": [
                    {
                        "type": "tool_result",
                        "tool_use_id": "c1",
                        "content": [{"type": "text", "text": result}, {"type": "image", "source": source}],
                    }
                ],
            },
        ]
    if mode == RESPONSES:
        return [
            {"role": "developer", "content": [{"type": "input_text", "text": SYSTEM}]},
            {"role": "user", "content": [{"type": "input_text", "text": "Write the list."}]},
            {
                "type": "reasoning",
                "id": "rs_1",
                "summary": [{"type": "summary_text", "text": THOUGHT}],
                "encrypted_content": THOUGHT,
            },
            {
                "type": "message",
                "role": "assistant",
                "content": [{"type": "output_text", "text": "I run the tests."}],
            },
            {
                "type": "function_call",
                "call_id": "c1",
                "name": "terminal",
                "arguments": json.dumps(COMMAND),
            },
            {
                "type": "function_call_output",
                "call_id": "c1",
                "output": [
                    {"type": "input_text", "text": result},
                    {"type": "input_image", "image_url": f"data:image/png;base64,{PICTURE}"},
                ],
            },
        ]
    picture = {"format": "png", "source": {"bytes": PICTURE.encode()}}
    return [
        {"role": "user", "content": [{"text": "Write the list."}, {"cachePoint": {"type": "default"}}]},
        {
            "role": "assistant",
            "content": [
                {"reasoningContent": {"reasoningText": {"text": THOUGHT, "signature": THOUGHT}}},
                {"text": "I run the tests."},
                {"toolUse": {"toolUseId": "c1", "name": "terminal", "input": COMMAND}},
            ],
        },
        {
            "role": "user",
            "content": [
                {"toolResult": {"toolUseId": "c1", "content": [{"text": result}, {"image": picture}]}}
            ],
        },
    ]


class TestWhatIsTaken(unittest.TestCase):
    def test_each_format_gives_the_same_history(self) -> None:
        for mode in FORMATS:
            with self.subTest(mode):
                self.assertEqual(
                    history_rows(history(mode), mode),
                    [
                        ("user", "Write the list."),
                        ("assistant", 'I run the tests.\n-> terminal {"command": "make test"}'),
                        ("result", "2 failed\n[image]"),
                    ],
                )

    def test_no_system_prompt_no_thinking_and_no_picture(self) -> None:
        for mode in FORMATS:
            with self.subTest(mode):
                sent = json.dumps(history_rows(history(mode), mode))
                for private in (SYSTEM, THOUGHT, PICTURE):
                    self.assertNotIn(private, sent)

    def test_thinking_inside_a_text_goes_too(self) -> None:
        for text in (
            f"<think>{THOUGHT}</think>Next.",
            f"<Thinking>\n{THOUGHT}\n</Thinking>Next.",
            f"Next.<reasoning>{THOUGHT}",  # cut off by the token limit
            f"{THOUGHT}</think>Next.",  # a template that opens it in the prompt
        ):
            with self.subTest(text):
                rows = history_rows([{"role": "assistant", "content": text}], CHAT)
                self.assertEqual(rows, [("assistant", "Next.")])

    def test_a_picture_inside_a_text_goes_too(self) -> None:
        text = f"before data:image/png;base64,{PICTURE} after"
        self.assertEqual(
            history_rows([{"role": "tool", "content": text}], CHAT), [("result", "before [image] after")]
        )

    def test_what_is_not_known_is_left_out(self) -> None:
        odd = [
            {"role": "assistant", "content": [{"type": "new_kind", "text": "UNKNOWN"}]},
            {"role": "somebody", "content": "UNKNOWN"},
            {"role": "assistant", "content": 3, "tool_calls": "UNKNOWN"},
            "UNKNOWN",
            None,
        ]
        for mode in FORMATS:
            with self.subTest(mode):
                self.assertEqual(history_rows(odd, mode), [])

    def test_a_format_that_is_not_known_has_no_history(self) -> None:
        for mode in ("new_format", "", None, 3):
            self.assertIsNone(history_rows(history(CHAT), mode))
        self.assertIsNone(history_rows("text", CHAT))


class TestHowShort(unittest.TestCase):
    def rows(self, count: int, size: int) -> list[tuple[str, str]]:
        return [("result", f"<{n}>" + "x" * (size - len(f"<{n}>"))) for n in range(count)]

    def test_a_short_history_is_whole(self) -> None:
        self.assertEqual(
            shorten([("user", "Write."), ("assistant", "Yes.")]), "[user] Write.\n\n[assistant] Yes."
        )

    def test_the_brief_and_the_newest_keep_more_than_the_middle(self) -> None:
        lines = shorten(self.rows(40, 100_000)).split("\n\n")
        sent = [len(line.removeprefix("[result] ")) for line in lines]
        self.assertEqual(sent, [30_000] * 2 + [600] * 18 + [8_000] * 20)

    def test_a_cut_text_keeps_its_start_and_its_end(self) -> None:
        rows = [("user", "a"), ("user", "b"), ("result", "START" + "x" * 20_000 + "END")]
        cut = shorten(rows).rsplit("[result] ", 1)[1]
        self.assertTrue(cut.startswith("START") and cut.endswith("END"))
        self.assertIn("left out", cut)

    def test_it_never_passes_the_limit_and_keeps_the_brief_and_the_newest(self) -> None:
        for count, size in ((500, 100_000), (4_000, 600), (22, 100_000)):
            with self.subTest(count=count, size=size):
                sent = shorten(self.rows(count, size))
                self.assertLessEqual(len(sent), TOTAL_CHARS)
                self.assertEqual(TOTAL_CHARS, 240_000)
                self.assertIn("<0>", sent)
                self.assertIn("<1>", sent)
                for n in range(count - 20, count):
                    self.assertIn(f"<{n}>", sent)
        self.assertIn("older steps left out", shorten(self.rows(4_000, 600)))
