"""Contract tests for the parallel default: the Lead starts every ready producer in one Wave.

Each sentence this ticket adds or replaces is pinned verbatim inside its section.
"""

from __future__ import annotations

import unittest
from pathlib import Path

from swarm_board.hermes.config import SwarmSettings
from swarm_board.hermes.tools import wave_warnings
from tests.hermes.test_skill_research_split import MIXED_WAVE_WARNING, _member
from tests.hermes.test_skills_acceptance_closeout import _SkillCase, section_body

REPO_ROOT = Path(__file__).resolve().parents[2]

DIRECTIVE_TURN = (
    "The kickoff text and the status line after the first dispatch are in the same turn, "
    "so put the `directive` line only in the kickoff text."
)

SWARM_OPS_RULE = (
    "5. **Operator lessons.** When an optional operator skill named `swarm-ops` exists in this profile, "
    'load it with `skill_view(name="swarm-ops")` after `swarm-board:coordinator` and before starting '
    "the Swarm; without it, continue as above."
)


class TestCoordinatorSizesByDeliverables(_SkillCase):
    skill = "coordinator"

    def test_size_counts_independent_deliverables_without_padding(self) -> None:
        body = self.section("## Size the Waves")
        self.has_sentences(
            body,
            "- Count the deliverables that can start independently against a stable contract: "
            "implementation slices by module, tests, documentation, groups of acceptance criteria.",
            "Tests and documentation are separate deliverables even when the product is one source file.",
            "Give each code slice its own files.",
            "- Every Member has a real output.",
            "No narrator, no monitor seat, no reviewer waiting with nothing to prepare.",
            "Never pad the roster.",
            "- Keep one worker when splitting would duplicate more work than it saves.",
            "- Plan about one checker per two to four producers, then adjust by risk and coupling, "
            "not headcount.",
            "A risky task keeps an independent check even with one writer.",
        )

    def test_size_dispatches_every_ready_producer_in_one_wave(self) -> None:
        body = self.section("## Size the Waves")
        self.has_sentences(
            body,
            "- One Wave for everything that is ready: dispatch every ready producer in the same "
            "`delegate_task` call, longest work first.",
            "Publish shared interfaces once on the Board before dispatch: signatures, one example and "
            "the error behavior.",
            "A consumer starts from the published interface and waits only for integration tests, "
            "not to begin writing.",
            "Name one runnable smoke target and the Member who owns it.",
        )

    def test_size_keeps_research_rules_and_drops_the_one_worker_default(self) -> None:
        body = self.section("## Size the Waves")
        self.has_sentences(
            body,
            "- For read-only research count independent questions, datasets or date windows.",
            "For \u201clatest N\u201d needing separate archive searches, launch two collectors together for "
            "adjacent, non-overlapping windows.",
            "Collect every eligible row, not half per window.",
            "Use one collector if one reliable lookup suffices.",
        )
        self.assertNotIn("Coupled work", body)
        self.assertNotIn("**1 worker**", body)
        self.assertNotIn("**2 to 5 workers**", body)
        self.assertNotIn("Multi-slice builds", body)


class TestCoordinatorShortPathToFirstDispatch(_SkillCase):
    skill = "coordinator"

    def test_start_limits_orientation_and_reads_named_procedure_files(self) -> None:
        body = self.section("## Start: one call, then one dispatch")
        intro = body.split("\n1. ", 1)[0]
        self.has_sentences(
            intro,
            "Limit orientation to the task, the layout and the interfaces.",
            "Do not solve the task before dispatch; move exhaustive probing into the active lanes.",
            "When the goal names a constraints or procedure file, read it and every input it lists "
            "before `start`, and copy its roster and stage order.",
        )

    def test_operator_decisions_need_no_plan_approval_round(self) -> None:
        body = self.section("## Talking to the operator")
        self.has_sentences(
            body,
            "- **Decisions.** An explicit `/swarm <goal>`, or this skill invoked with a goal, authorizes "
            "reversible work: no plan approval round.",
            "Ask only for a real scope, permission or correctness blocker, once, with options and a "
            "recommendation, while independent authorized work continues.",
        )
        self.assertNotIn("Ask once with options and recommendation", body)

    def test_kickoff_keeps_the_directive_out_of_the_dispatch_status_line(self) -> None:
        body = self.section("## Talking to the operator")
        kickoff = next((line for line in body.splitlines() if "**Kickoff.**" in line), "")
        self.has_sentences(kickoff, DIRECTIVE_TURN)


class TestCoordinatorRoutesAndBriefRules(_SkillCase):
    skill = "coordinator"

    def test_step1_uses_the_mechanical_slice_route_freely(self) -> None:
        body = self.section("## Start: one call, then one dispatch")
        step1 = body.split("\n1. ", 1)[1].split("\n2. ", 1)[0]
        self.has_sentences(
            step1,
            "When a configured route is described as meant for many parallel mechanical or read-only "
            "slices, use it freely for those slices.",
            "Slices that write code stay on the route described for code.",
        )

    def test_step4_carries_the_brief_rules(self) -> None:
        body = self.section("## Start: one call, then one dispatch")
        step4 = body.split("\n4. ", 1)[1].split("\n5. ", 1)[0]
        self.has_sentences(
            step4,
            "   Brief rules:",
            "   - Scope limits in a brief come only from the operator's text.",
            "Where the contract is silent, take the widest reading its words allow and record it as a "
            "decision.",
            "Never extend a restriction to neighbors the contract does not name.",
            "   - State a cause in a brief only after running it; otherwise describe the required behavior.",
            "   - Require write-ups to state results for what was run, with the command, instead of "
            "universal claims.",
            "   - Tests run as their own command, and the commit happens only after they pass.",
            "   - Paste each Member's own envelope header, never another Member's.",
            "   - A reply language the operator asks for in the goal applies to the whole chat.",
            "   - When the task is a bug fix, have the producer reproduce the failure on the untouched "
            "tree before any Member writes there, or give it an isolated copy of the original tree for "
            "that reproduction while others write in parallel.",
            "When a refactor must keep the same output, ask for a seeded differential test against the "
            "original.",
            "When the operator limits work to given locations, keep scratch files inside them.",
            "When no permitted scratch location lies outside the repository, tell verifiers in their "
            "tasks to check without scratch files or report the blocker before writing.",
        )
        self.assertNotIn("reproduce the failure on the untouched tree first.", step4)


class TestEarlyChecksAndIndependentCompletions(_SkillCase):
    skill = "coordinator"

    def test_keep_waves_apart_extends_the_first_pass_to_code(self) -> None:
        body = self.section("## Keep Waves apart")
        first = body.splitlines()[0]
        self.has_sentences(
            first,
            "For code, a verifier dispatched in the producers' Wave does an independent first pass: it "
            "prepares its checks from the contract alone, one per acceptance criterion, without reading "
            "producer output, posts a `[checkpoint]` with \u201ccomparison pending\u201d, and ends its turn.",
            "Use a first pass only when `delegate_task` supports `continue`; once the integrated delivery "
            "is stable and any required checkout matches it with no open `paths` writer Runs there, resume "
            "the stopped verifier for the verdict or, without `continue`, dispatch it for the first time "
            "in a new call.",
            "Give any first-pass verifier, in its task, the numbers of the contract posts it may read "
            "before you resume it: its brief and the published interfaces.",
            "For dependent review, dispatch verifiers in a new call after delivery.",
        )
        self.assertNotIn("You resume it with the stable, integrated delivery for the verdict.", first)

    def test_while_runs_acts_on_each_independent_completion(self) -> None:
        body = self.section("## While the Swarm runs")
        self.has_sentences(
            body,
            "- With `delegation.independent_completions: true` in a background dispatch, give each task you "
            "need separately its own `group` and act on each result as it lands without waiting for the "
            "Wave, starting only ready steps and resuming a waiting checker only as described in Keep "
            "Waves apart.",
        )
        self.assertNotIn("(resume the waiting checker, start the dependent step)", body)

    def test_acceptance_allows_only_the_first_pass_in_the_producers_wave(self) -> None:
        body = self.section("## Resume, retire, close")
        self.has_sentences(
            body, "A verifier in the producers' Wave does only its independent first pass (Keep Waves apart)."
        )
        self.assertNotIn("Keep a dependent verifier out of the producers' Wave", self.text)


class TestVerifierFirstPassForCode(_SkillCase):
    skill = "verifier"

    def test_board_reads_defer_the_drain_during_a_first_pass(self) -> None:
        body = self.section("## Protocol in short")
        bullet = next(line for line in body.splitlines() if line.startswith("- Board reads:"))
        self.has_sentences(
            bullet,
            "- Board reads: `swarm_read()` until `has_more` is false, except in an independent first "
            "pass (next bullet).",
            "For the verdict, find each producer's `[done]` post and the posts it answers.",
        )

    def test_first_pass_reads_only_named_contract_posts_then_checks_then_checkpoints(self) -> None:
        body = self.section("## Protocol in short")
        bullet = next(line for line in body.splitlines() if line.startswith("- Never poll."))
        self.has_sentences(
            bullet,
            "- Never poll.",
            "If briefed for an independent first pass, read only the contract posts your task names by "
            "number, your brief included, with `swarm_read(seqs=[...])`; drain the Board only when the "
            "Lead resumes you for the verdict.",
            "Check sources now without relying on producer output.",
            "For code, prepare one check per acceptance criterion from the contract alone, without "
            "reading producer output.",
            "Then post only `[checkpoint]` with evidence, gaps and \u201ccomparison pending\u201d to "
            "`@coordinator`, and end this turn.",
            "Verification is unfinished: omit the completion marker entirely and give no verdict until "
            "the Lead resumes you with the deliveries.",
            "Otherwise read at start and before returning, and finish as below.",
        )
        self.assertNotIn("Read at start and before returning.", bullet)
        self.assertNotIn("[done]", bullet)


class TestWorkerArtefactsCarryNoProcess(_SkillCase):
    skill = "worker"

    def test_never_mentions_process_in_deliverables(self) -> None:
        body = self.section("## Never")
        self.has_sentences(
            body,
            "- Never let process into a deliverable: code, tests, comments and summaries do not mention "
            "the Swarm, reviewers, review rounds or fix-round commit hashes.",
        )


class TestSwarmRouterDirectiveAndOperatorLessons(_SkillCase):
    skill = "swarm"

    def test_rule4_keeps_the_directive_in_the_kickoff_text(self) -> None:
        body = self.section("## Rules")
        rule4 = next(line for line in body.splitlines() if line.startswith("4. "))
        self.has_sentences(rule4, "Never put it in progress replies.", DIRECTIVE_TURN)

    def test_rule5_loads_an_optional_operator_swarm_ops_skill(self) -> None:
        body = self.section("## Rules")
        rule5 = next((line for line in body.splitlines() if line.startswith("5. ")), "")
        self.has_sentences(rule5, SWARM_OPS_RULE)

    def test_readme_documents_the_swarm_ops_extension_point(self) -> None:
        text = (REPO_ROOT / "README.md").read_text(encoding="utf-8")
        body = section_body(text, "## Start your first Swarm")
        self.where = "README.md :: Start your first Swarm"
        self.has_sentences(
            body,
            "### Optional: your own `/swarm` lessons",
            "If your profile has a skill named `swarm-ops`, `/swarm` loads it after "
            "`swarm-board:coordinator` and before it starts the Swarm.",
            "Without that skill, nothing changes.",
            "Swarm never ships or installs a `swarm-ops` skill.",
        )


class TestMixedWaveWarningAllowsTheFirstPass(unittest.TestCase):
    def test_warning_names_the_first_pass_only_when_completions_join(self) -> None:
        wave = (_member("impl", "worker"), _member("check", "verifier"))
        joined = SwarmSettings(independent_completions=False, worktree_isolation=True)
        self.assertEqual(wave_warnings(wave, (), joined), [MIXED_WAVE_WARNING])
        self.assertIn("can only do the independent first pass", MIXED_WAVE_WARNING)
        self.assertNotIn("separate waves", MIXED_WAVE_WARNING)
        each = SwarmSettings(independent_completions=True, worktree_isolation=True)
        self.assertEqual(wave_warnings(wave, (), each), [])


class TestDocsDescribeTheParallelDefault(unittest.TestCase):
    def test_readme_how_it_works(self) -> None:
        text = (REPO_ROOT / "README.md").read_text(encoding="utf-8")
        body = section_body(text, "## How it works")
        case = _SkillCase()
        case.where = "README.md :: How it works"
        case.has_sentences(
            body,
            "The Lead starts every producer that is ready in the same Wave: implementation slices, tests "
            "and documentation can each be a Member.",
            "A worker posts a result on the **Board**.",
            "A verifier started in the producers' Wave prepares its checks from the contract, then gives "
            "its verdict once the Lead resumes it with the delivery; it can point to a specific post by "
            "`#seq` number.",
        )
        self.assertNotIn("A verifier checks that result in a later Wave", body)

    def test_operations_coordinator_skill_bullet(self) -> None:
        text = (REPO_ROOT / "docs" / "operations.md").read_text(encoding="utf-8")
        body = section_body(text, "## `/swarm`, `/swarm-board`, and the skills")
        case = _SkillCase()
        case.where = "docs/operations.md :: skills"
        case.has_sentences(
            body,
            "- `swarm-board:coordinator` guides the Lead to accept a plain goal, start every producer that "
            "is ready in one Wave, dispatch Members through `delegate_task`, resume them with `continue`, "
            "and close with `[done]`.",
            "A verifier in the producers' Wave does only its independent first pass until the Lead resumes "
            "it with the delivery.",
        )


if __name__ == "__main__":
    unittest.main()
