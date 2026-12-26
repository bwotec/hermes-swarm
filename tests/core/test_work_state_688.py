"""What stays in the line of a Member once GitHub answered."""

from __future__ import annotations

import unittest
from collections.abc import Sequence
from typing import Any

from swarm_board.core.models import MemberRole
from swarm_board.core.work_refs import WorkRef
from swarm_board.core.work_state import (
    CommitFact,
    IssueFact,
    PullFact,
    WorkFact,
    WorkFacts,
    WorkKey,
    settled,
)

REPO = "acme/app"
JOINED = 1_000
OWN, BASE = "9f1df0b" + "0" * 33, "1c95b77" + "0" * 33


def issue(number: int, repo: str = REPO) -> WorkRef:
    return WorkRef("issue", number, repo)


def pull(number: int, repo: str = REPO) -> WorkRef:
    return WorkRef("pull_request", number, repo)


def commit(sha: str = OWN[:7]) -> WorkRef:
    return WorkRef("commit", sha, REPO)


def issue_fact(number: int, *pulls: PullFact, closed_at: int | None = None) -> IssueFact:
    state: Any = "open" if closed_at is None else "closed"
    return IssueFact(repo=REPO, number=number, state=state, title="", closed_at=closed_at, pulls=pulls)


def pull_fact(number: int, *, closed_at: int | None = None, repo: str = REPO) -> PullFact:
    state: Any = "open" if closed_at is None else "merged"
    return PullFact(repo=repo, number=number, state=state, title="", closed_at=closed_at)


def commit_fact(*pulls: PullFact, sha: str = OWN, at: int | None = JOINED + 5) -> CommitFact:
    return CommitFact(repo=REPO, sha=sha, title="", at=at, pulls=pulls)


def known(*facts: WorkFact) -> dict[WorkKey, WorkFact | None]:
    return {(REPO, fact.sha[:7] if isinstance(fact, CommitFact) else fact.number): fact for fact in facts}


class _LineCase(unittest.TestCase):
    def line(
        self,
        refs: Sequence[WorkRef],
        facts: WorkFacts,
        *,
        brief: Sequence[WorkRef] = (),
        role: MemberRole = "worker",
    ) -> list[str]:
        """The line as `kind value`, with `?` behind an item that GitHub did not answer about."""
        shown = []
        for item in settled(refs, facts, brief=brief, role=role, joined_at=JOINED):
            if isinstance(item, WorkRef):
                shown.append(f"{item.kind} {item.value}?")
            elif isinstance(item, CommitFact):
                shown.append(f"commit {item.sha[:7]}")
            else:
                shown.append(f"{'issue' if isinstance(item, IssueFact) else 'pull'} {item.number}")
        return shown


class TestPullRequestsThatNoPostNames(_LineCase):
    def test_the_pull_request_that_closes_the_issue_joins_the_line(self) -> None:
        self.assertEqual(
            self.line([issue(12)], known(issue_fact(12, pull_fact(40)))), ["issue 12", "pull 40"]
        )

    def test_the_pull_request_that_holds_the_commit_joins_when_it_is_another_one(self) -> None:
        facts = known(issue_fact(12, pull_fact(40)), commit_fact(pull_fact(41)))
        self.assertEqual(
            self.line([issue(12), commit()], facts), ["issue 12", "pull 40", "pull 41", "commit 9f1df0b"]
        )

    def test_a_commit_in_a_pull_request_of_the_line_brings_no_other_one(self) -> None:
        facts = known(issue_fact(12, pull_fact(40)), commit_fact(pull_fact(41), pull_fact(40)))
        self.assertEqual(self.line([issue(12), commit()], facts), ["issue 12", "pull 40", "commit 9f1df0b"])

    def test_a_named_pull_request_that_was_not_answered_takes_what_the_issue_says_of_it(self) -> None:
        facts = known(issue_fact(12, pull_fact(40)))
        self.assertEqual(self.line([pull(40), issue(12)], facts), ["pull 40", "issue 12"])

    def test_a_commit_names_the_pull_request_that_the_line_shows(self) -> None:
        facts = known(issue_fact(12, pull_fact(40)), commit_fact(pull_fact(41), pull_fact(40)))
        line = settled([issue(12), commit()], facts, brief=(), role="worker", joined_at=JOINED)
        self.assertEqual(
            [[p.number for p in item.pulls] for item in line if isinstance(item, CommitFact)], [[40]]
        )

    def test_a_commit_names_the_pull_request_that_it_brought_and_not_the_old_one(self) -> None:
        for named in ([], [issue(12)]):
            with self.subTest(named=named):
                facts = known(
                    issue_fact(12, pull_fact(22)),
                    commit_fact(pull_fact(11, closed_at=JOINED - 1), pull_fact(22)),
                )
                line = settled([*named, commit()], facts, brief=(), role="worker", joined_at=JOINED)
                self.assertEqual([item.number for item in line if isinstance(item, PullFact)], [22])
                self.assertEqual(
                    [[p.number for p in item.pulls] for item in line if isinstance(item, CommitFact)], [[22]]
                )

    def test_a_pull_request_of_another_repository_stays_apart(self) -> None:
        facts = known(issue_fact(12, pull_fact(40, repo="acme/docs")), pull_fact(40))
        self.assertEqual(self.line([issue(12), pull(40)], facts), ["issue 12", "pull 40", "pull 40"])


class TestWorkFromBeforeTheMember(_LineCase):
    def test_what_was_closed_before_the_member_joined_goes(self) -> None:
        facts = known(issue_fact(12, closed_at=JOINED - 1), pull_fact(40, closed_at=JOINED - 1))
        self.assertEqual(self.line([issue(12), pull(40)], facts), [])

    def test_what_was_closed_later_stays(self) -> None:
        facts = known(issue_fact(12, closed_at=JOINED), pull_fact(40, closed_at=JOINED + 1))
        self.assertEqual(self.line([issue(12), pull(40)], facts), ["issue 12", "pull 40"])

    def test_what_the_brief_names_stays(self) -> None:
        facts = known(issue_fact(12, closed_at=JOINED - 1), pull_fact(40, closed_at=JOINED - 1))
        brief = [issue(12, "Acme/App"), pull(40)]
        self.assertEqual(self.line([issue(12), pull(40)], facts, brief=brief), ["issue 12", "pull 40"])

    def test_an_old_pull_request_does_not_come_back_through_its_issue_or_its_commit(self) -> None:
        old = pull_fact(40, closed_at=JOINED - 1)
        facts = known(issue_fact(12, old), commit_fact(old))
        self.assertEqual(self.line([issue(12), commit()], facts), ["issue 12", "commit 9f1df0b"])

    def test_an_issue_that_goes_brings_no_pull_request(self) -> None:
        facts = known(issue_fact(12, pull_fact(40), closed_at=JOINED - 1))
        self.assertEqual(self.line([issue(12)], facts), [])

    def test_a_commit_of_a_worker_that_is_older_is_its_base(self) -> None:
        facts = known(commit_fact(pull_fact(40), at=JOINED - 1))
        self.assertEqual(self.line([commit()], facts), [])

    def test_a_commit_of_the_same_second_or_without_a_time_stays(self) -> None:
        for at in (JOINED, None):
            with self.subTest(at=at):
                self.assertEqual(self.line([commit()], known(commit_fact(at=at))), ["commit 9f1df0b"])


class TestVerifier(_LineCase):
    def test_a_commit_must_be_in_a_pull_request_of_the_line(self) -> None:
        reviewed = known(issue_fact(12, pull_fact(40)), commit_fact(pull_fact(40), at=JOINED - 1))
        self.assertEqual(
            self.line([issue(12), commit()], reviewed, role="verifier"),
            ["issue 12", "pull 40", "commit 9f1df0b"],
        )
        elsewhere = known(issue_fact(12, pull_fact(40)), commit_fact(pull_fact(41)))
        self.assertEqual(
            self.line([issue(12), commit()], elsewhere, role="verifier"), ["issue 12", "pull 40"]
        )

    def test_a_commit_alone_brings_no_pull_request(self) -> None:
        self.assertEqual(self.line([commit()], known(commit_fact(pull_fact(40))), role="verifier"), [])


class TestScout(_LineCase):
    def test_a_scout_gets_only_what_is_named(self) -> None:
        facts = known(issue_fact(12, pull_fact(40)))
        self.assertEqual(self.line([issue(12)], facts, role="scout"), ["issue 12"])


class TestWhatGitHubDoesNotSay(_LineCase):
    def test_what_github_does_not_know_goes_alone(self) -> None:
        facts = {**known(issue_fact(12)), (REPO, 13): None, (REPO, OWN[:7]): None}
        self.assertEqual(self.line([issue(12), issue(13), commit()], facts), ["issue 12"])

    def test_what_was_not_answered_stays_as_it_was(self) -> None:
        for role in ("worker", "verifier"):
            with self.subTest(role=role):
                self.assertEqual(
                    self.line([issue(12), pull(40), commit()], {}, role=role),
                    ["issue 12?", "pull_request 40?", "commit 9f1df0b?"],
                )

    def test_github_decides_whether_a_number_is_a_pull_request(self) -> None:
        self.assertEqual(self.line([issue(40), pull(40)], known(pull_fact(40))), ["pull 40"])

    def test_an_issue_and_a_pull_request_of_one_number_both_stay_without_an_answer(self) -> None:
        for role in ("worker", "verifier", "scout"):
            for refs in ([issue(12), pull(12)], [pull(12), issue(12)]):
                with self.subTest(role=role, refs=refs):
                    first, last = (f"{ref.kind} 12?" for ref in refs)
                    line = [refs[0], issue(13), refs[1], commit()]
                    self.assertEqual(
                        self.line(line, {}, role=role), [first, "issue 13?", last, "commit 9f1df0b?"]
                    )
                    self.assertEqual(
                        self.line(line, known(issue_fact(13)), role=role),
                        [first, "issue 13", last, "commit 9f1df0b?"],
                    )

    def test_an_answer_about_the_number_leaves_one_item_in_the_first_place(self) -> None:
        for fact, shown in ((issue_fact(12), "issue 12"), (pull_fact(12), "pull 12")):
            for refs in ([issue(12), pull(12)], [pull(12), issue(12)]):
                with self.subTest(shown=shown, refs=refs):
                    self.assertEqual(self.line([*refs, issue(13)], known(fact)), [shown, "issue 13?"])
        self.assertEqual(self.line([issue(12), pull(12), issue(13)], {(REPO, 12): None}), ["issue 13?"])

    def test_a_link_to_a_pull_request_also_says_what_the_number_is(self) -> None:
        by_issue = known(issue_fact(13, pull_fact(12)))
        by_commit = known(commit_fact(pull_fact(12)))
        for named in ([issue(12)], [issue(12), pull(12)], [pull(12), issue(12)]):
            with self.subTest(named=named):
                self.assertEqual(self.line([*named, issue(13)], by_issue), ["pull 12", "issue 13"])
                for role in ("worker", "verifier"):
                    self.assertEqual(
                        self.line([*named, commit()], by_commit, role=role), ["pull 12", "commit 9f1df0b"]
                    )

    def test_a_named_pull_request_that_a_link_says_is_old_goes_unless_the_brief_names_it(self) -> None:
        facts = known(issue_fact(13, pull_fact(12, closed_at=JOINED - 1)))
        refs = [issue(12), pull(12), issue(13)]
        self.assertEqual(self.line(refs, facts), ["issue 13"])
        self.assertEqual(self.line(refs, facts, brief=[issue(12)]), ["pull 12", "issue 13"])

    def test_two_names_of_one_commit_are_one_item(self) -> None:
        facts: WorkFacts = {(REPO, OWN[:7]): commit_fact(), (REPO, OWN[:9]): commit_fact()}
        self.assertEqual(self.line([commit(), commit(OWN[:9])], facts), ["commit 9f1df0b"])


if __name__ == "__main__":
    unittest.main()
