"""Write sets: the overlap rule, refused entry forms and the git owner (pure, no storage)."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from swarm_board.core.board import SwarmBoard
from swarm_board.core.models import (
    ConflictError,
    MemberSpec,
    ReadQuery,
    RunBinding,
    SwarmSpec,
    ValidationError,
)
from swarm_board.core.write_sets import check_disjoint, git_owner, validate_write_set

LEAD = "lead-409"


class TestRefusedEntries(unittest.TestCase):
    def test_each_refused_entry_form_names_the_member_and_the_place_of_the_entry(self) -> None:
        cases = {
            "": "empty",
            "   ": "empty",
            "./": "empty",
            "/etc/passwd": "absolute",
            "src/../secrets": "..",
            "..": "..",
            "src/*.py": "glob",
            "src/a?": "glob",
            "src/[ab]": "glob",
        }
        for entry, reason in cases.items():
            with self.subTest(entry=entry):
                with self.assertRaises(ValidationError) as raised:
                    validate_write_set("impl-1", ("src/a", entry))
                message = str(raised.exception)
                self.assertIn("impl-1", message)
                self.assertIn("owned_paths[1]", message)
                if entry != "..":  # the reason names that segment itself
                    self.assertNotIn(repr(entry), message)
                self.assertIn(reason, message)

    def test_paths_member_with_empty_write_set_is_refused(self) -> None:
        with self.assertRaises(ValidationError) as raised:
            validate_write_set("impl-1", ())
        self.assertIn("impl-1", str(raised.exception))
        self.assertIn("empty write set", str(raised.exception))

    def test_plain_relative_entries_are_accepted(self) -> None:
        validate_write_set("impl-1", ("src/a", "./docs/", "tests//core/", ".git/", "build"))


class TestOverlapRule(unittest.TestCase):
    def assertOverlap(self, a: tuple[str, ...], b: tuple[str, ...], *names: str) -> None:
        with self.assertRaises(ConflictError) as raised:
            check_disjoint((("impl-1", a), ("impl-2", b)))
        message = str(raised.exception)
        for name in ("@impl-1", "@impl-2", *names):
            self.assertIn(name, message)

    def assertDisjoint(self, a: tuple[str, ...], b: tuple[str, ...]) -> None:
        check_disjoint((("impl-1", a), ("impl-2", b)))

    def test_equal_entries_overlap(self) -> None:
        self.assertOverlap(("src/a",), ("src/a",), "'src/a'")

    def test_parent_and_child_overlap_in_both_orders(self) -> None:
        self.assertOverlap(("src",), ("src/a/b.py",), "'src'", "'src/a/b.py'")
        self.assertOverlap(("src/a/b.py",), ("src",), "'src'", "'src/a/b.py'")

    def test_siblings_sharing_a_name_prefix_do_not_overlap(self) -> None:
        self.assertDisjoint(("src/a",), ("src/ab",))
        self.assertDisjoint(("src/a.py",), ("src/a.pyc",))

    def test_letter_case_is_ignored(self) -> None:
        self.assertOverlap(("Src/A",), ("src/a/x.py",), "'Src/A'", "'src/a/x.py'")

    def test_entries_are_normalised_before_comparison(self) -> None:
        self.assertOverlap(("./src//a/",), ("src/a",), "'./src//a/'", "'src/a'")
        self.assertOverlap(("src/./a",), ("src/a/b",))

    def test_entries_of_one_member_may_nest(self) -> None:
        check_disjoint((("impl-1", ("src", "src/a")),))

    def test_disjoint_sets_of_many_members_pass(self) -> None:
        check_disjoint(
            (
                ("impl-1", ("src/a", ".git/")),
                ("impl-2", ("src/b", "tests/b")),
                ("impl-3", ("docs",)),
            )
        )


class TestGitOwner(unittest.TestCase):
    def test_the_member_whose_write_set_contains_dot_git_owns_git(self) -> None:
        sets = (("impl-1", ("src/a",)), ("impl-2", ("src/b", "./.git/")))
        self.assertEqual(git_owner(sets), "impl-2")

    def test_no_member_claims_git(self) -> None:
        self.assertIsNone(git_owner((("impl-1", ("src/a",)),)))
        self.assertIsNone(git_owner((("impl-1", (".github/",)),)))

    def test_two_claims_on_dot_git_overlap(self) -> None:
        with self.assertRaises(ConflictError) as raised:
            check_disjoint((("impl-1", (".git/",)), ("impl-2", (".GIT",))))
        self.assertIn("@impl-1", str(raised.exception))
        self.assertIn("@impl-2", str(raised.exception))


def _paths(name: str, *entries: str, brief: str | None = None) -> MemberSpec:
    return MemberSpec(name=name, workspace_policy="paths", owned_paths=entries, brief=brief)


class TestBoardRefusesOverlaps(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-409-", dir="/var/tmp")
        self.board = SwarmBoard(Path(self._tmpdir.name) / "swarm.db", clock=lambda: 1_700_000_000.0)

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def start(self, *members: MemberSpec) -> str:
        spec = SwarmSpec(title="t", lead_session_id=LEAD, lead_conversation_id="conv", members=members)
        return self.board.create_swarm(spec).id

    def state(self, swarm_id: str) -> tuple[object, ...]:
        """Roster, Board, History and Cursors: everything a refused call must leave unchanged."""
        return (
            self.board.get_swarm(swarm_id),
            self.board.list_members(swarm_id),
            self.board.read_messages(swarm_id, query=ReadQuery(since=0, advance_cursor=False)).messages,
            self.board.list_audit_events(swarm_id=swarm_id),
            self.board.list_cursors(swarm_id),
        )

    def test_start_refuses_overlapping_write_sets_and_creates_nothing(self) -> None:
        with self.assertRaises(ConflictError) as raised:
            self.start(_paths("impl-1", "src", brief="a"), _paths("impl-2", "src/b", brief="b"))
        for part in ("@impl-1", "'src'", "@impl-2", "'src/b'"):
            self.assertIn(part, str(raised.exception))
        self.assertEqual(self.board.list_swarms(), ())
        self.assertEqual(self.board.list_audit_events(), ())

    def test_start_refuses_an_empty_paths_write_set_and_creates_nothing(self) -> None:
        with self.assertRaises(ValidationError) as raised:
            self.start(_paths("impl-1"))
        self.assertIn("@impl-1", str(raised.exception))
        self.assertEqual(self.board.list_swarms(), ())

    def test_start_refuses_a_refused_entry_form(self) -> None:
        with self.assertRaises(ValidationError):
            self.start(_paths("impl-1", "src/*.py"))
        self.assertEqual(self.board.list_swarms(), ())

    def test_enlist_refuses_overlap_with_the_roster_and_changes_nothing(self) -> None:
        sid = self.start(_paths("impl-1", "src/a", ".git/", brief="first"))
        before = self.state(sid)
        for clash in (_paths("impl-2", "SRC/A/x.py", brief="second"), _paths("impl-2", ".git")):
            with self.subTest(entries=clash.owned_paths):
                with self.assertRaises(ConflictError) as raised:
                    self.board.enlist_members(sid, (_paths("doc-1", "docs", brief="docs"), clash))
                self.assertIn("@impl-1", str(raised.exception))
                self.assertIn("@impl-2", str(raised.exception))
                self.assertEqual(self.state(sid), before)

    def test_enlist_refuses_an_empty_paths_write_set_and_changes_nothing(self) -> None:
        sid = self.start(_paths("impl-1", "src/a"))
        before = self.state(sid)
        with self.assertRaises(ValidationError):
            self.board.enlist_members(sid, (_paths("impl-2"),))
        self.assertEqual(self.state(sid), before)

    def test_overlap_with_a_stopped_member_is_refused(self) -> None:
        sid = self.start(_paths("impl-1", "src/a"))
        binding = RunBinding(subagent_id="sa-0-a", child_session_id="child-a", parent_session_id=LEAD)
        self.board.bind_member_run(sid, "impl-1", binding)
        self.board.finish_member_run("child-a")
        member = self.board.get_member(sid, "impl-1")
        self.assertEqual(member.run_state if member else None, "stopped")
        with self.assertRaises(ConflictError):
            self.board.enlist_members(sid, (_paths("impl-2", "src/a"),))

    def test_overlap_with_a_killed_member_is_accepted(self) -> None:
        sid = self.start(_paths("impl-1", "src/a"))
        self.board.kill_member(sid, "impl-1")
        enlisted = self.board.enlist_members(sid, (_paths("impl-2", "src/a"),))
        self.assertEqual([m.owned_paths for m in enlisted], [("src/a",)])

    def test_inherit_and_worktree_owned_paths_are_stored_and_not_checked(self) -> None:
        sid = self.start(
            MemberSpec(name="impl-1", owned_paths=("src/*",)),
            MemberSpec(name="impl-2", workspace_policy="worktree", owned_paths=("src",)),
            _paths("impl-3", "src/a"),
        )
        stored = {m.name: m.owned_paths for m in self.board.list_members(sid)}
        self.assertEqual(stored["impl-1"], ("src/*",))
        self.assertEqual(stored["impl-2"], ("src",))
        self.assertEqual(stored["impl-3"], ("src/a",))


if __name__ == "__main__":
    unittest.main()
