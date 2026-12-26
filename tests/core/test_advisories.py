"""Which posts of verifiers on a delivery ask for nothing, checked on the function itself: the notices that
use it swallow an error, so a test that only looks at them would see a missing line and no cause."""

from __future__ import annotations

import random
import tempfile
import unittest
from pathlib import Path

from swarm_board.core.board import SwarmBoard
from swarm_board.core.models import MemberSpec, MessageDraft, SwarmSpec
from swarm_board.core.projection import load_advisories

LEAD, WORKER = "coordinator", "impl-1"
VERIFIERS = ("rev-1", "rev-2")
ACCEPT, REJECT = "[done] looked\nACCEPT @impl-1", "[done] looked\nREJECT @impl-1 ac-1"
# What can happen on the Board, as author and text.
DELIVERY = (WORKER, "[done] ready")
EVENTS: tuple[tuple[str, str], ...] = (
    DELIVERY,
    DELIVERY,
    (WORKER, "[checkpoint] half"),
    (WORKER, "the word [done] inside a text"),
    (LEAD, "@impl-1 also the empty file"),
    (LEAD, "ACCEPT @impl-1"),
    ("scout-1", "@impl-1 which encoding?"),
    *((name, "@impl-1 the name is long") for name in VERIFIERS),
    *((name, "@all the name is long") for name in VERIFIERS),
    *((name, text) for name in VERIFIERS for text in (ACCEPT, ACCEPT, REJECT)),
    ("rev-1", "ACCEPT @impl-1"),  # without the marker it is no verdict
)


def plain_answer(posts: list[tuple[str, str]]) -> set[int]:
    """The rule in words, over the whole Board: post `n` is `posts[n - 1]`.

    An advisory is a post of a verifier after a delivery. It asks for nothing when that delivery has a verdict
    that is not older than the post, no REJECT, and a verdict of each verifier that called the worker by then.
    """
    numbered = [(seq, author, text) for seq, (author, text) in enumerate(posts, 1)]
    settled: set[int] = set()
    for seq, author, _ in numbered:
        delivered = [n for n, by, text in numbered if by == WORKER and text.startswith("[done]")]
        if author not in VERIFIERS or not any(n < seq for n in delivered):
            continue
        start = max(n for n in delivered if n < seq)
        end = min((n for n in delivered if n > seq), default=len(posts) + 1)
        verdicts = [
            (n, by, text)
            for n, by, text in numbered
            if start < n < end
            and ((by in VERIFIERS and text in (ACCEPT, REJECT)) or (by == LEAD and text == "ACCEPT @impl-1"))
        ]
        reviewers = {by for n, by, text in numbered if n < end and by in VERIFIERS and "@impl-1" in text}
        if (
            any(n >= seq for n, _, _ in verdicts)
            and all(text != REJECT for _, _, text in verdicts)
            and reviewers <= {by for _, by, _ in verdicts}
        ):
            settled.add(seq)
    return settled


class TestAdvisories(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory(prefix="swarm-board-advisories-", dir="/var/tmp")
        self.addCleanup(tmp.cleanup)
        self.now = 1_700_000_000
        self.board = SwarmBoard(Path(tmp.name) / "swarm.db", clock=lambda: float(self.now))

    def new_swarm(self, lead: str = "lead") -> str:
        members = (
            MemberSpec(WORKER),
            MemberSpec("scout-1", "scout"),
            *(MemberSpec(v, "verifier") for v in VERIFIERS),
        )
        return self.board.create_swarm(SwarmSpec("Reviews", lead, lead, members=members)).id

    def post(self, sid: str, event: tuple[str, str]) -> int:
        self.now += 60
        return self.board.post_message(sid, MessageDraft(*event)).message.seq

    def advisories(self, sid: str, head: int) -> set[int]:
        every_post = range(1, head + 1)
        return self.board.db.read(lambda conn: load_advisories(conn, sid, WORKER, every_post))

    def test_before_the_first_delivery_nothing_is_settled(self) -> None:
        for event in (
            (VERIFIERS[0], "@impl-1 the name is long"),
            (VERIFIERS[0], ACCEPT),
            (LEAD, "ACCEPT @impl-1"),
        ):
            with self.subTest(event):
                sid = self.new_swarm(event[1] + event[0])
                first = self.post(sid, (VERIFIERS[0], "@impl-1 which file?"))
                self.assertEqual(self.advisories(sid, first), set())
                self.assertEqual(self.advisories(sid, self.post(sid, event)), set())

    def test_random_boards_follow_the_rule_in_words_after_each_post(self) -> None:
        settled = without_delivery = 0
        for seed in range(25):
            rng = random.Random(seed)
            sid, posts = self.new_swarm(f"lead-{seed}"), []
            for _ in range(rng.randint(4, 16)):
                posts.append(rng.choice(EVENTS))
                self.assertEqual(self.post(sid, posts[-1]), len(posts))
                swarm = self.board.get_swarm(sid)
                assert swarm is not None
                head = swarm.head_seq
                # A third REJECT makes the Board add a notice of its own.
                posts += [("system", "")] * (head - len(posts))
                expected = plain_answer(posts)
                self.assertEqual(self.advisories(sid, head), expected, (seed, posts))
                settled += bool(expected)
                without_delivery += DELIVERY not in posts and any(by in VERIFIERS for by, _ in posts)
        self.assertGreater(min(settled, without_delivery), 20, "the boards reach both kinds")


if __name__ == "__main__":
    unittest.main()
