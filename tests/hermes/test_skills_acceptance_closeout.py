"""Acceptance tests for coordinator and verifier skill guidance."""

from __future__ import annotations

import unittest
from itertools import pairwise
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SKILLS_DIR = REPO_ROOT / "skills"


def read_skill(name: str) -> str:
    """Read one embedded skill's ``SKILL.md`` from ``SKILLS_DIR``."""
    return (SKILLS_DIR / name / "SKILL.md").read_text(encoding="utf-8")


def section_body(text: str, heading: str) -> str:
    """Return the body of one exact ``##`` section, failing clearly if absent."""
    lines = text.splitlines()
    visible: list[tuple[int, str]] = []
    in_fence = False
    for idx, line in enumerate(lines):
        if line.startswith("```"):
            in_fence = not in_fence
        elif not in_fence:
            visible.append((idx, line))
    matches = [idx for idx, line in visible if line == heading]
    if len(matches) != 1:
        found = [line for _, line in visible if line.startswith("## ")]
        raise AssertionError(f"Expected one {heading!r} section; found {found}")
    start = matches[0] + 1
    end = next((i for i, line in visible if i >= start and line.startswith(("# ", "## "))), len(lines))
    return "\n".join(lines[start:end]).strip()


class _SkillCase(unittest.TestCase):
    skill = ""

    def setUp(self) -> None:
        self.text = read_skill(self.skill)
        self.where = self.skill

    def section(self, heading: str) -> str:
        self.where = f"{self.skill} :: {heading}"
        if self.skill == "coordinator" and heading == "## Decisions for the operator":
            reference = SKILLS_DIR / self.skill / "references" / "decisions.md"
            return section_body(reference.read_text(encoding="utf-8"), heading)
        return section_body(self.text, heading)

    def has(self, text: str, *terms: str) -> None:
        lowered = text.lower()
        for term in terms:
            self.assertIn(term.lower(), lowered, f"Missing {term!r} in {self.where}")

    def has_sentences(self, text: str, *sentences: str) -> None:
        """Assert each complete sentence verbatim (case and punctuation kept), in the given order."""
        pos = 0
        for sentence in sentences:
            found = text.find(sentence, pos)
            self.assertNotEqual(found, -1, f"Missing exact sentence {sentence!r} in order in {self.where}")
            pos = found + len(sentence)

    def in_order(self, text: str, *terms: str) -> None:
        lowered = text.lower()
        self.has(lowered, *terms)
        for left, right in pairwise(terms):
            self.assertLess(
                lowered.index(left.lower()),
                lowered.index(right.lower()),
                f"Expected {left!r} before {right!r} in {self.where}",
            )


class TestCoordinatorAcceptanceAndCloseout(_SkillCase):
    skill = "coordinator"

    def test_while_runs_board_status_mentions_and_wave_return(self) -> None:
        body = self.section("## While the Swarm runs")
        self.has(body, "swarm_read()", 'swarm_admin(action="status")', "stall_minutes")
        self.has(body, "no member running", "does not mark posts as read", "do not wait in a loop")
        self.has(body, "(`@impl` reaches every `impl-*` member, `@all` everyone)")
        self.has(body, "exact handle wins over a prefix", "prefix only to reach a group on purpose")
        self.has(
            body, "when a wave returns, read the board through every `next`; join long posts before deciding."
        )

    def test_while_runs_quiet_board_playbook_and_run_state_refusals(self) -> None:
        body = self.section("## While the Swarm runs")
        self.has(body, "quiet board", "without `[done]`")
        self.in_order(
            body,
            "unread handoffs",
            "each member's native `delegate_task` result",
            "earliest blocking dependency",
            "check the saved artifact",
            "before recovering",
            "`continue`",
            "reassigning",
            "asking the operator once",
        )
        self.has(body, "`running` in status means no stop was recorded yet, not that the member is alive")
        self.has(body, "permission or quota refusal is not completion")
        self.has(body, "never retry a refused action by another route")

    def test_resume_retire_close_acceptance_rules(self) -> None:
        body = self.section("## Check deliveries")
        self.has(self.section("## Size the Waves"), "by risk and coupling, not headcount")
        self.has(body, "one producer proves the whole task")
        self.has(body, "slices need a cross-slice check")
        self.has(body, "risk or operator request justifies a separate verifier at any size")
        self.has_sentences(
            self.section("## Keep Waves apart"),
            "- For dependent review, dispatch verifiers you lead in a new call after delivery. An"
            " independent first pass alongside producers needs `continue` and a brief that "
            "mentions no producer.",
        )

        self.has(body, "exact artifact (commit or worktree named in `[done]`)")
        self.has(body, "exercise the user's path and its dependents", "recheck after real fixes")
        self.has(body, "report verified, failed, and not exercised separately")

    def test_resume_retire_close_lifecycle_and_close_rules(self) -> None:
        body = self.section("## Resume, retire, close")
        self.has(body, 'delegate_task(action="continue"', "roster", "resume hint")
        self.has(body, "same author's bounded fix", "fresh verifier when independence matters")
        self.has(body, "repeated failure with the same cause")
        self.has(body, "narrow, replace, or escalate with a recommendation")
        self.in_order(body, "secure the delivery before", 'swarm_admin(action="kill"')
        # The Board stores no mention of a killed Member, so an acceptance after `kill` is not recorded.
        self.in_order(body, "to accept, post `accept @name` on its own line.", 'swarm_admin(action="kill"')
        self.has(
            body,
            "if the retired member led others, check `status` for open runs first. "
            'make the returned `delegate_task(action="stop", subagent_id=...)` call only if present '
            "and safe for them too.",
        )
        self.has(body, "once, when the outcome is accepted or the operator chose to stop")
        self.has(body, ", stating which in `summary`", 'swarm_admin(action="close"')
        self.has(
            body, "a lead session has at most one active swarm", "/swarm-board close", "/swarmboard close"
        )

    def test_resume_requires_stopped_roster_and_wave_stop_recording(self) -> None:
        lines = self.section("## Resume, retire, close").splitlines()
        resume = next((ln for ln in lines if "**Resume a stopped Member**" in ln), "")
        self.assertTrue(resume, f"Missing resume bullet in {self.where}")
        self.assertIn(
            "Get the id from the `stopped` roster row or resume hint. For unconfirmed Runs follow"
            " the check above.",
            resume,
        )
        runs = self.section("## While the Swarm runs")
        self.assertNotIn("a member's native result proves its run ended", runs.lower(), self.where)
        self.has(
            runs,
            "a member's native result proves its work ended, "
            "but the board may record the stop only when its wave returns",
        )


class TestVerifierAcceptanceAndCloseout(_SkillCase):
    skill = "verifier"

    def test_protocol_in_short_reads_board_and_cited_posts(self) -> None:
        body = self.section("## Protocol in short")
        self.has(
            body,
            "`swarm_read()`, then a call with exactly the arguments in `next` until an answer has none",
            "`swarm_read(seqs=[...])`",
        )
        self.has(body, "find each producer's `[done]` post and the posts it answers")

    def test_what_you_check_confirms_location_before_diff_and_dependents(self) -> None:
        body = self.section("## What you check")
        self.assertIn("\n2.", body, f"Missing step 2 in {self.where}")
        step1, step2 = body.split("\n2.", 1)
        self.has(step1, "before reading diffs", "a commit resolves", "worktree path exists")
        self.has(step1, "commit or worktree named in the producer's `[done]`")
        self.has(step1, "when `[done]` names both, its `head` is that commit")
        self.has(step1, "missing or differs", "post that as the defect")
        self.has_sentences(
            step1,
            "If it is missing or differs, post that as the defect, skip the checks for that delivery, "
            "and report it as a Blocking finding in your verdict.",
        )
        self.in_order(body.lower().replace("before reading diffs", ""), "commit or worktree", "read the diff")
        self.has(step2, "exercise the user's path and its dependents")

    def test_location_check_requires_clean_worktree_when_done_names_both(self) -> None:
        body = self.section("## What you check")
        lines = [line for line in body.splitlines() if line.startswith("1. **Confirm the location first.**")]
        self.assertEqual(len(lines), 1, f"Expected one step 1 line in {self.where}")
        self.in_order(lines[0], "when `[done]` names both", "`git status --short` shows no change")

    def test_visual_checks_section_states_evidence_and_skip_rule(self) -> None:
        body = self.section("## Visual checks")
        self.has(body, "when the task asks for visual checks", "cite the revision, surface, width, and theme")
        self.has(body, "record interactive proof apart from captures")
        self.has(body, "skip captures for changes nothing on screen shows")

    def test_finish_reports_split_verdict_and_rechecks_after_fixes(self) -> None:
        body = self.section("## Finish")
        self.has(body, "`[done]`", "@coordinator")
        self.has_sentences(
            body,
            "Judge against your brief even if the producer started you. Tell `@coordinator` if "
            "anyone asks for a particular verdict. Only after comparison: post `[done]` with your"
            " verdict, mentioning `@coordinator` (the Lead): one verdict per producer.",
            "Write each verdict on its own line, exactly as `ACCEPT @<member>` or "
            "`REJECT @<member> <criterion-key>` (several keys separated by commas without spaces, the keys "
            "the Lead gave), in capitals and outside code blocks. For each producer and key, the third "
            "distinct rejected delivery reaches the **Reject cap**. Your verdict applies to the producer's "
            "latest `[done]` when your Run started, not to a `[done]` posted during your Run.",
            "The verdict keeps reporting what was not exercised.",
        )
        self.has(body, "recheck after real fixes", "confirm the updated location")
        self.has(body, "recheck the fix and its dependents")


if __name__ == "__main__":
    unittest.main()
