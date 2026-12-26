"""A revision that changes any ordinary field is never taken for a classification."""

from __future__ import annotations

import dataclasses
from typing import Any

from swarm_board.core.decisions import DecisionBody

from .test_decision_images_556 import png
from .test_decision_subjects_573 import SubjectCase
from .test_decisions_551 import fields

SORTING = {"subject": "Tests", "blocks": ["D4"]}


class TestOrdinaryRevision(SubjectCase):
    def test_any_ordinary_field_raises_the_revision_and_posts_with_or_without_a_classification(self) -> None:
        ordinary: dict[str, Any] = {
            "title": "Which cache?",
            "summary": "Pick where the cache lives.",
            "recommendation": {"option": "A", "why": "It is simpler."},
            "options": [{**option, "label": "Changed"} for option in fields()["options"]],
            "details": "# New",
            "images": [{"data": png(), "caption": "The screen"}],
            "guard": {"kind": "install", "note": "adds a package"},
            "evidence": [{"kind": "post", "ref": 1, "caption": "the request"}],
        }
        known = {field.name for field in dataclasses.fields(DecisionBody)}
        self.assertEqual(known, {*ordinary, *SORTING}, "a new field needs a case here")
        for name, value in ordinary.items():
            for beside in ({}, SORTING):
                with self.subTest(field=name, beside=sorted(beside)):
                    n = self.ask().n
                    self.now += 60
                    head = self.swarm().head_seq
                    revised = self.classify(n, **{name: value}, **beside)
                    self.assertEqual((revised.rev, revised.updated_at), (2, self.now))
                    self.assertEqual(self.swarm().head_seq, head + 1)
                    self.assertEqual(self.last_post().text, f"[decision] D{n} revised (rev 2)")
