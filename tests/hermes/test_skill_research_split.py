"""Contract tests for Lead research split, early verifier pass, and auditable join."""

from __future__ import annotations

import tempfile
import unittest
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from swarm_board.core import projection
from swarm_board.core.board import SwarmBoard
from swarm_board.core.models import (
    MemberRecord,
    MemberRole,
    MemberSpec,
    MessageDraft,
    RunBinding,
    SwarmSpec,
    ValidationError,
    WorkspacePolicy,
    validate_member_name,
    validate_plan,
)
from swarm_board.hermes.config import SwarmSettings
from swarm_board.hermes.tools import wave_warnings
from tests.hermes.test_skills_acceptance_closeout import read_skill, section_body

T0 = 1_700_000_000


@dataclass(frozen=True, slots=True)
class _Replacement:
    """One literal coordinator skill prompt replacement under contract."""

    key: str
    skill: str
    minus: str
    plus: str
    unextended_context: str | None = None
    unextended_line: str | None = None


E1_REPLACEMENTS: tuple[_Replacement, ...] = (
    _Replacement(
        key="L:26",
        skill="coordinator",
        minus="- Separable work: **2 to 5 workers**, each a vertical slice with its own files.",
        plus=(
            "- For read-only research count independent questions, datasets or date windows."
            " For \u201clatest N\u201d needing separate archive searches, launch two collectors together for"
            " adjacent, non-overlapping windows. Collect every eligible row, not half per window."
            " Use one collector if one reliable lookup suffices."
        ),
    ),
    _Replacement(
        key="L:36",
        skill="coordinator",
        minus="threads by outcome, not by Member.",
        plus=(
            "threads by outcome, not by Member or stage. Keep one verified list in one thread, one task "
            "per slice. Keep job or window labels short: `plan` gives the word counts."
        ),
    ),
    _Replacement(
        key="L:43",
        skill="coordinator",
        minus="   - **Scope.** Owned and forbidden paths.",
        plus=(
            "   - **Scope.** Owned and forbidden paths. For read-only research put bounds, exclusions,"
            " shared row key/fields, URL per row, next actor and \u201cno file writes\u201d in the public"
            " brief."
        ),
        unextended_context="   - **Scope.** Owned and forbidden paths.\n",
        unextended_line="   - **Scope.** Owned and forbidden paths.",
    ),
)

E2_REPLACEMENTS: tuple[_Replacement, ...] = (
    _Replacement(
        key="L:67",
        skill="coordinator",
        minus=(
            "A verifier dispatched in the same call as the producers cannot react to their work, and"
            " `swarm_admin` warns about such a Wave. Dispatch producers, end your turn, and dispatch"
            " verifiers in a new call once the producers' results arrive."
        ),
        plus=(
            "- For dependent review, dispatch verifiers you lead in a new call after delivery. An"
            " independent first pass alongside producers needs `continue` and a brief that "
            "mentions no producer.\n- In its task give the verifier only the contract post numbers"
            " to read: its brief and all shared parts. For code it prepares one check per "
            "criterion from the contract alone, without reading producer output.\n- For uncertain "
            "research coverage with a separate source and `continue` available, start a "
            "`verifier` in the collectors\u2019 call. It builds an independent list from that source.\n"
            "- End either first pass with only a `[checkpoint]` to `@coordinator` saying "
            "“comparison pending”. End the turn without a verdict."
        ),
    ),
    _Replacement(
        key="L:68",
        skill="coordinator",
        minus=(
            "two `worker` Members in one checkout collide on git locks and build caches,"
            " and `swarm_admin` warns."
        ),
        plus=(
            "- With `delegation.worktree_isolation: false` (default), writers can collide on git "
            "locks and build caches. Warnings infer writes and dependencies from roles. Run "
            "read-only searches together only after ruling out shared writes."
        ),
    ),
    _Replacement(
        key="V:16",
        skill="verifier",
        minus="Find each producer's `[done]` post",
        plus="For the verdict, find each producer's `[done]` post",
    ),
    _Replacement(
        key="V:17",
        skill="verifier",
        minus="- Never poll. Read when you start and before you finish, post `[done]`, end your turn.",
        plus=(
            "- Never poll. If briefed for an independent first pass, read only the contract posts your task"
            " names by number, your brief included, with `swarm_read(seqs=[...])`; drain the Board only when"
            " the Lead resumes you for the verdict. Check sources now without relying on producer output."
            " For code, prepare one check per acceptance criterion from the contract alone, without reading"
            " producer output. Then post only `[checkpoint]` with evidence, gaps and \u201ccomparison"
            " pending\u201d to `@coordinator`, and end this turn."
            " Verification is unfinished: omit the completion marker entirely and give no verdict until"
            " the Lead resumes you with the deliveries. Otherwise read at start and before returning, and"
            " finish as below."
        ),
    ),
    _Replacement(
        key="V:38",
        skill="verifier",
        minus="Post `[done]` with your verdict",
        plus="Only after comparison: post `[done]` with your verdict",
    ),
)

E3_REPLACEMENTS: tuple[_Replacement, ...] = (
    _Replacement(
        key="L:82 (artifact)",
        skill="coordinator",
        minus="Check the exact artifact (commit or worktree named in `[done]`)",
        plus=(
            "Check the exact artifact (commit or worktree named in `[done]`) for code or the exact cited"
            " table and source links for research"
        ),
        unextended_context="Check the exact artifact (commit or worktree named in `[done]`),",
    ),
    _Replacement(
        key="L:82 (merge)",
        skill="coordinator",
        minus="report verified, failed, and not exercised separately.",
        plus=(
            "report verified, failed, and not exercised separately.\n- For “latest N” the Lead "
            "owns the merge: reconcile cited rows and checks, deduplicate by event, sort by "
            "actual date, check gaps and cutoff, extend the older window if short, take N and "
            "recompute totals. Cite accessible sources; disclose unresolved rows or shortfalls "
            "instead of claiming verification."
        ),
        unextended_context="report verified, failed, and not exercised separately.\n\n",
    ),
    _Replacement(
        key="W:27",
        skill="worker",
        minus="naming the delivery commit or worktree",
        plus=(
            "For code, name the delivery commit or worktree. For research, give exact rows and "
            "source URLs in a compact post, cited posts or an approved artifact."
        ),
        unextended_context="naming the delivery commit or worktree and citing",
    ),
    _Replacement(
        key="V:19",
        skill="verifier",
        minus="## What you check",
        plus=(
            "## What you check\n\n"
            "For research verdicts replace steps 1\u20132: identify the exact candidate by its cited"
            " deliveries and ordered row keys or artifact, compare every selected row and check omissions"
            " and exclusions against independent sources. Cite row keys and URLs instead of file"
            " locations. No Git revision is required."
        ),
        unextended_context="## What you check\n\n1. ",
    ),
)

ALL_REPLACEMENTS: tuple[_Replacement, ...] = (*E1_REPLACEMENTS, *E2_REPLACEMENTS, *E3_REPLACEMENTS)

MIXED_WAVE_WARNING = (
    "If you dispatch {names} in one delegate_task call, "
    "you mix producer (worker) and verifier Members while "
    "delegation.independent_completions is false: delegate_task holds every completion until "
    "the whole batch joins, so a verifier in this wave can only do the independent first pass "
    "(checks prepared from the contract, then comparison pending). If continue is unavailable, "
    "dispatch the verifier in a new call after delivery instead. Otherwise continue it only when the "
    "integrated delivery and any required checkout are ready. Independent completions apply only to "
    "background dispatches, one result per group."
)
SHARED_CHECKOUT_WARNING = (
    "If you dispatch these Members in one delegate_task call, "
    "2 writer Members (earlier, recent) will write to the same checkout "
    "while delegation.worktree_isolation is false, which risks git lock and build-cache "
    'collisions. Choose one: declare disjoint write sets (workspace_policy "paths" with '
    "owned_paths for every writer), dispatch one writer per wave, create a git worktree per writer "
    'and declare it (workspace_policy "worktree"), or enable delegation.worktree_isolation.'
)


def _added_delta(minus: str, plus: str) -> str:
    """Return the newly introduced substring when replacing ``minus`` with ``plus``."""
    prefix = 0
    limit = min(len(minus), len(plus))
    while prefix < limit and minus[prefix] == plus[prefix]:
        prefix += 1
    suffix = 0
    remaining = limit - prefix
    while suffix < remaining and minus[len(minus) - 1 - suffix] == plus[len(plus) - 1 - suffix]:
        suffix += 1
    return plus[prefix : len(plus) - suffix]


def _unique_bullet(section: str, predicate_label: str, needle: str) -> str:
    bullets = [line for line in section.splitlines() if line.startswith("- ") and needle in line]
    if len(bullets) != 1:
        raise AssertionError(f"Expected one bullet matching {predicate_label!r}; found {bullets!r}")
    return bullets[0]


def _member(
    name: str,
    role: MemberRole,
    *,
    workspace_policy: WorkspacePolicy = "inherit",
) -> MemberRecord:
    return MemberRecord(
        swarm_id="sw_research",
        name=name,
        role=role,
        option_hint=None,
        workspace_policy=workspace_policy,
        owned_paths=(),
        brief_seq=None,
        run_state="planned",
        subagent_id=None,
        child_session_id=None,
        killed_at=None,
        created_at=T0,
        updated_at=T0,
    )


class TestSkillResearchSplitReplacements(unittest.TestCase):
    """AC 1: all 12 literal E1-E3 replacements are applied cleanly across the three SKILL.md files."""

    def _assert_replacements(self, specs: tuple[_Replacement, ...]) -> None:
        for spec in specs:
            text = read_skill(spec.skill)
            with self.subTest(key=spec.key, skill=spec.skill):
                self.assertEqual(
                    text.count(spec.plus),
                    1,
                    f"{spec.key} ({spec.skill}): expected exact `+` fragment once",
                )
                if spec.minus not in spec.plus:
                    self.assertNotIn(
                        spec.minus,
                        text,
                        f"{spec.key} ({spec.skill}): `-` fragment still present",
                    )
                else:
                    remainder = text.replace(spec.plus, "", 1)
                    self.assertNotIn(
                        spec.minus,
                        remainder,
                        f"{spec.key} ({spec.skill}): extra `-` fragment remains",
                    )
                    self.assertIsNotNone(spec.unextended_context, f"{spec.key}: missing base context guard")
                    if spec.unextended_context is not None:
                        self.assertNotIn(
                            spec.unextended_context,
                            text,
                            f"{spec.key} ({spec.skill}): un-extended base context remains",
                        )
                    if spec.unextended_line is not None:
                        self.assertNotIn(
                            spec.unextended_line,
                            text.splitlines(),
                            f"{spec.key} ({spec.skill}): un-extended base line remains",
                        )

    def test_e1_coordinator_research_unit_replacements(self) -> None:
        self._assert_replacements(E1_REPLACEMENTS)

    def test_e2_independent_verifier_first_pass_replacements(self) -> None:
        self._assert_replacements(E2_REPLACEMENTS)

    def test_e3_auditable_join_replacements(self) -> None:
        self._assert_replacements(E3_REPLACEMENTS)
        code_only = "For code, name the delivery commit or worktree."
        self.assertEqual(read_skill("worker").count(code_only), 1, "W:27 (worker): extra code half")


class TestSkillResearchSplitNoDoneInFirstPass(unittest.TestCase):
    """AC 2: E1-E3 additions and first-pass instructions never emit `[done]` and respect projection."""

    def test_e1_e3_added_deltas_contain_no_done_token(self) -> None:
        for spec in ALL_REPLACEMENTS:
            text = read_skill(spec.skill)
            delta = _added_delta(spec.minus, spec.plus)
            with self.subTest(key=spec.key, skill=spec.skill):
                self.assertEqual(
                    text.count(spec.plus),
                    1,
                    f"{spec.key} ({spec.skill}): `+` fragment not applied",
                )
                self.assertTrue(delta, f"{spec.key}: expected non-empty added delta")
                self.assertNotIn(
                    projection.DONE_MARKER,
                    delta.lower(),
                    f"{spec.key} ({spec.skill}): added text must not contain {projection.DONE_MARKER!r}",
                )

        what_you_check = section_body(read_skill("verifier"), "## What you check")
        intro, sep, _ = what_you_check.partition("\n\n1. ")
        with self.subTest(key="V:19_intro", skill="verifier"):
            self.assertTrue(sep, "Expected research intro paragraph before step 1 in verifier skill")
            self.assertNotIn(projection.DONE_MARKER, intro.lower())

    def test_verifier_first_pass_bullet_and_projection_checkpoint_trap(self) -> None:
        with self.subTest(check="projection_checkpoint_trap"):
            checkpoint_post = (
                f"{projection.CHECKPOINT_MARKER} independent calendar checked (20 rows); "
                "comparison pending. @coordinator"
            )
            trap_post = (
                f"{projection.CHECKPOINT_MARKER} independent calendar checked; "
                f"comparison pending, not {projection.DONE_MARKER}. @coordinator"
            )
            self.assertNotIn(projection.DONE_MARKER, checkpoint_post.lower())
            self.assertIn(projection.DONE_MARKER, trap_post.lower())

            with tempfile.TemporaryDirectory(prefix="swarm-board-agy329-", dir="/var/tmp") as tmp:
                board = SwarmBoard(Path(tmp) / "swarm.db", clock=lambda: float(T0))
                swarm = board.create_swarm(
                    SwarmSpec(
                        title="Checkpoint trap",
                        lead_session_id="lead-1",
                        lead_conversation_id="conv-1",
                        members=(
                            MemberSpec(name="check-ok", role="verifier"),
                            MemberSpec(name="check-trap", role="verifier"),
                        ),
                    )
                )
                for name, post_text in (("check-ok", checkpoint_post), ("check-trap", trap_post)):
                    board.bind_member_run(
                        swarm.id,
                        name,
                        RunBinding(subagent_id=f"sa-{name}", child_session_id=f"cs-{name}"),
                    )
                    board.post_message(swarm.id, MessageDraft(author=name, text=post_text))
                    board.finish_member_run(f"cs-{name}")
                snapshot = projection.read_snapshot(board.db, swarm.id)
                self.assertIsNotNone(snapshot)
                assert snapshot is not None
                overview = {row.name: row for row in projection.derive_overview(snapshot, now=T0)}
                self.assertEqual(
                    (overview["check-ok"].status, overview["check-ok"].rule),
                    ("review", "checkpoint_awaiting_review"),
                )
                self.assertEqual(
                    (overview["check-trap"].status, overview["check-trap"].rule),
                    ("review", "checkpoint_awaiting_review"),
                )

        with self.subTest(check="verifier_never_poll_bullet"):
            protocol = section_body(read_skill("verifier"), "## Protocol in short")
            bullet = _unique_bullet(protocol, "- Never poll.", "- Never poll.")
            self.assertNotIn(projection.DONE_MARKER, bullet.lower())
            self.assertIn(projection.CHECKPOINT_MARKER, bullet)
            self.assertIn("\u201ccomparison pending\u201d", bullet)

    def test_coordinator_batches_results_and_checks_deliveries_before_resume(self) -> None:
        keep_waves_apart = section_body(read_skill("coordinator"), "## Keep Waves apart")
        self.assertIn(
            "- By default (`delegation.independent_completions: false`) results arrive "
            "together after every task finishes. When offered, share a `group` for a joint "
            "decision. Give a task its own `group` only to act on its result immediately.",
            keep_waves_apart.splitlines(),
        )
        self.assertIn(
            "- Act on inline results now. After a background dispatch end your turn: results "
            "arrive in a new message. Before yielding, answer direct operator messages with "
            "progress and what returns next. Notifications need no reply.",
            keep_waves_apart.splitlines(),
        )
        self.assertIn(
            "- After each Wave read deliveries and status. Compare each declared gap with its "
            "criterion now. Check required behavior, not a suggested method. Verify numbers "
            "against the run.",
            section_body(read_skill("coordinator"), "## Check deliveries").splitlines(),
        )
        self.assertIn(
            "- Require all inputs and stable integration. Any required checkout must match "
            "with no open `paths` writer Runs there. Resume the `stopped` verifier with exact "
            "delivery numbers and the merged candidate or ordered row keys. Without "
            "`continue`, dispatch it now for the first time.",
            section_body(read_skill("coordinator"), "## Check deliveries").splitlines(),
        )

    def test_coordinator_first_pass_bullet_mentions_checkpoint_without_done_token(self) -> None:
        keep_waves_apart = section_body(read_skill("coordinator"), "## Keep Waves apart")
        bullet = _unique_bullet(
            keep_waves_apart,
            "first pass checkpoint",
            "End either first pass",
        )
        lowered = bullet.lower()
        self.assertNotIn(projection.DONE_MARKER, keep_waves_apart.lower())
        self.assertIn("checkpoint", lowered)
        self.assertIn("comparison pending", lowered)
        self.assertNotIn(projection.DONE_MARKER, lowered)


class TestResearchSplitPlanValidation(unittest.TestCase):
    """AC 4: validate_plan accepts the single-thread two-window + verifier example shape."""

    def test_validate_plan_accepts_research_split_example_shape(self) -> None:
        owners = ("recent", "earlier", "verifier")
        for owner in owners:
            self.assertEqual(validate_member_name(owner), owner)

        plan: dict[str, Any] = {
            "goal": {
                "title": "20 verified results",
                "summary": "Two non-overlapping archive windows plus an independent source check.",
            },
            "threads": [
                {
                    "title": "20 verified results",
                    "goal": "Reconcile 20 verified rows with cited sources",
                    "tasks": [
                        {"title": "recent", "owner": "recent"},
                        {"title": "earlier", "owner": "earlier"},
                        {"title": "Independent calendar and check", "owner": "verifier"},
                    ],
                }
            ],
        }
        normalized = validate_plan(plan)
        self.assertEqual(normalized, plan)
        self.assertEqual(len(normalized["threads"]), 1)
        thread = normalized["threads"][0]
        self.assertEqual(thread["title"], "20 verified results")
        self.assertEqual(
            [(task["title"], task["owner"]) for task in thread["tasks"]],
            [
                ("recent", "recent"),
                ("earlier", "earlier"),
                ("Independent calendar and check", "verifier"),
            ],
        )

        plain_goal_plan: dict[str, Any] = {"goal": "20 verified results", "threads": plan["threads"]}
        self.assertEqual(validate_plan(plain_goal_plan), plain_goal_plan)

        with self.assertRaises(ValidationError):
            validate_plan(
                {
                    "goal": "20 verified results",
                    "threads": [
                        {
                            "title": "20 verified results",
                            "tasks": [{"title": "recent", "owner": "recent", "status": "done"}],
                        }
                    ],
                }
            )


class TestResearchSplitWaveWarnings(unittest.TestCase):
    """AC 5: wave_warnings keeps exact counts and wording for two collectors plus one verifier."""

    def test_wave_warnings_matrix_for_two_collectors_and_verifier(self) -> None:
        wave = (
            _member("recent", "worker", workspace_policy="inherit"),
            _member("earlier", "worker", workspace_policy="inherit"),
            _member("verifier", "verifier", workspace_policy="inherit"),
        )
        mixed = MIXED_WAVE_WARNING.format(names="earlier, recent, verifier")
        cases: tuple[tuple[bool, bool, list[str]], ...] = (
            (False, False, [mixed, SHARED_CHECKOUT_WARNING]),
            (False, True, [mixed]),
            (True, False, [SHARED_CHECKOUT_WARNING]),
            (True, True, []),
        )
        for independent_completions, worktree_isolation, expected in cases:
            with self.subTest(
                independent_completions=independent_completions,
                worktree_isolation=worktree_isolation,
            ):
                settings = SwarmSettings(
                    independent_completions=independent_completions,
                    worktree_isolation=worktree_isolation,
                )
                actual = wave_warnings(wave, (), settings)
                self.assertEqual(len(actual), len(expected))
                self.assertEqual(actual, expected)


WORKER_POST_CAP_OLD = "- Never post more than 4096 bytes in one post; link files instead of pasting them."
WORKER_POST_CAP_NEW = (
    "- Never post more than 4096 bytes in one post. For code, link files instead of pasting them."
    " For research rows, post the table in `[checkpoint]` parts of at most 4096 bytes each, one per"
    " date window or row range, each repeating the row schema, then cite every part in your `[done]`."
)
COORDINATOR_POST_CAP_OLD = "- Keep posts short (at most 4096 bytes) and specific."
COORDINATOR_POST_CAP_NEW = (
    "- Keep posts and public briefs short (at most 4096 bytes each) and specific. A research table"
    " arrives in several `[checkpoint]` parts; the join reads every part the `[done]` cites."
)


class TestResearchTablesInBoardParts(unittest.TestCase):
    """D-57: research tables reach the Board in `[checkpoint]` parts of at most 4096 bytes."""

    def test_worker_posts_research_tables_in_cited_checkpoint_parts(self) -> None:
        text = read_skill("worker")
        self.assertNotIn(WORKER_POST_CAP_OLD, text.splitlines())
        bullet = _unique_bullet(section_body(text, "## Never"), "4096-byte cap", "4096 bytes")
        self.assertEqual(bullet, WORKER_POST_CAP_NEW)
        self.assertIn("For code, link files instead of pasting them.", bullet)
        self.assertIn(f"`{projection.CHECKPOINT_MARKER}` parts of at most 4096 bytes each", bullet)
        self.assertIn(f"cite every part in your `{projection.DONE_MARKER}`", bullet)

    def test_coordinator_join_reads_every_cited_part_and_caps_public_briefs(self) -> None:
        text = read_skill("coordinator")
        self.assertNotIn(COORDINATOR_POST_CAP_OLD, text.splitlines())
        bullet = _unique_bullet(section_body(text, "## Rules"), "4096-byte cap", "4096 bytes")
        self.assertEqual(bullet, COORDINATOR_POST_CAP_NEW)
        self.assertIn("public briefs short (at most 4096 bytes each)", bullet)
        self.assertIn(f"the join reads every part the `{projection.DONE_MARKER}` cites", bullet)


if __name__ == "__main__":
    unittest.main()
