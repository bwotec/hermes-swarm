"""Roster warnings describe a possible dispatch, not a decided Wave."""

from tests.hermes.test_skills_worker_handoffs import COORDINATOR_SKILL_PATH, parse_sections
from tests.hermes.test_tools import AdminTestCase


class TestConditionalWarnings(AdminTestCase):
    def test_enlist_names_only_the_members_affected_by_each_dispatch_condition(self) -> None:
        self.ctx.set_delegation(independent_completions=False, worktree_isolation=False)
        self.assertTrue(self.start([{"name": "scout", "role": "scout"}])["ok"])
        result = self.admin(
            {
                "action": "enlist",
                "members": [
                    {"name": "impl-1"},
                    {"name": "impl-2"},
                    {"name": "check", "role": "verifier"},
                    {"name": "search", "role": "scout"},
                ],
            }
        )
        self.assertTrue(result["ok"], result)
        for setting, opening in (
            ("independent_completions", "If you dispatch check, impl-1, impl-2 in one delegate_task call, "),
            (
                "worktree_isolation",
                "If you dispatch these Members in one delegate_task call, 2 writer "
                "Members (impl-1, impl-2) will write to the same checkout ",
            ),
        ):
            with self.subTest(setting=setting):
                (warning,) = [w for w in result["warnings"] if setting in w]
                self.assertTrue(warning.startswith(opening), warning)

    def test_coordinator_explains_when_to_ignore_roster_warnings(self) -> None:
        sections = parse_sections(COORDINATOR_SKILL_PATH.read_text(encoding="utf-8"))
        self.assertIn(
            "3. Resolve every warning and read every note before dispatch. Mixed-role and "
            "shared-checkout warnings concern one call, not separate non-overlapping calls. "
            "Check unowned tasks by `thread/task`.",
            sections["Start: one call, then one dispatch"].splitlines(),
        )
