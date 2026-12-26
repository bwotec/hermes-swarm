"""A long text of the operator on a Decision: what is accepted, and that the Lead can read all of it."""

from __future__ import annotations

import json
import unittest
from typing import Any

from swarm_board.api.handlers import ApiContext, ApiResponse, dispatch
from swarm_board.core.decisions import AnswerItem, ContextItem
from tests.hermes.test_decision_tool_552 import DecisionToolCase
from tests.hermes.test_hooks import LEAD, LEAD_CONV

LONGEST = 4_000


def dictated(n: int, unit: str = "então, ") -> str:
    """A text of the longest length that differs from the one of every other `n`."""
    start, end = f"Início da D{n}: ", f" fim da D{n}."
    return start + (unit * LONGEST)[: LONGEST - len(start) - len(end)] + end


class LongNoteCase(DecisionToolCase):
    def lead(self, tool: str, **args: Any) -> dict[str, Any]:
        result = self.ctx.call_as_lead(tool, args, session_id=LEAD, conversation_id=LEAD_CONV)
        self.assertTrue(result["ok"], result)
        return result

    def page(self, tool: str, **args: Any) -> dict[str, Any]:
        """One page of the status, never longer than one answer of its tool."""
        result = self.lead(tool, **args)
        raw = self.ctx.last_raw
        if tool == "swarm_read":
            self.assertLessEqual(len(raw), 8_000)
            status: dict[str, Any] = result["status"]
            return status
        self.assertLessEqual(len(raw.encode()), 12_000)
        return result

    def pages(self, tool: str = "swarm_admin", **form: Any) -> list[dict[str, Any]]:
        pages = [self.page(tool, action="status", **form)]
        while "next" in pages[-1]:
            self.assertLess(len(pages), 60, "the pages never end")
            pages.append(self.page(tool, **pages[-1]["next"]))
        return pages

    def notes(self, pages: list[dict[str, Any]]) -> dict[str, str]:
        """The note of each Decision, put together only by what the pages say about their parts."""
        notes: dict[str, str] = {}
        for page in pages:
            for row in page["decisions"]:
                note, part = row.get("context", row).get("note"), row.get("note_part")
                if note is None:
                    continue
                self.assertEqual(part["offset"] if part else 0, len(notes.get(row["id"], "")), row["id"])
                notes[row["id"]] = notes.get(row["id"], "") + note
                if part and part["next_offset"] is not None:
                    self.assertEqual(part["next_offset"], len(notes[row["id"]]))
                    self.assertIn("next", page, "a page that stops inside a note names the next call")
                elif part:
                    self.assertEqual(part["total_chars"], len(notes[row["id"]]))
        return notes


class TestTheLongestText(LongNoteCase):
    def api(self, method: str, path: str, body: Any = None) -> ApiResponse:
        ctx = ApiContext(db_path=self.ctx.db_path, config_reader=lambda: {}, clock=self.ctx.clock)
        return dispatch(ctx, method, f"/swarms/{self.sid}/decisions{path}", {}, json.dumps(body).encode())

    def test_every_text_takes_4000_characters_and_the_list_says_so(self) -> None:
        texts: tuple[dict[str, Any], ...] = (
            {"choice": "A"},
            {"choice": "other"},
            {"choice": "discard"},
            {"choice": "context", "wants": ["question"]},
            {"choice": "context", "wants": ["options"]},
        )
        for n, item in enumerate(texts, start=1):
            with self.subTest(item=item):
                self.ask()
                text = "é" * LONGEST
                send = {"batch": f"b{n}", "items": [{"n": n, "rev": 1, **item, "note": f"{text}é"}]}
                refused = self.api("POST", "/answers", send)
                self.assertEqual(refused.status, 400)
                self.assertIn("note exceeds 4000 characters (4001)", refused.body["error"]["message"])
                send["items"] = [{"n": n, "rev": 1, **item, "note": f" {text}\n"}]
                self.assertEqual(self.api("POST", "/answers", send).status, 200, "blanks around do not count")
                row = self.api("GET", "").body["decisions"][-1]
                self.assertEqual((row.get("context") or row["answer"])["note"], text)
        self.assertEqual(self.api("GET", "").body["note_max_chars"], LONGEST)

    def test_the_board_says_only_that_there_is_a_note(self) -> None:
        self.ask()
        self.ask()
        self.answer(AnswerItem(1, 1, "B", dictated(1)))
        self.core().request_context(self.sid, "ask", ContextItem(2, 1, ("question",), dictated(2)))
        posts = [post.text for post in self.core().read_messages(self.sid, reader="impl-1").messages]
        self.assertIn("[answer] D1 → B (recommended) (note)", posts)
        self.assertIn("[context] D2: question (note)", posts)
        self.assertNotIn("Início", "".join(posts))


class TestTheLeadReadsAllOfIt(LongNoteCase):
    def answered(self, count: int, unit: str) -> dict[str, str]:
        for _ in range(count):
            self.ask()
        texts = {n: dictated(n, unit) for n in range(1, count + 1)}
        self.answer(*(AnswerItem(n, 1, "other", text) for n, text in texts.items()))
        return {f"D{n}": text for n, text in texts.items()}

    def test_ten_long_notes_of_one_send(self) -> None:
        texts = self.answered(10, "então, ")
        for tool in ("swarm_admin", "swarm_read"):
            for detail in ("short", "full"):
                with self.subTest(tool=tool, detail=detail):
                    self.assertEqual(self.notes(self.pages(tool, detail=detail)), texts)

    def test_notes_that_do_not_fit_on_a_page_of_their_own_come_in_parts(self) -> None:
        texts = self.answered(3, "🐜\n")
        for tool in ("swarm_admin", "swarm_read"):
            for detail in ("short", "full"):
                with self.subTest(tool=tool, detail=detail):
                    pages = self.pages(tool, detail=detail)
                    self.assertEqual(self.notes(pages), texts)
                    rows = [row for page in pages for row in page["decisions"]]
                    self.assertGreater(len(rows), 3)
                    self.assertTrue(all("note_part" in row for row in rows))
                    self.assertEqual({row["choice"] for row in rows}, {"other"}, "every part says of what")

    def test_a_note_that_fits_has_no_parts(self) -> None:
        self.answered(1, "então, ")
        (page,) = self.pages()
        self.assertNotIn("note_part", page["decisions"][0])

    def test_a_long_request_for_context_comes_whole_too(self) -> None:
        self.ask()
        self.ask()
        text = dictated(1, "🐜\n")
        self.core().request_context(self.sid, "ask", ContextItem(1, 1, ("question", "video"), text))
        for tool in ("swarm_admin", "swarm_read"):
            with self.subTest(tool=tool):
                pages = self.pages(tool)
                self.assertEqual(self.notes(pages), {"D1": text})
                rows = [row for page in pages for row in page["decisions"]]
                self.assertEqual(rows[-1]["id"], "D2", "the rows after it follow")
                self.assertEqual(rows[1]["context"]["wants"], ["question", "video"])

    def test_the_rest_can_be_read_after_the_lead_went_on(self) -> None:
        texts = self.answered(1, "🐜\n")
        first = self.page("swarm_admin", action="status")
        self.lead("swarm_read")
        self.lead("swarm_post", text="Going on with it.")
        self.assertEqual(self.pages()[0]["decisions"], [], "settled, so the short form only counts it")
        rest = [first]
        while "next" in rest[-1]:
            rest.append(self.page("swarm_admin", **rest[-1]["next"]))
        self.assertEqual(self.notes(rest), texts)

    def test_a_place_that_no_page_gave_is_refused(self) -> None:
        self.answered(1, "então, ")
        self.ask()
        for after in ("D1@4000", "D1@99999999999999999999", "D1@0", "D1@-1", "D1@", "D2@1", "D9@1"):
            with self.subTest(after=after):
                result = self.ctx.call_as_lead(
                    "swarm_admin",
                    {"action": "status", "after": after},
                    session_id=LEAD,
                    conversation_id=LEAD_CONV,
                )
                self.assertEqual((result["ok"], result.get("error")), (False, "validation_error"))


if __name__ == "__main__":
    unittest.main()
