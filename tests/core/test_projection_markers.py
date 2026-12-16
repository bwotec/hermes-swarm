"""Opening-only `[done]` and `[checkpoint]` marker tests for Overview projection."""

from __future__ import annotations

import re
import tempfile
import unittest
from pathlib import Path

from swarm_board.core import projection
from swarm_board.core.board import SwarmBoard
from swarm_board.core.models import (
    COORDINATOR_NAME,
    MemberSpec,
    MessageDraft,
    ReadQuery,
    RunBinding,
    SwarmSpec,
)
from swarm_board.core.projection import CHECKPOINT_MARKER, DONE_MARKER, derive_overview, read_snapshot

T0 = 1_700_000_000
REPO_ROOT = Path(__file__).resolve().parents[2]
_BACKTICK_SPAN_RE = re.compile(r"`([^`\n]+)`")
_SWARM_POST_TEXT_RE = re.compile(r'\Aswarm_post\(text="([^"]+)"\)\Z')

# Shared 42-case marker table mirrored in tests/desktop/replay-markers.test.mjs.
MARKER_CASES: tuple[tuple[str, str, str | None], ...] = (
    ("done_plain", "[done] parser shipped", DONE_MARKER),
    ("done_bare", "[done]", DONE_MARKER),
    ("done_upper", "[DONE] parser shipped", DONE_MARKER),
    ("done_mixed_case", "[Done] parser shipped", DONE_MARKER),
    ("done_leading_ws", "  \t[done] parser shipped", DONE_MARKER),
    ("done_one_mention", "@coordinator [done] parser shipped", DONE_MARKER),
    ("done_multi_mention_punct", "@coordinator, @rev-1: [done] parser shipped", DONE_MARKER),
    ("done_mention_colon_nospace", "@coordinator:[done] parser shipped", None),
    ("done_mention_all", "@all [done] wave complete", DONE_MARKER),
    ("done_wrap_bold", "**[done]** parser shipped", DONE_MARKER),
    ("done_wrap_italic_star", "*[done]* parser shipped", DONE_MARKER),
    ("done_wrap_backtick", "`[done]` parser shipped", DONE_MARKER),
    ("done_wrap_underscore", "_[done]_ parser shipped", DONE_MARKER),
    ("done_mention_and_wrap", "  @Coordinator, @rev-1: **[DONE]** parser shipped", DONE_MARKER),
    ("done_system_close", "[done] Swarm closed: all checks green", DONE_MARKER),
    ("checkpoint_plain", "[checkpoint] slice 1 ready", CHECKPOINT_MARKER),
    ("checkpoint_mention_wrap", "@coordinator: `[CHECKPOINT]` part 1/2", CHECKPOINT_MARKER),
    (
        "live_multiline_checkpoint_then_done",
        "[checkpoint] ouro parte 1/2\n[done] @coordinator ouro.psv ok",
        CHECKPOINT_MARKER,
    ),
    ("mid_sentence_done", "Waiting for collectors' [done] posts", None),
    ("mid_sentence_inline_code", "Waiting for collectors' `[done]` posts", None),
    ("mid_sentence_checkpoint", "Posting a [checkpoint] soon", None),
    ("negated_done", "Not [done] yet, comparison pending", None),
    ("trailing_done", "Wave 1 merged. [done]", None),
    ("later_line_done", "Progress update\n[done] @coordinator shipped", None),
    ("later_line_checkpoint", "Progress update\n[checkpoint] part 1", None),
    ("blank_line_then_done", "\n[done] on line two", DONE_MARKER),
    ("mention_newline_done", "@coordinator\n[done] on line two", DONE_MARKER),
    ("inline_code_example_at_start", "`[done] @coordinator ouro.psv` is the example", None),
    ("fenced_code_done", "```\n[done] shipped\n```", None),
    ("quoted_double_done", '"[done]" is the completion marker', None),
    ("blockquote_done", "> [done] quoted previous post", None),
    ("mismatched_wrapper", "**[done]* mismatched", None),
    ("unclosed_wrapper", "**[done] unclosed", None),
    ("mention_without_sep", "@coordinator[done] missing space", None),
    ("email_prefix_done", "user@example.com [done] not a mention", None),
    ("markdown_link_done", "[done](https://example.com) link", None),
    ("done_mention_semicolon", "@all; [done] shipped", DONE_MARKER),
    ("done_mention_nbsp", "@coordinator\u00a0[done]", DONE_MARKER),
    ("done_mention_newline_shipped", "@coordinator\n[done] shipped", DONE_MARKER),
    ("checkpoint_multi_mention", "@a, @b: [checkpoint] part 1", CHECKPOINT_MARKER),
    ("unicode_long_s_mention", "@\u017fam [done]", None),
    ("unicode_kelvin_checkpoint", "[chec\u212apoint]", None),
)

_STATUS_BY_MARKER: dict[str | None, tuple[str, str]] = {
    DONE_MARKER: ("done", "latest_post_done"),
    CHECKPOINT_MARKER: ("review", "checkpoint_awaiting_review"),
    None: ("idle", "run_ended"),
}


def _extract_skill_marker_examples(skill_name: str) -> list[str]:
    """Read backtick-quoted post examples carrying `[done]` or `[checkpoint]` from a skill file."""
    body = (REPO_ROOT / "skills" / skill_name / "SKILL.md").read_text(encoding="utf-8")
    examples: list[str] = []
    for match in _BACKTICK_SPAN_RE.finditer(body):
        span = match.group(1)
        lowered = span.strip().lower()
        if lowered in (DONE_MARKER, CHECKPOINT_MARKER):
            continue
        if DONE_MARKER not in lowered and CHECKPOINT_MARKER not in lowered:
            continue
        call_match = _SWARM_POST_TEXT_RE.match(span)
        examples.append(call_match.group(1) if call_match is not None else span)
    return examples


class TestOpeningMarkerTable(unittest.TestCase):
    def test_shared_table_has_42_unique_cases(self) -> None:
        self.assertEqual(len(MARKER_CASES), 42)
        names = [name for name, _, _ in MARKER_CASES]
        self.assertEqual(len(set(names)), 42)

    def test_opening_marker_matches_shared_table(self) -> None:
        for name, text, expected in MARKER_CASES:
            with self.subTest(case=name):
                self.assertEqual(projection.opening_marker(text), expected)


class TestProjectionMarkers(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-agy342-", dir="/var/tmp")
        self.board = SwarmBoard(Path(self._tmpdir.name) / "swarm.db", clock=lambda: float(T0))

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def _create_worker_swarm(self, case_id: str, *, brief: str | None = None) -> str:
        swarm = self.board.create_swarm(
            SwarmSpec(
                title=f"Marker {case_id}",
                lead_session_id=f"lead-{case_id}",
                lead_conversation_id=f"conv-{case_id}",
                members=(MemberSpec(name="impl-1", role="worker", brief=brief),),
            )
        )
        return swarm.id

    def _status_of(self, swarm_id: str, member: str) -> tuple[str, str]:
        snapshot = read_snapshot(self.board.db, swarm_id)
        assert snapshot is not None
        rows = {row.name: row for row in derive_overview(snapshot, now=T0)}
        row = rows[member]
        return row.status, row.rule

    def _project_stopped_worker(self, case_id: str, text: str) -> tuple[str, str]:
        swarm_id = self._create_worker_swarm(case_id)
        self.board.bind_member_run(
            swarm_id,
            "impl-1",
            RunBinding(subagent_id=f"sa-{case_id}", child_session_id=f"cs-{case_id}"),
        )
        self.board.post_message(swarm_id, MessageDraft(author="impl-1", text=text))
        self.board.finish_member_run(f"cs-{case_id}")
        return self._status_of(swarm_id, "impl-1")

    def test_derive_overview_for_all_42_shared_cases(self) -> None:
        for name, text, expected in MARKER_CASES:
            with self.subTest(case=name):
                self.assertEqual(self._project_stopped_worker(name, text), _STATUS_BY_MARKER[expected])

    def test_running_worker_with_quoted_or_multiline_done_stays_working(self) -> None:
        cases = (
            (
                "running_live_multiline",
                "[checkpoint] ouro parte 1/2\n[done] @coordinator ouro.psv ok",
                ("review", "checkpoint_awaiting_review"),
            ),
            (
                "running_negated_done",
                "Not [done] yet, comparison pending",
                ("idle", "run_ended"),
            ),
        )
        for case_id, text, stopped_status in cases:
            with self.subTest(case=case_id):
                swarm_id = self._create_worker_swarm(case_id)
                self.board.bind_member_run(
                    swarm_id,
                    "impl-1",
                    RunBinding(subagent_id=f"sa-{case_id}", child_session_id=f"cs-{case_id}"),
                )
                self.board.post_message(swarm_id, MessageDraft(author="impl-1", text=text))
                self.assertEqual(self._status_of(swarm_id, "impl-1"), ("working", "run_active"))
                self.board.finish_member_run(f"cs-{case_id}")
                self.assertEqual(self._status_of(swarm_id, "impl-1"), stopped_status)

    def test_brief_opening_with_done_leaves_coordinator_working(self) -> None:
        swarm_id = self._create_worker_swarm(
            "brief_opening_done",
            brief="[done] is the marker you post once tests pass.",
        )
        self.assertEqual(self._status_of(swarm_id, COORDINATOR_NAME), ("working", "run_active"))

    def test_system_close_posts_match_done(self) -> None:
        scenarios: tuple[tuple[str, str, str | None, str | None], ...] = (
            ("closed_no_summary", "closed", None, None),
            ("closed_with_summary", "closed", "all checks green", None),
            ("abandoned_no_summary", "abandoned", None, None),
            ("closed_cli_summary", "closed", "operator closed", "the CLI"),
        )
        for case_id, state, summary, source in scenarios:
            with self.subTest(case=case_id):
                swarm_id = self._create_worker_swarm(case_id)
                if state == "abandoned":
                    self.board.close_swarm(swarm_id, state="abandoned", summary=summary, source=source)
                else:
                    self.board.close_swarm(swarm_id, state="closed", summary=summary, source=source)
                read = self.board.read_messages(
                    swarm_id,
                    reader=COORDINATOR_NAME,
                    query=ReadQuery(limit=10, advance_cursor=False),
                )
                self.assertEqual(len(read.messages), 1)
                close_msg = read.messages[0]
                self.assertEqual(close_msg.kind, "system")
                self.assertEqual(projection.opening_marker(close_msg.text), DONE_MARKER)
                self.assertTrue(projection._has_marker(close_msg, DONE_MARKER))

    def test_skill_examples_match_expected_opening_markers(self) -> None:
        expected_by_skill: tuple[tuple[str, tuple[str, ...]], ...] = (
            ("worker", (CHECKPOINT_MARKER, DONE_MARKER)),
            ("verifier", (DONE_MARKER,)),
        )
        for skill_name, expected_markers in expected_by_skill:
            examples = _extract_skill_marker_examples(skill_name)
            self.assertEqual(
                len(examples),
                len(expected_markers),
                f"Expected {len(expected_markers)} marker examples in skills/{skill_name}/SKILL.md, "
                f"found {examples!r}",
            )
            for idx, (example, expected) in enumerate(zip(examples, expected_markers, strict=True)):
                with self.subTest(skill=skill_name, index=idx, example=example):
                    self.assertEqual(projection.opening_marker(example), expected)
                    self.assertEqual(
                        self._project_stopped_worker(f"skill-{skill_name}-{idx}", example),
                        _STATUS_BY_MARKER[expected],
                    )


if __name__ == "__main__":
    unittest.main()
