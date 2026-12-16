"""Skill contract tests for worker handoffs, scope exceptions and the last post."""

from __future__ import annotations

import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
WORKER_SKILL_PATH = REPO_ROOT / "skills" / "worker" / "SKILL.md"
COORDINATOR_SKILL_PATH = REPO_ROOT / "skills" / "coordinator" / "SKILL.md"


def parse_sections(text: str) -> dict[str, str]:
    """Map each ``## <Heading>`` in a SKILL.md document to its body text."""
    sections: dict[str, str] = {}
    current: str | None = None
    for line in text.splitlines():
        if line.startswith("## "):
            current = line[3:].strip()
            sections[current] = ""
        elif current is not None:
            sections[current] = f"{sections[current]}\n{line}" if sections[current] else line
    return {heading: body.strip() for heading, body in sections.items()}


def parse_steps(section: str) -> dict[int, str]:
    """Map numbered items (``1. ...``) in a section to their body text."""
    steps: dict[int, str] = {}
    current: int | None = None
    for line in section.splitlines():
        num, sep, rest = line.partition(". ")
        if sep and num.isdigit():
            current = int(num)
            steps[current] = rest
        elif current is not None:
            steps[current] = f"{steps[current]}\n{line}"
    return {num: body.strip() for num, body in steps.items()}


def parse_bullets(section: str) -> list[str]:
    """Return top-level bullet items (``- ...``) in a section."""
    bullets: list[str] = []
    for line in section.splitlines():
        if line.startswith("- "):
            bullets.append(line[2:])
        elif bullets:
            bullets[-1] = f"{bullets[-1]}\n{line}"
    return [body.strip() for body in bullets]


class TestSkillsWorkerHandoffs(unittest.TestCase):
    worker_sections: dict[str, str]
    work_steps: dict[int, str]
    coordinator_sections: dict[str, str]

    def setUp(self) -> None:
        self.worker_sections = parse_sections(WORKER_SKILL_PATH.read_text(encoding="utf-8"))
        self.work_steps = parse_steps(self.worker_sections["Work loop"])
        self.coordinator_sections = parse_sections(COORDINATOR_SKILL_PATH.read_text(encoding="utf-8"))

    def _has(self, text: str, context: str, *terms: str) -> None:
        lower = text.lower()
        for term in terms:
            self.assertIn(term.lower(), lower, f"{context}: missing {term!r}")

    def _in_order(self, text: str, context: str, *terms: str) -> None:
        lower = text.lower()
        pos = 0
        for term in terms:
            needle = term.lower()
            self.assertIn(needle, lower[pos:], f"{context}: missing {term!r} after offset {pos}")
            pos = lower.index(needle, pos) + len(needle)

    def test_work_loop_reads_alone_and_follows_has_more(self) -> None:
        step1 = self.work_steps[1]
        ctx = "worker Work loop step 1"
        self._has(step1, ctx, "swarm_read", "on its own", "never", "batch", "cap")
        self._in_order(step1, ctx, "repeat", "has_more", "false")

    def test_work_loop_scope_exception_stops_and_asks_coordinator(self) -> None:
        step2 = self.work_steps[2]
        ctx = "worker Work loop step 2"
        self._has(step2, ctx, "outside", "owned paths", "stop before writing")
        self._has(step2, ctx, "blocked criterion", "exact exception", "@coordinator")
        self._has(step2, ctx, "end your turn", "without polling", "reassign", "authorize", "one owner")

    def test_work_loop_checkpoint_says_what_can_be_acted_on(self) -> None:
        step3 = self.work_steps[3]
        ctx = "worker Work loop step 3"
        self._in_order(step3, ctx, "[checkpoint]", "must")
        self._has(step3, ctx, "act on", "checked")

    def test_work_loop_handoff_exact_handle_and_no_wake(self) -> None:
        step4 = self.work_steps[4]
        ctx = "worker Work loop step 4"
        self.assertNotIn("`@impl` for every `impl-*` member", step4.lower(), ctx)
        self._has(step4, ctx, "only the next actor", "request", "#seq", "evidence", "exact handles")
        self._in_order(step4, ctx, "prefix", "only when no", "exact", "only", "group", "on purpose")
        self._in_order(
            step4,
            ctx,
            "does not wake",
            "stopped",
            "when your work depends on one",
            "@coordinator",
            "schedule",
        )

    def test_work_loop_done_is_last_and_names_delivery(self) -> None:
        step5 = self.work_steps[5]
        ctx = "worker Work loop step 5"
        self._in_order(
            step5, ctx, "has_more", "false", "answer what is addressed to you", "[done]", "last post"
        )
        self._has(step5, ctx, "commit", "worktree")
        self._in_order(step5, ctx, "blocker", "not", "[done]", "@coordinator")
        resumed = self.worker_sections["When you are resumed"]
        self._has(resumed, "worker When you are resumed", "step 5", "defect")

    def test_keep_waves_apart_records_paths_worktree_and_git_owner(self) -> None:
        waves = self.coordinator_sections["Keep Waves apart"]
        bullets = parse_bullets(waves)
        ctx = "coordinator Keep Waves apart"
        self.assertGreaterEqual(len(bullets), 3, ctx)
        self._in_order(
            bullets[1], f"{ctx} bullet 2", "serialize", "shared checkout", "worktree path", "in its task"
        )
        bullet3 = bullets[2]
        b3_ctx = f"{ctx} bullet 3"
        self._in_order(bullet3, b3_ctx, "before dispatching", "record", "task", "on the board")
        self._has(
            bullet3,
            b3_ctx,
            "owned and forbidden paths",
            "the base",
            "the git owner",
            "the real worktree when you created one",
        )
        self._in_order(bullet3, b3_ctx, "integrate only", "stable delivery", "[done]", "commit or worktree")
        self.assertNotIn("commit or branch", waves.lower(), ctx)


if __name__ == "__main__":
    unittest.main()
