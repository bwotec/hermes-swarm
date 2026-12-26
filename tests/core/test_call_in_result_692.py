"""The line at the end of the last tool result, for the routes where its own message costs the cache (692)."""

from __future__ import annotations

import copy
import json
import unittest
from typing import Any

from swarm_board.core.call_notice import NoticeLine, goes_in_result, notice_text, place_at_end, with_lines
from tests.core.test_call_notice_692 import (
    ANTHROPIC,
    CHAT,
    FORMATS,
    LINE,
    MARK,
    RESPONSES,
    items_of,
    request,
    step,
)


def block(mode: str, text: str) -> dict[str, Any]:
    return {"type": "input_text" if mode == RESPONSES else "text", "text": text}


def result_of(req: dict[str, Any], mode: str, at: int = -1) -> dict[str, Any]:
    """The tool result in one item: the item itself, or its last block in the Anthropic format."""
    item = items_of(req)[at]
    found: dict[str, Any] = item["content"][-1] if mode == ANTHROPIC else item
    return found


def field(mode: str) -> str:
    return "output" if mode == RESPONSES else "content"


def line_in(mode: str, req: dict[str, Any]) -> NoticeLine:
    place = place_at_end(req, mode, in_result=True)
    assert place is not None
    return NoticeLine(place, LINE, in_result=True)


def sent(mode: str, req: dict[str, Any], *lines: NoticeLine) -> dict[str, Any]:
    out = with_lines(req, mode, lines)
    assert out is not None
    return out


class TestInResult(unittest.TestCase):
    def test_the_result_stays_a_block_of_its_own_before_the_line(self) -> None:
        as_json = json.dumps({"ok": True, "rows": [1, 2]})
        for mode in FORMATS:
            with self.subTest(mode):
                req = request(mode, step(mode, ("c1", "one"), ("c2", as_json)))
                before = copy.deepcopy(req)
                out = sent(mode, req, line_in(mode, req))
                self.assertEqual(req, before)
                self.assertEqual(len(items_of(out)), len(items_of(req)))
                self.assertEqual(result_of(out, mode)[field(mode)], [block(mode, as_json), block(mode, LINE)])
                result_of(out, mode)[field(mode)] = as_json
                self.assertEqual(json.dumps(out), json.dumps(req))

    def test_a_list_an_error_and_a_cache_mark_stay_as_they_were(self) -> None:
        image = {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "AA=="}}
        req = request(ANTHROPIC, step(ANTHROPIC, ("c1", "x")))
        result = result_of(req, ANTHROPIC)
        result.update(is_error=True, content=[{"type": "text", "text": "seen"}, image], **MARK)
        out = result_of(sent(ANTHROPIC, req, line_in(ANTHROPIC, req)), ANTHROPIC)
        self.assertEqual(out, {**result, "content": [*result["content"], block(ANTHROPIC, LINE)]})

    def test_no_place_in_a_result_without_text(self) -> None:
        for content in (
            "",
            " \n",
            [],
            None,
            [{"type": "image", "source": {}}],
            [{"type": "text", "text": ""}],
        ):
            for mode in FORMATS:
                req = request(mode, step(mode, ("c1", "x")))
                result_of(req, mode)[field(mode)] = content
                self.assertIsNone(place_at_end(req, mode, in_result=True), (mode, content))

    def test_each_later_request_begins_with_the_bytes_of_the_one_before(self) -> None:
        for mode in FORMATS:
            with self.subTest(mode):
                steps = [step(mode, ("c1", "one"))]
                line = line_in(mode, request(mode, *steps))
                before = items_of(sent(mode, request(mode, *steps), line))
                for n in range(2, 5):
                    steps.append(step(mode, (f"c{n}", f"result {n}")))
                    now = items_of(sent(mode, request(mode, *steps), line))
                    self.assertEqual(json.dumps(now[: len(before)]), json.dumps(before))
                    before = now

    def test_the_bytes_stay_when_the_host_wrapped_the_result_for_a_cache_mark(self) -> None:
        marked = request(CHAT, step(CHAT, ("c1", "one")))
        items_of(marked)[-1]["content"] = [{"type": "text", "text": "one", **MARK}]
        line = line_in(CHAT, marked)
        first = result_of(sent(CHAT, marked, line), CHAT)["content"]
        later = request(CHAT, step(CHAT, ("c1", "one")), step(CHAT, ("c2", "two")))
        second = items_of(sent(CHAT, later, line))[3]["content"]
        self.assertEqual([p["text"] for p in first], [p["text"] for p in second])

    def test_it_goes_after_a_compaction_and_stays_valid_in_another_format(self) -> None:
        for one in FORMATS:
            line = line_in(one, request(one, step(one, ("c1", "one"))))
            self.assertIsNone(with_lines(request(one, step(one, ("c9", "nine"))), one, [line]))
            for other in FORMATS:
                out = sent(other, request(other, step(other, ("c1", "one"))), line)
                self.assertEqual(result_of(out, other)[field(other)][-1], block(other, LINE), (one, other))

    def test_a_place_with_a_line_is_taken_in_both_forms(self) -> None:
        for mode in FORMATS:
            req = request(mode, step(mode, ("c1", "one")))
            line = line_in(mode, req)
            for in_result in (True, False):
                self.assertIsNone(place_at_end(req, mode, in_result=in_result, lines=[line]), mode)


class TestWhere(unittest.TestCase):
    def test_every_claude_model_and_the_anthropic_format(self) -> None:
        inside: tuple[tuple[Any, Any, Any], ...] = (
            (ANTHROPIC, "kimi-k3", "moonshot"),
            (ANTHROPIC, "claude-opus-5-6", "anthropic"),
            (CHAT, "claude-opus-5-6[1m]", "claude-subscription-directsdk-experimental"),
            (CHAT, "opus", "claude-subscription-directsdk-experimental"),
            (CHAT, "anthropic/Claude-Sonnet-5.6", "openrouter"),
        )
        outside: tuple[tuple[Any, Any, Any], ...] = (
            (RESPONSES, "gpt-6-luna", "openai-codex"),
            (CHAT, "gemini-4-flash", "gemini"),
            (CHAT, None, None),
        )
        for case in inside:
            self.assertTrue(goes_in_result(*case), case)
        for case in outside:
            self.assertFalse(goes_in_result(*case), case)

    def test_the_text_says_that_it_is_not_the_tool(self) -> None:
        text = notice_text([12], in_result=True)
        self.assertTrue(text.startswith("[swarm-board] Post #12 calls you."))
        self.assertIn("not part of the tool result and not a message from the operator", text)


if __name__ == "__main__":
    unittest.main()
