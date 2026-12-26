"""What the Lead may put in a Decision and what the operator may put in an Answer."""

from __future__ import annotations

import unittest
from collections.abc import Mapping
from typing import Any

from swarm_board.core.decisions import AnswerItem, validate_answers, validate_decision
from swarm_board.core.models import ValidationError


def options(count: int) -> list[dict[str, str]]:
    return [
        {"key": key, "label": f"Option {key}", "consequence": f"What {key} costs"}
        for key in "ABCDEFG"[:count]
    ]


def fields(**overrides: Any) -> dict[str, Any]:
    return {
        "title": "Which store?",
        "summary": "Pick where the data lives.",
        "recommendation": {"option": "B", "why": "It is already installed."},
        "options": options(2),
        **overrides,
    }


class TestDecisionFields(unittest.TestCase):
    def refused(self, naming: str, given: Mapping[str, Any]) -> None:
        with self.subTest(naming=naming), self.assertRaises(ValidationError) as raised:
            validate_decision(given)
        self.assertIn(naming, str(raised.exception))

    def test_every_field_is_accepted_at_its_limit(self) -> None:
        full = fields(
            title="t" * 120,
            summary="s" * 600,
            recommendation={"option": "E", "why": "w" * 400},
            options=[{"key": k, "label": "l" * 80, "consequence": "c" * 300} for k in "ABCDE"],
            blocks="b" * 200,
            guard={"kind": "install", "note": "n" * 200},
            details="é" * (32 * 1024),
            evidence=[
                {"kind": "link", "ref": "https://example.invalid/a", "caption": "c" * 120},
                {"kind": "post", "ref": 7, "caption": "c" * 120},
                {"kind": "post", "ref": 8},
                {"kind": "link", "ref": "https://example.invalid"},
            ],
        )
        body = validate_decision(full)
        self.assertEqual((len(body.title), len(body.summary), len(body.options)), (120, 600, 5))
        self.assertEqual(body.details, "é" * (32 * 1024))
        self.assertEqual([e.ref for e in body.evidence][1:3], [7, 8])

    def test_optional_fields_default_to_absent(self) -> None:
        body = validate_decision(fields())
        self.assertEqual((body.details, body.evidence, body.guard, body.blocks), (None, (), None, None))

    def test_each_field_over_its_limit_is_refused_by_name(self) -> None:
        link = {"kind": "link", "ref": "https://example.invalid/a"}
        cases: list[tuple[str, dict[str, Any]]] = [
            ("title", fields(title="t" * 121)),
            ("summary", fields(summary="s" * 601)),
            ("recommendation.why", fields(recommendation={"option": "A", "why": "w" * 401})),
            ("options", fields(options=options(1), recommendation={"option": "A", "why": "w"})),
            ("options", fields(options=options(6))),
            ("options[1].label", fields(options=[options(2)[0], {**options(2)[1], "label": "l" * 81}])),
            (
                "options[0].consequence",
                fields(options=[{**options(2)[0], "consequence": "c" * 301}, options(2)[1]]),
            ),
            ("blocks", fields(blocks="b" * 201)),
            ("guard.note", fields(guard={"kind": "config", "note": "n" * 201})),
            ("details", fields(details="é" * (32 * 1024) + "x")),
            ("evidence", fields(evidence=[link] * 5)),
            ("evidence[0].caption", fields(evidence=[{**link, "caption": "c" * 121}])),
            ("evidence[0].ref", fields(evidence=[{**link, "ref": "https://e.invalid/" + "p" * 2048}])),
        ]
        for naming, given in cases:
            self.refused(naming, given)

    def test_each_unknown_key_is_refused_by_name(self) -> None:
        self.refused("author", fields(author="impl-1"))
        self.refused(
            "recommendation.reason", fields(recommendation={"option": "A", "why": "w", "reason": "r"})
        )
        self.refused("options[0].cost", fields(options=[{**options(2)[0], "cost": "1"}, options(2)[1]]))
        self.refused("guard.level", fields(guard={"kind": "config", "note": "n", "level": 1}))
        self.refused(
            "evidence[0].size",
            fields(evidence=[{"kind": "link", "ref": "https://example.invalid", "size": 1}]),
        )

    def test_malformed_values_are_refused_by_name(self) -> None:
        self.refused("title", fields(title="   "))
        self.refused("title", fields(title="two\nlines"))
        self.refused("title", fields(title="two\u2028lines"))
        self.refused("title", fields(title="lone \ud800 surrogate"))
        self.refused("summary", {k: v for k, v in fields().items() if k != "summary"})
        self.refused("recommendation", fields(recommendation="B"))
        self.refused("recommendation.option", fields(recommendation={"option": "C", "why": "w"}))
        self.refused("options[1].key", fields(options=[options(2)[0], {**options(2)[1], "key": "C"}]))
        self.refused("options", fields(options="AB"))
        self.refused("details", fields(details=7))
        self.refused("guard.kind", fields(guard={"kind": "deploy", "note": "n"}))
        self.refused("guard.kind", fields(guard={"kind": ["install"], "note": "n"}))
        for bad in (
            {"kind": "image", "ref": "shot.png"},
            {"kind": "link", "ref": "http://example.invalid"},
            {"kind": "link", "ref": "https://"},
            {"kind": "link", "ref": "https://example.invalid/a b"},
            {"kind": "post", "ref": "7"},
            {"kind": "post", "ref": True},
            {"kind": "post", "ref": 0},
            {"kind": "post", "ref": 2**63},
        ):
            self.refused("evidence[0]", fields(evidence=[bad]))


class TestAnswerItems(unittest.TestCase):
    def refused(self, naming: str, batch: Any, items: Any) -> None:
        with self.subTest(naming=naming, batch=batch), self.assertRaises(ValidationError) as raised:
            validate_answers(batch, items)
        self.assertIn(naming, str(raised.exception))

    def test_a_blank_note_is_no_note(self) -> None:
        clean = validate_answers(
            "b1", [AnswerItem(1, 1, "A", "  "), AnswerItem(2, 1, "other", " but smaller ")]
        )
        self.assertEqual([item.note for item in clean], [None, "but smaller"])

    def test_malformed_sends_are_refused_by_name(self) -> None:
        good = AnswerItem(1, 1, "A", None)
        self.refused("batch", "", [good])
        self.refused("batch", 7, [good])
        self.refused("batch", "b" * 101, [good])
        self.refused("items", "b1", [])
        self.refused("items", "b1", [AnswerItem(n, 1, "A", None) for n in range(1, 52)])
        self.refused("items[0]", "b1", [{"n": 1, "rev": 1, "choice": "A"}])
        self.refused("items[0].n", "b1", [AnswerItem(0, 1, "A", None)])
        self.refused("items[0].n", "b1", [AnswerItem(2**63, 1, "A", None)])
        self.refused("items[0].rev", "b1", [AnswerItem(1, True, "A", None)])
        self.refused("items[0].choice", "b1", [AnswerItem(1, 1, "F", None)])
        self.refused("items[0].choice", "b1", [AnswerItem(1, 1, ["A"], None)])  # type: ignore[arg-type]
        self.refused("items[1].n", "b1", [good, AnswerItem(1, 1, "B", None)])
        self.refused("items[0].note", "b1", [AnswerItem(1, 1, "A", "n" * 4_001)])
        self.refused("items[0].note", "b1", [AnswerItem(1, 1, "other", " ")])


if __name__ == "__main__":
    unittest.main()
