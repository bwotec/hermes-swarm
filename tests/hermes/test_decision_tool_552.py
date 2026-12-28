"""swarm_admin ask, withdraw and status: how a Lead files Decisions and reads the Answers."""

from __future__ import annotations

import os
import signal
import unittest
from collections.abc import Callable
from functools import partial
from pathlib import Path
from typing import Any

from swarm_board.core.decisions import MAX_DETAILS_BYTES, AnswerItem, DecisionRecord
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase


def fields(**overrides: Any) -> dict[str, Any]:
    return {
        "title": "Which store?",
        "summary": "The cache needs a home.",
        "options": [
            {"key": "A", "label": "Files", "consequence": "Simple, slower."},
            {"key": "B", "label": "SQLite", "consequence": "One more table."},
        ],
        "recommendation": {"option": "B", "why": "It is already open."},
        **overrides,
    }


class DecisionToolCase(HookTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.sid = self.start_swarm()
        self.ctx.attachment_host(self, self.root)

    def admin(self, action: str, **decision: Any) -> dict[str, Any]:
        args: dict[str, Any] = {"action": action}
        if decision:
            args["decision"] = decision
        return self.ctx.call_as_lead("swarm_admin", args, session_id=LEAD, conversation_id=LEAD_CONV)

    def ask(self, **overrides: Any) -> dict[str, Any]:
        result = self.admin("ask", **fields(**overrides))
        self.assertTrue(result["ok"], result)
        return result

    def answer(self, *items: AnswerItem, batch: str = "send-1") -> int:
        seq = self.core().answer_decisions(self.sid, batch, items).answer_seq
        assert seq is not None
        return seq

    def stored(self) -> tuple[DecisionRecord, ...]:
        return self.core().list_decisions(self.sid)

    def details(self, n: int = 1) -> str | None:
        return self.core().decision_details(self.sid, n)

    def assert_refused(self, naming: str, call: Callable[[], dict[str, Any]]) -> dict[str, Any]:
        before = self.dump()
        result = call()
        self.assertFalse(result["ok"], result)
        self.assertIn(naming, result["message"])
        self.assertEqual(self.dump(), before)
        return result


class TestAskAndWithdraw(DecisionToolCase):
    def test_ask_files_a_decision_and_returns_only_its_reference(self) -> None:
        result = self.ask(details="# Long", blocks="the release")
        (decision,) = self.stored()
        self.assertEqual(result, {"ok": True, "decision": "D1", "seq": decision.ask_seq, "rev": 1})
        self.assertEqual(
            (decision.title, decision.blocks, decision.status), ("Which store?", "the release", "open")
        )
        self.assertEqual(self.details(), "# Long")

    def test_ask_with_an_id_revises_only_the_named_fields(self) -> None:
        asked = self.ask(details="# Long", blocks="the release")
        revised = self.admin("ask", id="D1", title="Which cache?", blocks=None)
        self.assertEqual(revised, {"ok": True, "decision": "D1", "seq": asked["seq"], "rev": 2})
        (decision,) = self.stored()
        self.assertEqual((decision.title, decision.blocks, decision.rev), ("Which cache?", None, 2))
        self.assertEqual(self.details(), "# Long")

    def test_a_null_id_asks_a_new_decision(self) -> None:
        self.ask()
        self.assertEqual(self.ask(id=None, details_path=None)["decision"], "D2")

    def test_withdraw_closes_an_open_decision_with_its_reason(self) -> None:
        self.ask()
        self.assertEqual(
            self.admin("withdraw", id="D1", reason="settled in chat"),
            {"ok": True, "decision": "D1", "status": "withdrawn"},
        )
        (decision,) = self.stored()
        self.assertEqual((decision.status, decision.withdraw_reason), ("withdrawn", "settled in chat"))

    def test_a_refusal_names_the_field_and_writes_nothing(self) -> None:
        self.ask()
        for naming, call in (
            ("decision", lambda: self.admin("ask")),
            ("decision", lambda: self.admin("withdraw")),
            ("title", lambda: self.admin("ask", **fields(title="t" * 121))),
            ("options", lambda: self.admin("ask", id="D1", options=[])),
            ("id must be", lambda: self.admin("ask", id="3", title="x")),
            ("id must be", lambda: self.admin("ask", id=1, title="x")),
            ("id must be", lambda: self.admin("ask", id="D0", title="x")),
            ("id must be", lambda: self.admin("ask", id="D" + "9" * 30, title="x")),
            ("D7", lambda: self.admin("ask", id="D7", title="x")),
            ("id must be", lambda: self.admin("withdraw", reason="no id")),
            ("reason", lambda: self.admin("withdraw", id="D1")),
            ("reason", lambda: self.admin("withdraw", id="D1", reason="r" * 201)),
            ("title", lambda: self.admin("withdraw", id="D1", reason="r", title="x")),
        ):
            with self.subTest(naming=naming):
                self.assert_refused(naming, call)

    def test_an_answered_decision_can_be_neither_revised_nor_withdrawn(self) -> None:
        self.ask()
        self.answer(AnswerItem(1, 1, "A"))
        for call in (
            lambda: self.admin("ask", id="D1", title="x"),
            lambda: self.admin("withdraw", id="D1", reason="late"),
        ):
            self.assertEqual(self.assert_refused("D1", call)["error"], "conflict")

    def test_a_member_is_refused_and_an_author_field_is_refused(self) -> None:
        self.ask()
        self.spawn("sa-0-impl", "child-impl", goal=f"[swarm:{self.sid} member:impl-1] Work.")
        for action, decision in (("ask", fields()), ("withdraw", {"id": "D1", "reason": "mine"})):
            refused = self.assert_refused(
                "restricted to the Lead",
                partial(
                    self.ctx.call_as_child,
                    "swarm_admin",
                    {"action": action, "decision": decision},
                    session_id="child-impl",
                    conversation_id=LEAD_CONV,
                    task_id="sa-0-impl",
                ),
            )
            self.assertEqual(refused["error"], "forbidden")
        self.assert_refused("author", lambda: self.admin("ask", **fields(author="operator")))
        self.assert_refused("author", lambda: self.admin("withdraw", id="D1", reason="r", author="operator"))
        self.assert_refused(
            "author",
            lambda: self.ctx.call_as_lead(
                "swarm_admin", {"action": "ask", "author": "x", "decision": fields()}, session_id=LEAD
            ),
        )

    def test_the_schema_offers_both_actions_and_every_field(self) -> None:
        properties = self.ctx.tools["swarm_admin"].schema["parameters"]["properties"]
        self.assertLessEqual({"ask", "withdraw"}, set(properties["action"]["enum"]))
        self.ask()
        self.ask(
            evidence=[{"kind": "link", "ref": "https://example.invalid/a"}, {"kind": "post", "ref": 1}],
            guard={"kind": "install", "note": "adds a package"},
        )
        accepted = {"title", "summary", "options", "recommendation", "evidence", "guard", "blocks", "subject"}
        self.assertEqual(
            set(properties["decision"]["properties"]),
            accepted | {"id", "details", "details_path", "images", "reason", "check"},
        )


class TestDetailsPath(DecisionToolCase):
    def file(self, content: bytes, name: str = "details.md") -> Path:
        path = self.root / name
        path.write_bytes(content)
        return path

    def test_the_text_is_copied_when_the_decision_is_asked_or_revised(self) -> None:
        path = self.file("# Opções\n\ntexto".encode())
        result = self.ask(details_path=str(path))
        self.assertEqual(set(result), {"ok", "decision", "seq", "rev"})
        path.write_text("changed later", encoding="utf-8")
        self.assertEqual(self.details(), "# Opções\n\ntexto")
        self.assertTrue(self.admin("ask", id="D1", details_path=str(path))["ok"])
        path.unlink()
        self.assertEqual(self.details(), "changed later")

    def test_the_limit_counts_bytes_and_is_inclusive(self) -> None:
        self.ask(details_path=str(self.file(b"x" * MAX_DETAILS_BYTES)))
        self.assertEqual(len(self.details() or ""), MAX_DETAILS_BYTES)
        over = self.file(("é" * (MAX_DETAILS_BYTES // 2) + "x").encode(), "over.md")
        self.assert_refused("details_path", lambda: self.admin("ask", **fields(details_path=str(over))))

    def test_an_unusable_path_is_refused_with_nothing_written(self) -> None:
        good = self.file(b"text")
        os.mkfifo(self.root / "pipe")
        os.symlink(self.root / "pipe", self.root / "pipe-link")
        for label, value in (
            ("relative", "details.md"),
            ("home", "~/details.md"),
            ("missing", str(self.root / "missing.md")),
            ("directory", str(self.root)),
            ("fifo", str(self.root / "pipe")),
            ("link to a fifo", str(self.root / "pipe-link")),
            ("device", "/dev/zero"),
            ("not UTF-8", str(self.file(b"\xff\xfe\x00", "latin.md"))),
            ("null byte", f"{good}\x00"),
            ("not a string", 7),
            ("blank", " "),
        ):
            with self.subTest(label), _no_hang():
                refused = self.assert_refused(
                    "details_path", partial(self.admin, "ask", **fields(details_path=value))
                )
                self.assertEqual(refused["error"], "validation_error")

    def test_details_and_details_path_together_are_refused(self) -> None:
        path = str(self.file(b"text"))
        self.assert_refused(
            "details and details_path", lambda: self.admin("ask", **fields(details="x", details_path=path))
        )
        self.ask()
        self.assert_refused(
            "details and details_path", lambda: self.admin("ask", id="D1", details="", details_path=path)
        )


class TestStatus(DecisionToolCase):
    def decisions(self) -> list[dict[str, Any]]:
        full = {"action": "status", "detail": "full"}
        status = self.ctx.call_as_lead("swarm_admin", full, session_id=LEAD, conversation_id=LEAD_CONV)
        self.assertTrue(status["ok"], status)
        decisions: list[dict[str, Any]] = status["decisions"]
        return decisions

    def test_status_lists_each_decision_by_state_with_the_full_note(self) -> None:
        self.assertEqual(self.decisions(), [])
        for title in ("One?", "Two?", "Three?", "Four?"):
            self.ask(title=title)
        self.admin("ask", id="D1", title="One again?")
        note = "ç" * 499 + "!"
        seq = self.answer(AnswerItem(2, 1, "B", note), AnswerItem(3, 1, "other", "neither"))
        self.admin("withdraw", id="D4", reason="settled")
        answered = {"status": "answered", "answer_seq": seq, "lead_read": False}
        self.assertEqual(
            self.decisions(),
            [
                {"id": "D1", "status": "open", "title": "One again?", "rev": 2},
                {"id": "D2", "title": "Two?", "choice": "B", "label": "SQLite", "note": note, **answered},
                {
                    "id": "D3",
                    "title": "Three?",
                    "choice": "other",
                    "label": None,
                    "note": "neither",
                    **answered,
                },
                {
                    "id": "D4",
                    "status": "withdrawn",
                    "title": "Four?",
                    "choice": None,
                    "label": None,
                    "note": None,
                    "answer_seq": None,
                    "lead_read": False,
                },
            ],
        )

    def test_lead_read_follows_the_cursor_and_not_the_status_call(self) -> None:
        self.ask()
        seq = self.answer(AnswerItem(1, 1, "A"))
        self.decisions()
        self.assertFalse(self.decisions()[0]["lead_read"])
        read = self.ctx.call_as_lead("swarm_read", {}, session_id=LEAD, conversation_id=LEAD_CONV)
        self.assertEqual(read["cursor_after"], seq)
        self.assertTrue(self.decisions()[0]["lead_read"])

    def test_a_member_status_read_carries_no_decision_and_no_note(self) -> None:
        self.ask()
        self.answer(AnswerItem(1, 1, "A", "private to the Lead"))
        self.spawn("sa-0-impl", "child-impl", goal=f"[swarm:{self.sid} member:impl-1] Work.")
        read = self.ctx.call_as_child(
            "swarm_read",
            {"status": True},
            session_id="child-impl",
            conversation_id=LEAD_CONV,
            task_id="sa-0-impl",
        )
        self.assertIn("roster", read["status"])
        self.assertNotIn("decisions", read["status"])
        self.assertNotIn("private to the Lead", self.ctx.last_raw)


class _no_hang:
    """Fail a call that blocks on a FIFO or a device instead of hanging the suite."""

    def __enter__(self) -> None:
        def expired(_signum: int, _frame: object) -> None:
            raise AssertionError("the call blocked on the file")

        self.previous = signal.signal(signal.SIGALRM, expired)
        signal.alarm(5)

    def __exit__(self, *_exc: object) -> None:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, self.previous)


if __name__ == "__main__":
    unittest.main()
