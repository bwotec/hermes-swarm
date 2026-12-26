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
            "- Keep one worker when splitting duplicates effort. You may answer a lookup, "
            "integrate or make a small coupled change faster yourself in unowned files.",
            "- Delegate substantial research, builds and fixes, including new requests. Honor "
            "explicit roles and independent checks.",
            "- Plan about one checker per two to four producers, then adjust by risk and coupling, "
            "not headcount.",
            "A risky task keeps an independent check even with one writer.",
        )

    def test_size_dispatches_every_ready_producer_in_one_wave(self) -> None:
        self.has_sentences(
            self.section("## Size the Waves"),
            "- A **Wave** is one `delegate_task` call. Start the critical path first. Dispatch "
            "every ready producer in one Wave, longest work first. Name one runnable smoke target "
            "and the Member who owns it.",
        )

        self.has_sentences(
            self.section("## Start: one call, then one dispatch"),
            "4. Every Member needs a `brief`. Publish one keyed interface on the Board before "
            "dispatch: signatures, limits, shared example fixture, operation order, errors and "
            "owner. Number long parts and cite them all.",
            "   - A consumer starts from the published interface and waits only for integration "
            "tests, not to begin writing.",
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
        self.has_sentences(
            self.section("## Before you start"),
            "- Limit orientation to the task, the layout and the interfaces. Leave exhaustive "
            "probes to Members. Do not solve the task before dispatch.",
            "- When the goal names a constraints or procedure file, read it and every input it "
            "lists before `start`, and copy its roster and stage order.",
            "- Check paths, prerequisites, tools and tests in this checkout and runtime before "
            "naming them. Try safe commands. Have Members confirm their own tools.",
        )

    def test_operator_decisions_need_no_plan_approval_round(self) -> None:
        self.has_sentences(
            self.section("## When invoked"),
            "- An explicit `/swarm <goal>`, or this skill invoked with a goal, authorizes "
            "reversible work: no plan approval round.",
        )

        self.has_sentences(
            self.section("## While the Swarm runs"),
            "- Answer checkpoint ambiguities now. Ask once for real scope, permission or "
            "correctness blockers. Show proof, impact on existing work, options and a "
            "recommendation. Report verified parts and gaps separately. Leave unresolved choices "
            "open unless the operator stops.",
            "- Never wait for an answer. Continue independent authorized work or end your turn. "
            "Read `[answer]` and the full note and choice in `status`. Act once per Decision id. "
            "For `discard` do nothing. Set `guard` for guarded actions. Consent never replaces "
            "approval.",
        )

        self.assertNotIn("Ask once with options and recommendation", self.text)

    def test_kickoff_keeps_the_directive_out_of_the_dispatch_status_line(self) -> None:
        self.has_sentences(
            self.section("## Start: one call, then one dispatch"),
            "   - **Kickoff.** State the goal. Put the `directive` line unchanged on its own line "
            "in exactly two replies: your first reply after `start`, before dispatching or "
            "waiting on Members, and the closing summary after `close`.",
            "   - Never put it in progress replies, even in the same turn\u2019s status line after "
            "dispatch. With the pane enabled, Hermes Desktop shows the link `Open the Swarm "
            "UI`.",
        )

    def test_step1_uses_the_mechanical_slice_route_freely(self) -> None:
        body = self.section("## Start: one call, then one dispatch")
        step1 = body.split("1. ", 1)[1].split("\n2. ", 1)[0]
        self.has_sentences(
            step1,
            "If a configured route is for many parallel mechanical or read-only slices, use it freely "
            "for them.",
            "Keep code on the route described for code.",
        )

    def test_step4_carries_the_brief_rules(self) -> None:
        self.has_sentences(
            self.section("## Write the contract"),
            "- Without permitted scratch outside the repository, tell verifiers to check without "
            "scratch or report a blocker before writing. Reserve guarded edits for the authorized "
            "actor. Report missing approval.",
            "- Scope limits come only from the operator's text. Never extend a restriction to "
            "unnamed neighbors. Record the broadest authorized reversible reading against the "
            "criterion.",
            "- State a cause only after reproducing it. Otherwise describe the required "
            "behavior. Have the producer reproduce the bug before any Member writes to the "
            "tree or on an isolated copy of the original.",
            "- When a refactor must keep the same output, ask for a seeded differential test "
            "against the original.",
            "- Name a permitted report destination for long work. Require each criterion's "
            "revision, command, result, count, skipped checks and gaps. For a committed summary "
            "name one document and git owner.",
        )

        self.has_sentences(
            self.section("## Before you start"),
            "- While any `paths` writer Run is open there, only the git owner runs git. The git "
            "owner stages named paths only. Run tests separately and commit only after they pass. "
            "Serialize competing integration writes.",
        )

        self.has_sentences(
            self.section("## Start: one call, then one dispatch"),
            "   - This applies to Member names only; keep Plan titles, thread titles, briefs, "
            "posts, and replies to the operator in the conversation language. A requested reply "
            "language applies to the whole chat.",
        )

        self.has_sentences(
            self.section("## Keep Waves apart"),
            "- Call `delegate_task` once per Wave, one task per Member except those `next_step` "
            "assigns to others. Begin each `goal` with that Member's unchanged `header`, then its"
            " task.",
        )

        self.assertNotIn("reproduce the failure on the untouched tree first.", self.text)


class TestEarlyChecksAndIndependentCompletions(_SkillCase):
    skill = "coordinator"

    def test_keep_waves_apart_extends_the_first_pass_to_code(self) -> None:
        self.has_sentences(
            self.section("## Keep Waves apart"),
            "- For dependent review, dispatch verifiers you lead in a new call after delivery. An"
            " independent first pass alongside producers needs `continue` and a brief that "
            "mentions no producer.",
            "- In its task give the verifier only the contract post numbers to read: its brief "
            "and all shared parts. For code it prepares one check per criterion from the "
            "contract alone, without reading producer output.",
            "- End either first pass with only a `[checkpoint]` to `@coordinator` saying "
            "“comparison pending”. End the turn without a verdict.",
        )

        self.has_sentences(
            self.section("## Check deliveries"),
            "- Require all inputs and stable integration. Any required checkout must match with "
            "no open `paths` writer Runs there. Resume the `stopped` verifier with exact delivery "
            "numbers and the merged candidate or ordered row keys. Without `continue`, dispatch "
            "it now for the first time.",
        )

        self.assertNotIn("You resume it with the stable, integrated delivery for the verdict.", self.text)

    def test_while_runs_acts_on_each_independent_completion(self) -> None:
        self.has_sentences(
            self.section("## Keep Waves apart"),
            "- By default (`delegation.independent_completions: false`) results arrive "
            "together after every task finishes. When offered, share a `group` for a joint "
            "decision. Give a task its own `group` only to act on its result immediately.",
            "- Act on inline results now. After a background dispatch end your turn: results "
            "arrive in a new message. Before yielding, answer direct operator messages with "
            "progress and what returns next. Notifications need no reply.",
        )

        self.has_sentences(
            self.section("## While the Swarm runs"),
            "- With `delegation.independent_completions: true` in a background dispatch, act on "
            "each group as it lands. Start only ready steps. Resume checkers only after the "
            "checks below.",
        )

        self.assertNotIn("(resume the waiting checker, start the dependent step)", self.text)

    def test_acceptance_allows_only_the_first_pass_in_the_producers_wave(self) -> None:
        self.has_sentences(
            self.section("## Keep Waves apart"),
            "- For dependent review, dispatch verifiers you lead in a new call after delivery. An"
            " independent first pass alongside producers needs `continue` and a brief that "
            "mentions no producer.",
            "- End either first pass with only a `[checkpoint]` to `@coordinator` saying "
            "“comparison pending”. End the turn without a verdict.",
        )

        self.assertNotIn("Keep a dependent verifier out of the producers' Wave", self.text)


class TestVerifierFirstPassForCode(_SkillCase):
    skill = "verifier"

    def test_board_reads_defer_the_drain_during_a_first_pass(self) -> None:
        body = self.section("## Protocol in short")
        bullet = next(line for line in body.splitlines() if line.startswith("- Board reads"))
        self.has_sentences(
            bullet,
            "- Board reads, except in an independent first pass (next bullet): `swarm_read()`, then a call "
            "with exactly the arguments in `next` until an answer has none.",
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
        self.assertEqual(wave_warnings(wave, (), joined), [MIXED_WAVE_WARNING.format(names="check, impl")])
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
