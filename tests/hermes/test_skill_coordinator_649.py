"""Coordinator budget, linked references and the rules needed without them."""

from tests.hermes.test_skills import MAX_SKILL_LINES, REPO_ROOT
from tests.hermes.test_skills_acceptance_closeout import _SkillCase


class TestCoordinatorGuide(_SkillCase):
    skill = "coordinator"

    def test_main_file_budget(self) -> None:
        path = REPO_ROOT / "skills/coordinator/SKILL.md"
        self.assertLessEqual(len(path.read_bytes()), 21_000)
        self.assertLessEqual(len(self.text.splitlines()), MAX_SKILL_LINES)

    def test_links_and_fallbacks(self) -> None:
        manifest = REPO_ROOT / "release/public-manifest.txt"
        for name in ("decisions", "later-waves"):
            path = f"skills/coordinator/references/{name}.md"
            if manifest.is_file():  # The public export omits its build manifest.
                self.assertIn(path, manifest.read_text(encoding="utf-8").splitlines())
            self.assertTrue((REPO_ROOT / path).is_file())
        self.has_sentences(
            self.section("## Start: one call, then one dispatch"),
            "   - Before `enlist`, Plan revision, freeing seats or handling a Reject cap, load "
            '`skill_view(name="swarm-board:coordinator", file_path="references/later-waves.md")`. '
            "Before enlist, reclaim unused seats only after securing delivery. Preserve IDs, "
            "check ownership, cite history and resolve warnings. If unavailable, defer that step.",
        )

        self.has_sentences(
            self.section("## While the Swarm runs"),
            "- For a choice, answer, check or context request load "
            '`skill_view(name="swarm-board:coordinator", file_path="references/decisions.md")`. '
            'If unavailable, defer that action. Use `swarm_admin(action="ask")` for choices that '
            "can wait and `clarify` only when blocked this turn.",
        )

    def test_reserve_seats_and_define_write_sets_before_dispatch(self) -> None:
        self.has_sentences(
            self.section("## Size the Waves"),
            "- At most `max_live_members` Members per Swarm (default 20). Count stopped Members "
            "until killed. Exclude the Lead, sub-coordinators and Members waiting on children they "
            "started.",
            "- Reserve seats for checks and fixes. Respect batch, concurrency and nesting depth "
            "limits. You start Members unless `next_step` names another Member to do it.",
        )

        self.has_sentences(
            self.section("## Before you start"),
            '- For disjoint writers use `workspace_policy: "paths"` with literal '
            "checkout-relative `owned_paths`. No globs or absolute paths. The plugin refuses "
            "overlaps. Whoever owns `.git/` owns git; otherwise you do.",
            "- In a shared checkout, use one writer per Wave for shared files. For each extra "
            'writer create a git worktree, declare `workspace_policy: "worktree"` and give its '
            "path and base commit in the task.",
            "- Or ask the operator to enable `delegation.worktree_isolation`. Check each "
            "working directory: only git checkouts on the local terminal backend qualify. "
            "Elsewhere or on creation failure Hermes silently shares the checkout.",
        )

        self.has_sentences(
            self.section("## Write the contract"),
            "- Members cannot read the Plan with their tools. Keep posts and briefs Board-safe: "
            "no secrets or full private instructions. Cite one shared contract in a Board post or "
            "permitted file. Give each Member its own slice:",
            "   - **Inputs.** Verified files, outputs, posts, decisions, repository rules and "
            "earliest safe start. Mark missing inputs unknown and distinguish files to create. "
            "Name changed and dependent tests.",
            "- Before dispatch record owned and forbidden paths, verified base SHA, git owner and"
            " real worktree path for each writer in its task and on the Board. Ownership never "
            "sets scope.",
            "- Include allowed fixture changes and generated outputs (builds, caches, lock files, "
            "snapshots). Name a separate scratch directory per Member within permitted locations. "
            "Remove only what you created. Keep deliveries until accepted.",
        )

    def test_recover_context_and_reconcile_changes(self) -> None:
        self.has_sentences(
            self.section("## While the Swarm runs"),
            "- After compaction or interruption reload `swarm-board:coordinator` and constraints."
            " Reread requests, posts, status and citations first. Verify uncertain writes before "
            "retrying.",
            "- Post contract or base changes by key to each affected @name. Update briefs or criteria "
            "if authorized. Check status. Steer affected running Members with "
            '`delegate_task(action="steer", ...)`. Continue stopped ones if supported or give a fresh '
            "bounded assignment.",
        )

        self.has_sentences(
            self.section("## Check deliveries"),
            "- After each Wave read deliveries and status. Compare each declared gap with its "
            "criterion now. Check required behavior, not a suggested method. Verify numbers "
            "against the run.",
            "- Integrate only a stable `[done]` naming the commit or worktree, or the checkout "
            "and changed files for a writer without git ownership. Pin the accepted base and "
            "final revision before review. Recheck affected interfaces and consumers after "
            "rebasing. Launch newly ready work.",
            "- Check verdict author, role, Run and revision. One producer proves the whole task. "
            "Several slices need a cross-slice check. Risk or operator request justifies a "
            "separate verifier at any size.",
        )

        self.has_sentences(
            self.section("## Resume, retire, close"),
            "- To accept, post `ACCEPT @name` on its own line. Secure the delivery before you "
            '**retire a Member for good** with `swarm_admin(action="kill", member=...)`. Never '
            "reuse its name. If the retired Member led others, check `status` for open Runs first. "
            'Make the returned `delegate_task(action="stop", subagent_id=...)` call only if present '
            "and safe for them too.",
            "- For a committed summary fill every placeholder from actual checks, inspect stray "
            "generated files and verify the commit before close.",
        )
