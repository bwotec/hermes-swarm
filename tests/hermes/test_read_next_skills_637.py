"""The skills say how to read on after a cut page and through a long post."""

from __future__ import annotations

import unittest
from pathlib import Path

SKILLS = Path(__file__).resolve().parents[2] / "skills"

SENTENCES = {
    "worker": (
        "Your **Cursor** starts before your Wave and advances only through complete, "
        "consecutive posts. While `next` appears, call `swarm_read` with exactly those "
        "arguments. Join all parts of a long post before using it. When an answer names a post "
        "in `calls_you`, read it with the arguments in its `read`. Fetch cited posts with "
        "`swarm_read(seqs=[12, 15])` and, only when you need it, earlier history with the "
        "arguments in `older.read`.",
        "read the Board until an answer has neither `next` nor `calls_you`, answer what is addressed to you",
    ),
    "verifier": (
        "- Board reads, except in an independent first pass (next bullet): `swarm_read()`, then a "
        "call with exactly the arguments in `next` until an answer has none. That also brings a long "
        "post part by part: judge it only when you have its last part. In a first pass follow `next` "
        "only for the posts your task names, and do not read what `calls_you` names.",
    ),
    "coordinator": (
        "When a Wave returns, read the Board through every `next`; join long posts before deciding.",
        "drain the Board (`swarm_read()`, then each `next` given)",
    ),
}


class TestReadOn(unittest.TestCase):
    def test_each_skill_says_how_to_read_on(self) -> None:
        for skill, sentences in SENTENCES.items():
            body = (SKILLS / skill / "SKILL.md").read_text(encoding="utf-8")
            for sentence in sentences:
                with self.subTest(skill=skill, sentence=sentence[:40]):
                    self.assertEqual(body.count(sentence), 1)
            with self.subTest(skill=skill, rule="one rule for reading on"):
                self.assertNotIn("has_more", body)


if __name__ == "__main__":
    unittest.main()
