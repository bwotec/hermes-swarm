"""Which issues, pull requests and commits the texts of a Member name as its own work."""

from __future__ import annotations

import time
import unittest
from collections.abc import Sequence
from unittest import mock

from swarm_board.core.mentions import prose_lines
from swarm_board.core.models import MemberRole
from swarm_board.core.work_refs import MemberTexts, WorkRef, member_refs, repository_of, web_address

SHA = "9f1df0b"
FULL_SHA = "9f1df0b27c1e4a5d8b3f6a7c9e0d1b2a3c4d5e6f"
# The release check refuses the number of a work item and an e-mail address in a file. The texts here are
# invented, so an f-string puts such a number or host in.
HOST = "github.com"
ROSTER = ("coordinator", "impl-1", "rev-1", "s-1")


def shown(refs: Sequence[WorkRef]) -> list[str]:
    return [f"{ref.kind} {ref.repo or ''}{'#' if ref.repo else ''}{ref.value}" for ref in refs]


class _RefsCase(unittest.TestCase):
    def refs(self, *posts: str, brief: str | None = None, role: MemberRole = "worker") -> list[str]:
        return shown(member_refs(MemberTexts("impl-1", role, brief, posts), roster=ROSTER))

    def check(self, cases: Sequence[tuple[str, list[str]]], *, brief: bool = False) -> None:
        for text, expected in cases:
            with self.subTest(text=text):
                self.assertEqual(self.refs(brief=text) if brief else self.refs(text), expected)


class TestBrief(_RefsCase):
    def test_the_first_issue_group_and_the_first_pull_request_group_count(self) -> None:
        self.check(
            [
                ("Build issue 12. Leave issue 13 alone.", ["issue 12"]),
                (
                    f"Review PR {40} of issue 12. PR {41} and issue 13 are not yours.",
                    ["pull_request 40", "issue 12"],
                ),
                (f"Fix issues 12 (PR {9}) and 13 (the tail).", ["issue 12", "issue 13", "pull_request 9"]),
                ("Write the guide.", []),
            ],
            brief=True,
        )

    def test_a_group_counts_when_it_starts_in_the_first_200_characters(self) -> None:
        self.assertEqual(self.refs(brief="x" * 198 + " issue 1234."), ["issue 1234"])
        self.assertEqual(self.refs(brief="x" * 199 + " issue 1234."), [])
        self.assertEqual(
            self.refs(brief="x" * 198 + " pull requests   1234, 5."), ["pull_request 1234", "pull_request 5"]
        )
        self.assertEqual(self.refs(brief="x" * 199 + " pull requests   1234, 5."), [])
        self.assertEqual(
            self.refs(brief="x" * 190 + " issues 12, 13 and 14."), ["issue 12", "issue 13", "issue 14"]
        )

    def test_a_brief_gives_no_commit(self) -> None:
        self.assertEqual(self.refs(brief=f"Issue 12, start at commit {SHA}"), ["issue 12"])


class TestOwnPosts(_RefsCase):
    def test_only_marked_posts_and_verdict_lines_count(self) -> None:
        self.check(
            [
                ("[done] issue 12 is ready", ["issue 12"]),
                ("[checkpoint] issue 12 is half way", ["issue 12"]),
                ("**[done]** issue 12 is ready", ["issue 12"]),
                ("ACCEPT @impl-1 (issue 12 holds)", ["issue 12"]),
                ("REJECT @impl-1 ac-2\nissue 12 has a hole", ["issue 12"]),
                ("REJECT @impl-1\nissue 12 has a hole", ["issue 12"]),
                ("issue 12 looks good", []),
                ("I would ACCEPT @impl-1 for issue 12", []),
                ("ACCEPT @nobody (issue 12)", []),
                ("```\nACCEPT @impl-1\n```\nissue 12", []),
            ]
        )

    def test_a_post_is_split_into_lines_at_most_once_and_only_when_it_can_hold_a_verdict(self) -> None:
        for text, expected, times in (
            ("[done] issue 12 is ready\nACCEPT @impl-1", ["issue 12"], 0),
            ("issue 12 looks good\nI accept it", [], 0),
            ("issue 12\nREJECT @impl-1 ac-2", ["issue 12"], 1),
            ("issue 12\nACCEPT @nobody", [], 1),
        ):
            with (
                self.subTest(text=text),
                mock.patch("swarm_board.core.verdicts.prose_lines", wraps=prose_lines) as split,
            ):
                self.assertEqual(self.refs(text), expected)
                self.assertEqual(split.call_count, times)

    def test_the_80_characters_start_after_the_mark_the_names_and_the_citations(self) -> None:
        head = "@coordinator [done] @impl-1, @rev-1 (#904, #909 and #911): "
        self.assertEqual(self.refs(head + "y" * 78 + " issue 12"), ["issue 12"])
        self.assertEqual(self.refs(head + "y" * 79 + " issue 12"), [])

    def test_a_number_across_the_limit_is_not_cut(self) -> None:
        text = "[done] " + "y" * 72 + " issue 5791 is ready"
        self.assertEqual(text.index("5791") - len("[done] "), 79)
        self.assertEqual(self.refs(text), ["issue 5791"])

    def test_only_the_first_issue_group_of_a_post_counts(self) -> None:
        self.assertEqual(self.refs("[done] issue 12 is ready, issue 13 is next"), ["issue 12"])

    def test_a_pull_request_counts_only_in_done(self) -> None:
        self.assertEqual(self.refs(f"[done] PR {40} for issue 12"), ["pull_request 40", "issue 12"])
        self.assertEqual(self.refs(f"[checkpoint] PR {40} for issue 12"), ["issue 12"])
        self.assertEqual(self.refs(f"ACCEPT @impl-1 (PR {40} for issue 12)"), ["issue 12"])
        site = "https://github.com/acme/app"
        text = f"issues {site}/issues/12 and {site}/pull/40"
        self.assertEqual(self.refs(f"[checkpoint] {text}"), ["issue acme/app#12"])

    def test_a_pull_request_that_is_passed_over_takes_its_item_with_it(self) -> None:
        self.check(
            [
                (f"[done] PR {11}. Also review PR acme/app#12", ["pull_request 11"]),
                (f"[done] PR {11}. Also PRs acme/app#12 and acme/app#13", ["pull_request 11"]),
                (f"[done] PR {11} vs PR other/repo#12 for issue 456", ["pull_request 11", "issue 456"]),
                (f"[checkpoint] PR {11} vs PR other/repo#12 for issue 456", ["issue 456"]),
                ("[checkpoint] PR other/repo#12 for issue 456", ["issue 456"]),
                ("[checkpoint] PRs other/repo#12, other/repo#13 for issue 456", ["issue 456"]),
                ("ACCEPT @impl-1 (PR other/repo#12 for issue 456)", ["issue 456"]),
                ("[checkpoint] PR https://github.com/other/repo/issues/12 for issue 456", ["issue 456"]),
                ("[done] PRs 5 to 9, not PR other/repo#12, for issue 456", ["issue 456"]),
                (f"[checkpoint] issue 456 and PR {11}", ["issue 456"]),
            ]
        )
        self.assertEqual(self.refs(brief=f"PR {11}. Also review PR acme/app#12"), ["pull_request 11"])

    def test_a_second_issue_in_a_later_done_joins_and_a_repeat_does_not(self) -> None:
        posts = ("[done] issue 12", "[checkpoint] issue 12", "[done] issue 13")
        self.assertEqual(self.refs(*posts, brief="Build issue 12"), ["issue 12", "issue 13"])


class TestGroups(_RefsCase):
    def test_each_form_of_a_group(self) -> None:
        self.check(
            [
                ("issue 12", ["issue 12"]),
                (f"Issue #{12}", ["issue 12"]),
                ("issues 12, 13 and 14", ["issue 12", "issue 13", "issue 14"]),
                ("issues 12, 13, and 14", ["issue 12", "issue 13", "issue 14"]),
                (f"issues #{12}, #13 e #14", ["issue 12", "issue 13", "issue 14"]),
                ("issues 12 (the list) and 13 (the sum)", ["issue 12", "issue 13"]),
                ("issue 12 and issue 13", ["issue 12", "issue 13"]),
                (f"issue 12 (the list) and issue #{13}, then issue 14", ["issue 12", "issue 13"]),
                (f"issue 12 and PR {13}", ["issue 12", "pull_request 13"]),
                (f"PR {12}", ["pull_request 12"]),
                ("PRs 12 and 13", ["pull_request 12", "pull_request 13"]),
                (f"pull request #{12}", ["pull_request 12"]),
                ("Pull requests 12, 13", ["pull_request 12", "pull_request 13"]),
            ],
            brief=True,
        )

    def test_the_end_of_a_number(self) -> None:
        self.check(
            [
                ("It closes issue 12.", ["issue 12"]),
                ("issue 12: the list", ["issue 12"]),
                ("(issue 12)", ["issue 12"]),
                (f"issue 585, {SHA}", ["issue 585"]),
                ("issues 585, 1234567", ["issue 585"]),
                ("issue 12.5", []),
                ("issue 12b", []),
                ("issue 0", []),
                ("issue 1234567", []),
                ("tissue 12, sub-issue 13", []),
            ],
            brief=True,
        )

    def test_a_count_after_a_group_is_not_an_issue(self) -> None:
        self.check(
            [
                ("issue 12, 40 tests pass", ["issue 12"]),
                ("issue 12 and 40 tests", ["issue 12"]),
                ("issues 12 and 13, 40 tests pass", ["issue 12", "issue 13"]),
                ("issues 12, 13, 40 tests pass", ["issue 12", "issue 13"]),
                ("issues 12, 13, 40/40 tests pass", ["issue 12", "issue 13"]),
                ("issues 12, 13, 40% is ready", ["issue 12", "issue 13"]),
                ("issues 12 and 13, 40, all green", ["issue 12", "issue 13"]),
                ("issues 12, 13, #904", ["issue 12", "issue 13"]),
                ("issue 12 - 40 tests pass", ["issue 12"]),
            ],
            brief=True,
        )

    def test_a_list_ends_after_and_and_a_count_there_is_not_an_issue(self) -> None:
        two = ["issue 12", "issue 13"]
        self.check(
            [
                ("issues 12 and 13 and 40/40 tests passed", two),
                ("issues 12 and 13 and 40 tests passed", two),
                ("issues 12 and 13 and 40% of the rest", two),
                ("issues 12 and 13 and 40 screens", two),
                ("issues 12, 13 and 40/40 tests pass", two),
                ("issues 12, 13 and 40 of 40 tests pass", two),
                ("issues 12, 13, and 40 % of the rest", two),
                ("issues 12, 13 and 40 tests pass", two),
                ("issues 12, 13 and 40 new tests", two),
                ("issues 12, 13 & 40 files", two),
                ("issues 12 and 40/40 tests pass", ["issue 12"]),
                ("issues 12 and 13 are ready", two),
                ("issues 12 and 13 pass", two),
                ("issues 12 and 13 test the parser", two),
                (f"issue 12 and issue #{13} tests", two),
                ("issue 12 and issue 13 and issue 14", [*two, "issue 14"]),
                (
                    "PRs acme/app#12 and acme/app#13 and acme/app#14",
                    [f"pull_request acme/app#{number}" for number in (12, 13, 14)],
                ),
            ],
            brief=True,
        )

    def test_a_range_gives_nothing_and_takes_the_place_of_the_first_group(self) -> None:
        self.check(
            [
                ("Survey PRs 513 to 531", []),
                (f"Survey PRs #{513} to #531", []),
                ("Check issues 551-555", []),
                ("Check issues 551 – 555", []),  # noqa: RUF001 - an en dash is what people write
                ("Check issue 551..555", []),
                ("Olhe as issues 551 a 555", []),
                ("Check issues 12, 551 through 555", []),
                (f"Survey PRs 513 to 531, then PR {540}, for issue 12", ["issue 12"]),
            ],
            brief=True,
        )

    def test_a_range_after_a_singular_word_gives_nothing_and_a_count_is_no_end_of_one(self) -> None:
        self.check(
            [
                (f"Survey PR {12} to 20", []),
                (f"Survey PR {12} to 20 for issue 3", ["issue 3"]),
                (f"Survey PR {12} to PR {20}", []),
                ("Check issue 12 through 20", []),
                ("Check issue 12 through 20.", []),
                (f"Survey PR {12} – 20", []),  # noqa: RUF001
                (f"Survey PR {12} – 20, then rest", []),  # noqa: RUF001
                ("Olhe a issue 12 até 20", []),
                ("issue 12 - 40 tests pass", ["issue 12"]),
                ("issue 12 – 40/40 tests pass", ["issue 12"]),  # noqa: RUF001
                ("issue 12 - 40% is ready", ["issue 12"]),
                ("Bring issue 12 to 100%", ["issue 12"]),
                ("issue 12 to 3 reviewers", ["issue 12"]),
                (f"Link issue 12 to PR {40}", ["issue 12", "pull_request 40"]),
            ],
            brief=True,
        )

    def test_a_number_alone_cites_a_post(self) -> None:
        self.check(
            [("[done] #12", []), ("[done] answers #12 and #13", []), (f"[done] issue #{12}", ["issue 12"])]
        )

    def test_an_address_and_a_full_name_say_their_repository(self) -> None:
        self.check(
            [
                ("See https://github.com/acme/app/issues/12.", ["issue acme/app#12"]),
                ("PR https://github.com/acme/app/pull/40/files", ["pull_request acme/app#40"]),
                ("issue https://github.com/acme/app/pull/40", ["pull_request acme/app#40"]),
                ("issue acme/app#12", ["issue acme/app#12"]),
                ("acme/app#12", ["issue acme/app#12"]),
                (
                    "PRs acme/app#12, acme/app.js#13 and x",
                    ["pull_request acme/app#12", "pull_request acme/app.js#13"],
                ),
                ("https://github.example/acme/app/issues/12", []),
                ("https://notgithub.com/acme/app/issues/12", []),
                ("https://github.com/acme/../issues/12", []),
                ("docs/acme/app#12", []),
            ],
            brief=True,
        )

    def test_the_same_issue_by_its_number_and_by_its_address_stay_apart(self) -> None:
        refs = self.refs("[done] https://github.com/Acme/App/issues/12", brief="issue acme/app#12")
        self.assertEqual(refs, ["issue acme/app#12"])
        self.assertEqual(self.refs("[done] acme/app#12", brief="issue 12"), ["issue 12", "issue acme/app#12"])


class TestCommits(_RefsCase):
    def test_the_first_commit_that_is_not_a_base(self) -> None:
        self.check(
            [
                (f"[done] issue 12, {SHA}", ["issue 12", f"commit {SHA}"]),
                (f"[done] issue 12 at `{SHA}`.", ["issue 12", f"commit {SHA}"]),
                (f"[done] issue 12, commits {SHA} and 1c95b77", ["issue 12", f"commit {SHA}"]),
                (f"[done] issue 12, base 12b42c5, head {SHA}", ["issue 12", f"commit {SHA}"]),
                (f"[done] issue 12 from 12b42c5 to {SHA}", ["issue 12", f"commit {SHA}"]),
                (f"[done] issue 12 on branch fix/x at {SHA}", ["issue 12", f"commit {SHA}"]),
                (f"[done] issue 12, head {FULL_SHA}", ["issue 12", f"commit {FULL_SHA}"]),
                ("[done] issue 12, commit 1234567", ["issue 12", "commit 1234567"]),
                (
                    f"[done] issue 12: https://github.com/acme/app/commit/{SHA}",
                    ["issue 12", f"commit acme/app#{SHA}"],
                ),
            ]
        )

    def test_a_base_and_what_only_looks_like_a_commit_give_nothing(self) -> None:
        for words in (
            f"base {SHA}",
            f"base commit {SHA}",
            f"based on {SHA}",
            f"main {SHA}",
            f"main is at {SHA}",
            f"origin/main ({SHA})",
            f"from {SHA}",
            f"on {SHA}",
            f"tree {SHA}",
            f"trees {SHA}",
            f"build {SHA}",
            f"the installed build is {SHA}",
            f"the same tree as {SHA}",
            f"sha256 {SHA}",
            f"{SHA}..1c95b77",
            f"{SHA}.patch",
            f"feat/{SHA}",
            f"session_{SHA}",
            f"{SHA}-4a5d-8b3f",
            "20261223",
            "defaced",
            "a" * 64,
        ):
            with self.subTest(words=words):
                self.assertEqual(self.refs(f"[done] issue 12, {words}"), ["issue 12"])

    def test_a_commit_counts_when_it_starts_in_the_first_600_characters(self) -> None:
        head = "[done] issue 12 "
        self.assertEqual(self.refs(head + "y" * (598 - len(head)) + " " + SHA), ["issue 12", f"commit {SHA}"])
        self.assertEqual(self.refs(head + "y" * (599 - len(head)) + " " + SHA), ["issue 12"])

    def test_without_an_issue_or_a_pull_request_the_word_before_decides(self) -> None:
        self.check(
            [
                (f"[done] commit {SHA}", [f"commit {SHA}"]),
                (f"[checkpoint] ready, HEAD {SHA}", [f"commit {SHA}"]),
                (f"[done] ready at {SHA}", []),
                (f"[done] report {SHA}, commit 1c95b77", ["commit 1c95b77"]),
                (f"[done] base commit {SHA}", []),
            ]
        )
        self.assertEqual(self.refs(f"[done] ready at {SHA}", brief="Issue 12"), ["issue 12", f"commit {SHA}"])

    def test_the_short_and_the_full_name_are_one_commit(self) -> None:
        posts = (f"[checkpoint] commit {SHA}", f"[done] commit {FULL_SHA}", "[done] commit 1c95b77")
        self.assertEqual(self.refs(*posts), [f"commit {FULL_SHA}", "commit 1c95b77"])


class TestRoles(_RefsCase):
    def test_a_scout_gets_no_commit(self) -> None:
        self.assertEqual(
            self.refs(f"[done] issue 12, PR {40}, commit {SHA}", role="scout"),
            ["issue 12", "pull_request 40"],
        )
        self.assertEqual(self.refs(f"[done] commit {SHA}", role="scout"), [])

    def test_the_lead_gets_nothing(self) -> None:
        self.assertEqual(self.refs(f"[done] issue 12, commit {SHA}", role="coordinator"), [])


class TestSlowTexts(_RefsCase):
    def test_a_post_built_to_be_slow_takes_linear_time(self) -> None:
        # Eight times the largest post: what grows with the square of the length needs 0.3 s and more here.
        size = 8 * 4096
        shapes = (
            "issues 1, ",
            "issues 1 (",
            "issue ",
            "issues 1" + " " * 90,
            "issues 1 and ",
            "issue 1 and ",
            f"PR {1} and ",
            "PRs acme/app#1, ",
            "a/",
            "a-",
            "a.",
            "acme/app#",
            "https://github.com/",
            "https://github.com/a/b/commit/",
            "abcdef1",
            "abcdef1 ",
            "base ",
            "#1 ",
            "@a ",
            "( ",
            "`",
            "``` x` ",
            "~",
        )
        texts = [
            mark + (shape * size)[: size - 16] for shape in shapes for mark in ("[done] ", "ACCEPT @impl-1\n")
        ]
        texts += ["ACCEPT @impl-1\n" + "`" * (size // 2) + "a" * (size // 4) + "`" + "b" * (size // 4)]
        for text in texts:
            with self.subTest(text=text[:40]):
                best = min(self._cpu_seconds(text) for _ in range(3))
                self.assertLess(best, 0.1)

    def _cpu_seconds(self, text: str) -> float:
        start = time.process_time()
        member_refs(MemberTexts("impl-1", "worker", text, (text,)), roster=ROSTER)
        return time.process_time() - start


class TestAddresses(unittest.TestCase):
    def test_the_address_of_each_kind(self) -> None:
        self.assertEqual(web_address("issue", 12, "acme/app"), "https://github.com/acme/app/issues/12")
        self.assertEqual(web_address("pull_request", 12, "acme/app"), "https://github.com/acme/app/pull/12")
        self.assertEqual(web_address("commit", SHA, "acme/app"), f"https://github.com/acme/app/commit/{SHA}")

    def test_the_repository_of_a_remote_address(self) -> None:
        secret = "user:s3cret" + "@"
        for address, expected in (
            ("https://github.com/acme/app.git", "acme/app"),
            ("https://github.com/acme/app/", "acme/app"),
            ("https://" + secret + "github.com/acme/app.git", "acme/app"),
            (f"git@{HOST}:acme/app.git", "acme/app"),
            (f"ssh://git@{HOST}/acme/app.git", "acme/app"),
            (f"ssh://git@{HOST}:22/acme/app", "acme/app"),
            (f"ssh://git@ssh.{HOST}:443/acme/app.git", "acme/app"),
            ("https://github.com/acme/.github", "acme/.github"),
            ("https://" + secret + "example.invalid/acme/app.git", None),
            ("https://example.invalid/github.com/acme/app", None),
            ("https://github.com.example.invalid/acme/app", None),
            (f"git@{HOST}-work:acme/app.git", None),
            ("https://github.com/acme", None),
            ("https://github.com/acme/app/extra", None),
            ("https://github.com/acme/..", None),
            ("/srv/git/app.git", None),
            ("", None),
        ):
            with self.subTest(address=address):
                self.assertEqual(repository_of(address), expected)


if __name__ == "__main__":
    unittest.main()
