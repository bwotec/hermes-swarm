"""The line that tells a working Member that a post calls it: text and place."""

from __future__ import annotations

import copy
import json
import unittest
from typing import Any

from swarm_board.core.call_notice import NoticeLine, notice_text, place_at_end, with_lines

CHAT, ANTHROPIC, RESPONSES = "chat_completions", "anthropic_messages", "codex_responses"
FORMATS = (CHAT, ANTHROPIC, RESPONSES)
LINE = "[swarm-board] Post #7 calls you."
MARK = {"cache_control": {"type": "ephemeral"}}


def step(mode: str, *calls: tuple[str, str], results: bool = True) -> list[dict[str, Any]]:
    """One model reply with these ``(call id, result text)`` tool calls, as the host sends it later."""
    if mode == CHAT:
        ask: list[dict[str, Any]] = [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {"id": c, "type": "function", "function": {"name": "t", "arguments": "{}"}}
                    for c, _ in calls
                ],
            }
        ]
        answers: list[dict[str, Any]] = [
            {"role": "tool", "tool_call_id": c, "content": text} for c, text in calls
        ]
    elif mode == ANTHROPIC:
        uses = [{"type": "tool_use", "id": c, "name": "t", "input": {}} for c, _ in calls]
        ask = [{"role": "assistant", "content": uses}]
        blocks = [{"type": "tool_result", "tool_use_id": c, "content": text} for c, text in calls]
        answers = [{"role": "user", "content": blocks}]
    else:
        ask = [{"type": "function_call", "call_id": c, "name": "t", "arguments": "{}"} for c, _ in calls]
        answers = [{"type": "function_call_output", "call_id": c, "output": text} for c, text in calls]
    return ask + (answers if results else [])


def request(mode: str, *steps: list[dict[str, Any]]) -> dict[str, Any]:
    first = {"role": "user", "content": "Work."}
    items = [copy.deepcopy(item) for one in ([first], *steps) for item in one]
    if mode == RESPONSES:
        return {"model": "m", "instructions": "s", "input": items, "stream": True}
    if mode == ANTHROPIC:
        return {"model": "m", "system": [{"type": "text", "text": "s", **MARK}], "messages": items}
    return {"model": "m", "messages": [{"role": "system", "content": "s"}, *items], "tools": []}


def items_of(req: dict[str, Any]) -> list[dict[str, Any]]:
    found: list[dict[str, Any]] = req["input"] if "input" in req else req["messages"]
    return found


def is_line(item: dict[str, Any], text: str = LINE) -> bool:
    return item.get("role") == "user" and text in json.dumps(item)


def sent(mode: str, req: dict[str, Any], *lines: NoticeLine) -> dict[str, Any]:
    out = with_lines(req, mode, lines)
    assert out is not None
    return out


def line_for(mode: str, req: dict[str, Any], text: str = LINE) -> NoticeLine:
    place = place_at_end(req, mode)
    assert place is not None
    return NoticeLine(place, text)


class TestPlace(unittest.TestCase):
    def test_the_line_is_a_message_of_its_own_after_the_results(self) -> None:
        for mode in FORMATS:
            with self.subTest(mode):
                req = request(mode, step(mode, ("c1", "one"), ("c2", "two")))
                before = copy.deepcopy(req)
                out = sent(mode, req, line_for(mode, req))
                self.assertEqual(items_of(out)[:-1], items_of(before))
                self.assertTrue(is_line(items_of(out)[-1]))
                self.assertEqual(list(out), list(before))
                self.assertEqual(req, before)

    def test_the_line_has_the_shape_of_each_format(self) -> None:
        shapes = {
            CHAT: {"role": "user", "content": LINE},
            ANTHROPIC: {"role": "user", "content": LINE},
            RESPONSES: {"role": "user", "content": [{"type": "input_text", "text": LINE}]},
        }
        for mode, shape in shapes.items():
            req = request(mode, step(mode, ("c1", "one")))
            self.assertEqual(items_of(sent(mode, req, line_for(mode, req)))[-1], shape, mode)

    def test_no_place_without_the_result_of_every_call(self) -> None:
        for mode in FORMATS:
            with self.subTest(mode):
                self.assertIsNone(place_at_end(request(mode), mode))
                self.assertIsNone(place_at_end(request(mode, step(mode, ("c1", "x"), results=False)), mode))
                half = request(mode, step(mode, ("c1", "one"), ("c2", "two")))
                if mode == ANTHROPIC:
                    items_of(half)[-1]["content"].pop()
                else:
                    items_of(half).pop()
                self.assertIsNone(place_at_end(half, mode))

    def test_no_place_after_a_text_of_the_operator(self) -> None:
        for mode in FORMATS:
            with self.subTest(mode):
                req = request(mode, step(mode, ("c1", "one")), [{"role": "user", "content": "Stop."}])
                self.assertIsNone(place_at_end(req, mode))
        merged = request(ANTHROPIC, step(ANTHROPIC, ("c1", "one")))
        items_of(merged)[-1]["content"].append({"type": "text", "text": "Stop."})
        self.assertIsNone(place_at_end(merged, ANTHROPIC))

    def test_a_shape_that_is_not_known_has_no_place(self) -> None:
        good = request(CHAT, step(CHAT, ("c1", "one")))
        strange: list[tuple[Any, Any]] = [
            (good, "bedrock_converse"),
            (good, None),
            (good, ["chat_completions"]),
            (good, RESPONSES),
            (None, CHAT),
            ({}, CHAT),
            ({"messages": "text"}, CHAT),
            ({"messages": []}, CHAT),
            ({"messages": [None, 3, "x"]}, CHAT),
            ({"messages": [{"role": "tool"}]}, CHAT),
            ({"messages": [{"role": "tool", "tool_call_id": "c1", "content": "orphan"}]}, CHAT),
            ({"messages": [{"role": "assistant", "tool_calls": "x"}, {"role": "tool"}]}, CHAT),
            ({"input": [{"type": "function_call_output", "call_id": None}]}, RESPONSES),
        ]
        for req, mode in strange:
            self.assertIsNone(place_at_end(req, mode), (req, mode))


class TestStaying(unittest.TestCase):
    def test_each_later_request_begins_with_the_bytes_of_the_one_before(self) -> None:
        for mode in FORMATS:
            with self.subTest(mode):
                steps = [step(mode, ("c1", "one"))]
                line = line_for(mode, request(mode, *steps))
                before = items_of(sent(mode, request(mode, *steps), line))
                for n in range(2, 6):
                    steps.append(step(mode, (f"c{n}", f"result {n}")))
                    now = items_of(sent(mode, request(mode, *steps), line))
                    self.assertEqual(json.dumps(now[: len(before)]), json.dumps(before))
                    self.assertEqual(sum(map(is_line, now)), 1)
                    before = now

    def test_two_lines_keep_their_two_places(self) -> None:
        for mode in FORMATS:
            with self.subTest(mode):
                one, two = step(mode, ("c1", "one")), step(mode, ("c2", "two"))
                first = line_for(mode, request(mode, one), "first line")
                second = line_for(mode, request(mode, one, two), "second line")
                out = items_of(sent(mode, request(mode, one, two, step(mode, ("c3", "x"))), first, second))
                places = [
                    i for i, item in enumerate(out) if item.get("role") == "user" and "line" in str(item)
                ]
                self.assertEqual(len(places), 2)
                self.assertIn("first line", str(out[places[0]]))
                self.assertIn("second line", str(out[places[1]]))

    def test_a_cache_mark_that_moves_on_does_not_move_the_line(self) -> None:
        marked = request(CHAT, step(CHAT, ("c1", "one")))
        items_of(marked)[-1]["content"] = [{"type": "text", "text": "one", **MARK}]
        line = line_for(CHAT, marked)
        later = request(CHAT, step(CHAT, ("c1", "one")), step(CHAT, ("c2", "two")))
        self.assertTrue(is_line(items_of(sent(CHAT, later, line))[4]))

        marked = request(ANTHROPIC, step(ANTHROPIC, ("c1", "one")))
        items_of(marked)[-1]["content"][-1].update(MARK)
        line = line_for(ANTHROPIC, marked)
        later = request(ANTHROPIC, step(ANTHROPIC, ("c1", "one")), step(ANTHROPIC, ("c2", "two")))
        self.assertTrue(is_line(items_of(sent(ANTHROPIC, later, line))[3]))

    def test_the_marks_and_every_other_item_stay_as_they_were(self) -> None:
        req = request(ANTHROPIC, step(ANTHROPIC, ("c1", "one")))
        items_of(req)[-1]["content"][-1].update(MARK)
        out = sent(ANTHROPIC, req, line_for(ANTHROPIC, req))
        self.assertEqual(json.dumps(items_of(out)[:-1]), json.dumps(items_of(req)))
        self.assertNotIn("cache_control", items_of(out)[-1])
        self.assertEqual(out["system"], req["system"])

    def test_after_a_compaction_the_line_goes_and_does_not_move(self) -> None:
        for mode in FORMATS:
            with self.subTest(mode):
                line = line_for(mode, request(mode, step(mode, ("c1", "one"))))
                self.assertIsNone(with_lines(request(mode, step(mode, ("c9", "nine"))), mode, [line]))

    def test_a_call_id_that_comes_again_does_not_move_the_line(self) -> None:
        """Some servers name the first call of every reply the same."""
        for mode in FORMATS:
            with self.subTest(mode):
                steps = [step(mode, ("call_0", text)) for text in ("one", "same", "same")]
                line = line_for(mode, request(mode, *steps[:2]))
                before = items_of(sent(mode, request(mode, *steps[:2]), line))
                now = items_of(sent(mode, request(mode, *steps), line))
                self.assertEqual(json.dumps(now[: len(before)]), json.dumps(before))
                self.assertEqual(sum(map(is_line, now)), 1)
                self.assertIsNone(with_lines(request(mode, step(mode, ("call_0", "other"))), mode, [line]))

    def test_never_between_a_call_and_its_result(self) -> None:
        """Another format can put the same results in another order."""
        for mode in (CHAT, RESPONSES):
            with self.subTest(mode):
                line = line_for(mode, request(mode, step(mode, ("c1", "one"))))
                both = request(mode, step(mode, ("c1", "one"), ("c2", "two")))
                self.assertIsNone(with_lines(both, mode, [line]))

    def test_the_line_stays_valid_in_another_format(self) -> None:
        for one in FORMATS:
            line = line_for(one, request(one, step(one, ("c1", "one"))))
            for other in FORMATS:
                out = items_of(sent(other, request(other, step(other, ("c1", "one"))), line))
                self.assertTrue(is_line(out[-1]), (one, other))


class TestText(unittest.TestCase):
    def test_it_says_how_many_posts_which_and_who_speaks(self) -> None:
        self.assertEqual(
            notice_text([12]),
            "[swarm-board] Post #12 calls you. Read it with swarm_read before you deliver. "
            "This is an automatic line of the plugin, not a message from the operator.",
        )
        self.assertEqual(
            notice_text([12, 15]),
            "[swarm-board] 2 posts call you: #12, #15. Read them with swarm_read before you deliver. "
            "This is an automatic line of the plugin, not a message from the operator.",
        )

    def test_many_posts_keep_it_short(self) -> None:
        text = notice_text(range(100, 140))
        self.assertIn("40 posts call you: #100, #101, #102, #103, #104 and 35 more.", text)
        self.assertLess(len(text), 240)


if __name__ == "__main__":
    unittest.main()
