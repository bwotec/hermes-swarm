"""Asking GitHub through the command line of the user, with a fake one: no test reaches the network."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import time
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

from swarm_board.api import github
from swarm_board.api.github import GitHubAnswer, ask_github
from swarm_board.core.work_refs import WorkRef
from swarm_board.core.work_state import CommitFact, IssueFact, PullFact

from .fake_gh import COMMAND, REPO, FakeGhCase, commit_node, issue_node, not_found, pull_node

SHA = "9f1df0b27c1e4a5d8b3f6a7c9e0d1b2a3c4d5e6f"
DAY = 86_400
FIRST = 1_796_083_200  # 2026-12-01 00:00 UTC


def issue(number: int, repo: str = REPO) -> WorkRef:
    return WorkRef("issue", number, repo)


def commit(sha: str = SHA[:7], repo: str = REPO) -> WorkRef:
    return WorkRef("commit", sha, repo)


class _AskCase(FakeGhCase):
    def ask(self, *refs: WorkRef, repository: str | None = REPO) -> GitHubAnswer:
        return ask_github(refs, repository)

    def data(self, repo: str = REPO, **items: Any) -> dict[str, Any]:
        return {"r0": {"nameWithOwner": repo, **items}}


class TestAnswer(_AskCase):
    def test_an_issue_a_pull_request_and_a_commit_become_facts(self) -> None:
        self.gh.answers(
            self.data(
                n12=issue_node(12, "CLOSED", pull_node(40, "MERGED")),
                n41=pull_node(41, isDraft=True),
                c9f1df0b=commit_node(SHA, pull_node(40, "MERGED")),
            )
        )
        merged = PullFact(
            repo=REPO,
            number=40,
            state="merged",
            title="Change 40",
            author="ana",
            at=FIRST + 2 * DAY + 36_000,
            closed_at=FIRST + 2 * DAY + 36_000,
            head="feat/40",
            base="main",
            additions=97,
            deletions=13,
        )
        answer = self.ask(issue(12), issue(41), commit())
        self.assertEqual(answer.word, "ok")
        self.assertEqual(
            answer.facts,
            {
                (REPO, 12): IssueFact(
                    repo=REPO,
                    number=12,
                    state="closed",
                    title="Wish 12",
                    author="bia",
                    at=FIRST + 2 * DAY + 36_001,
                    closed_at=FIRST + 2 * DAY + 36_001,
                    pulls=(merged,),
                ),
                (REPO, 41): PullFact(
                    repo=REPO,
                    number=41,
                    state="draft",
                    title="Change 41",
                    author="ana",
                    at=FIRST + 36_000,
                    head="feat/41",
                    base="main",
                    additions=97,
                    deletions=13,
                ),
                (REPO, SHA[:7]): CommitFact(
                    repo=REPO,
                    sha=SHA,
                    title="Read an empty file",
                    author="ana",
                    at=FIRST + DAY + 36_000,
                    pulls=(merged,),
                ),
            },
        )

    def test_the_words_of_github_become_states(self) -> None:
        cases = [
            (issue_node(12), "open"),
            (issue_node(12, "OPEN", stateReason="REOPENED"), "open"),
            (issue_node(12, "CLOSED"), "closed"),
            (issue_node(12, "CLOSED", stateReason=None), "closed"),
            (issue_node(12, "CLOSED", stateReason="NOT_PLANNED"), "not_planned"),
            (issue_node(12, "CLOSED", stateReason="DUPLICATE"), "not_planned"),
            (pull_node(12), "open"),
            (pull_node(12, isDraft=True), "draft"),
            (pull_node(12, "CLOSED", isDraft=True), "closed"),
            (pull_node(12, "MERGED"), "merged"),
        ]
        for node, state in cases:
            with self.subTest(node=node["state"], state=state):
                self.gh.answers(self.data(n12=node))
                fact = self.ask(issue(12)).facts[(REPO, 12)]
                self.assertEqual(getattr(fact, "state", None), state)

    def test_the_likeliest_pull_request_comes_first(self) -> None:
        pulls = [pull_node(41, "CLOSED"), pull_node(42), pull_node(44, "MERGED"), pull_node(43, "MERGED")]
        self.gh.answers(self.data(c9f1df0b=commit_node(SHA, *pulls)))
        fact = self.ask(commit()).facts[(REPO, SHA[:7])]
        assert isinstance(fact, CommitFact)
        self.assertEqual([pull.number for pull in fact.pulls], [44, 43, 42, 41])


class TestRequests(_AskCase):
    def test_one_request_serves_every_repository(self) -> None:
        self.gh.answers({"r0": {"nameWithOwner": REPO}, "r1": {"nameWithOwner": "acme/docs"}})
        self.ask(issue(12), issue(7, "acme/docs"), commit(), issue(13, "Acme/App"))
        (query,) = self.gh.queries()
        self.assertIn('r0:repository(owner:"acme",name:"app"){', query)
        self.assertIn('r1:repository(owner:"acme",name:"docs"){', query)
        self.assertEqual(self.gh.asked(), [["12", SHA[:7], "13", "7"]])

    def test_200_items_make_one_request_and_201_make_two(self) -> None:
        self.gh.answers(self.data())
        self.ask(*(issue(number) for number in range(1, 201)))
        self.assertEqual([len(items) for items in self.gh.asked()], [200])
        self.ask(*(issue(number) for number in range(1, 202)))
        self.assertEqual(sorted(len(items) for items in self.gh.asked()), [1, 200, 200])

    def test_only_the_first_600_items_are_asked_about(self) -> None:
        self.gh.answers(self.data())
        self.ask(*(issue(number) for number in range(1, 700)))
        asked = {int(item) for items in self.gh.asked() for item in items}
        self.assertEqual((len(self.gh.runs()), asked), (3, set(range(1, 601))))

    def test_an_item_that_many_members_name_is_asked_about_once(self) -> None:
        self.gh.answers(self.data())
        self.ask(issue(12), commit(), WorkRef("pull_request", 12, REPO), commit(), issue(12, "ACME/app"))
        self.assertEqual(self.gh.asked(), [["12", SHA[:7]]])

    def test_nothing_to_ask_starts_nothing(self) -> None:
        self.assertEqual(self.ask(), GitHubAnswer("ok", {}))
        self.assertEqual(self.gh.runs(), [])

    def test_a_reference_that_was_not_checked_is_never_sent(self) -> None:
        self.gh.answers(self.data())
        bad = [
            issue(12, 'acme/app"){x}'),
            issue(12, "acme/.."),
            issue(12, "acme"),
            issue(0),
            WorkRef("issue", "12", REPO),
            commit('9f1df0b"){oid}'),
            commit("HEAD"),
            WorkRef("issue", 12, None),
        ]
        self.assertEqual(self.ask(*bad), GitHubAnswer("ok", {}))
        self.assertEqual(self.gh.runs(), [])


class TestChildProcess(_AskCase):
    def test_the_command_is_fixed_and_the_query_is_its_last_argument(self) -> None:
        self.ask(issue(12))
        (run,) = self.gh.runs()
        *fixed, query = run["arguments"]
        self.assertEqual(fixed, ["api", "graphql", "--hostname", "github.com", "--raw-field"])
        self.assertTrue(query.startswith("query=query{r0:repository("), query[:80])
        self.assertEqual((run["folder"], run["input"]), ("/", ""))

    def test_only_what_gh_needs_reaches_it(self) -> None:
        config = self.gh.folder / "config"
        (config / "gh").mkdir(parents=True)
        (config / "gh" / "hosts.yml").touch()
        kept = {
            "HOME": "/home/ana",
            "XDG_CONFIG_HOME": str(config),
            "GH_CONFIG_DIR": "/home/ana/gh",
            "XDG_RUNTIME_DIR": "/run/user/7",
            "DBUS_SESSION_BUS_ADDRESS": "unix:path=/run/user/7/bus",
            "USER": "ana",
            "HTTPS_PROXY": "http://proxy.example:8080",
            "no_proxy": "example.com",
            "SSL_CERT_FILE": "/etc/ca.pem",
        }
        tokens = (
            "GH_TOKEN",
            "GITHUB_TOKEN",
            "GH_ENTERPRISE_TOKEN",
            "GITHUB_ENTERPRISE_TOKEN",
            "OPENAI_API_KEY",
        )
        others = {
            "GH_HOST": "ghe.example",
            "GH_DEBUG": "api",
            "DEBUG": "1",
            "GH_FORCE_TTY": "1",
            "PAGER": "less",
        }
        names = {**kept, **others, **dict.fromkeys(tokens, "invented")}
        with mock.patch.dict(os.environ, {**names, "PATH": str(self.gh.bin)}, clear=True):
            self.ask(issue(12))
        (run,) = self.gh.runs()
        environment = run["environment"]
        for added_by_the_shell in ("PWD", "SHLVL", "_", "OLDPWD"):
            environment.pop(added_by_the_shell, None)
        self.assertEqual(
            environment,
            {
                **kept,
                "PATH": str(self.gh.bin),
                "GH_PROMPT_DISABLED": "1",
                "GH_NO_UPDATE_NOTIFIER": "1",
                "GH_NO_EXTENSION_UPDATE_NOTIFIER": "1",
                "GH_TELEMETRY": "0",
                "DO_NOT_TRACK": "1",
                "GH_PAGER": "",
                "NO_COLOR": "1",
            },
        )

    def test_a_config_folder_without_a_login_does_not_hide_the_one_in_the_home_folder(self) -> None:
        """The backend can run with the config folder of Hermes' own screen."""
        for name in ("config", "config/gh"):
            (self.gh.folder / name).mkdir()
            with mock.patch.dict(os.environ, {"XDG_CONFIG_HOME": str(self.gh.folder / "config")}):
                self.ask(issue(12))
        for run in self.gh.runs():
            self.assertNotIn("XDG_CONFIG_HOME", run["environment"])

    def test_it_has_a_session_of_its_own(self) -> None:
        self.gh.script(f"/bin/ps -o sid= -p $$ > '{self.gh.folder}/session'")
        self.ask(issue(12))
        session = int((self.gh.folder / "session").read_text(encoding="utf-8"))
        self.assertNotEqual(session, os.getsid(0))

    def test_a_folder_that_is_not_absolute_is_never_searched(self) -> None:
        with (
            mock.patch.object(github, "USUAL_FOLDERS", ()),
            mock.patch.dict(os.environ, {"PATH": os.pathsep.join(("", ".", os.path.relpath(self.gh.bin)))}),
        ):
            self.assertEqual(self.ask(issue(12)), GitHubAnswer("no_gh", {}))
        self.assertEqual(self.gh.runs(), [])

    def test_a_relative_folder_does_not_hide_the_one_behind_it(self) -> None:
        planted = self.gh.folder / "planted"
        shutil.copytree(self.gh.bin, planted)
        with mock.patch.dict(os.environ, {"PATH": f"{os.path.relpath(planted)}{os.pathsep}{self.gh.bin}"}):
            self.ask(issue(12))
        self.assertEqual(len(self.gh.runs()), 1)

    def test_the_usual_folders_are_searched_after_the_path(self) -> None:
        with (
            mock.patch.object(github, "USUAL_FOLDERS", (str(self.gh.bin),)),
            mock.patch.dict(os.environ, {"PATH": "/var/empty"}),
        ):
            self.ask(issue(12))
        self.assertEqual(len(self.gh.runs()), 1)


class TestFailures(_AskCase):
    """Each one gives a word and no fact, and never what the command printed."""

    def assert_word(self, word: str) -> None:
        self.assertEqual(self.ask(issue(12)), GitHubAnswer(word, {}))  # type: ignore[arg-type]

    def test_no_gh(self) -> None:
        with (
            mock.patch.object(github, "USUAL_FOLDERS", ()),
            mock.patch.dict(os.environ, {"PATH": "/var/empty"}),
        ):
            self.assert_word("no_gh")

    def test_no_program_outside_the_folder_of_the_test_is_found(self) -> None:
        """Nothing starts here, also when the search goes too far."""
        with mock.patch.object(shutil, "which", return_value=None) as search:
            self.assert_word("no_gh")
        self.assertEqual(search.call_args.kwargs["path"], str(self.gh.bin))
        (self.gh.bin / COMMAND).chmod(0o644)
        with mock.patch.object(subprocess, "Popen", side_effect=OSError) as start:
            self.assert_word("no_gh")
        start.assert_not_called()

    def test_a_gh_that_cannot_start(self) -> None:
        (self.gh.bin / COMMAND).write_bytes(b"not a program")
        self.assert_word("no_gh")

    def test_no_login(self) -> None:
        self.gh.prints("", status=4, error="To get started, please run:  gh auth login")
        self.assert_word("signed_out")

    def test_a_login_that_github_refuses(self) -> None:
        self.gh.prints(json.dumps({"message": "Bad credentials", "status": "401"}), status=1)
        self.assert_word("signed_out")

    def test_no_network(self) -> None:
        self.gh.prints("", status=1, error="error connecting to api.github.com")
        self.assert_word("unreachable")

    def test_no_points_left(self) -> None:
        for body in (
            {"errors": [{"type": "RATE_LIMITED", "message": "API rate limit exceeded for user ID 7."}]},
            {"data": None, "errors": [{"type": "RATE_LIMIT", "message": "API rate limit already exceeded"}]},
            {"message": "You have exceeded a secondary rate limit.", "status": "403"},
            {"message": "Slow down", "status": 429},
        ):
            with self.subTest(body=body):
                self.gh.prints(json.dumps(body), status=1)
                self.assert_word("rate_limited")

    def test_an_answer_that_cannot_be_read(self) -> None:
        for text in (
            "<html>502</html>",
            "[]",
            "null",
            "7",
            "{}",
            '{"data": []}',
            '{"data": {"r0": 7}}',
            '{"data": {"r0": {"nameWithOwner": "acme/app"}}}',
            '{"data": {"r0": {"nameWithOwner": "acme/app", "n12": 7}}}',
            '{"message": "Forbidden", "status": "403"}',
            '{"data": {"r0": null}, "errors": 7}',
            "[" * 100_000,
            '{"data": ' + "9" * 5_000 + "}",
            '{"data"',
        ):
            with self.subTest(text=text[:60]):
                self.gh.prints(text)
                self.assert_word("failed")

    def test_an_answer_that_is_not_text(self) -> None:
        self.gh.script(r"printf '\377\376'")
        self.assert_word("failed")

    def test_an_answer_without_an_end_is_cut_and_the_command_is_stopped(self) -> None:
        self.gh.script(f"echo $$ > '{self.gh.folder}/pid'\nwhile :; do echo 0123456789; done")
        with mock.patch.object(github, "MAX_ANSWER_BYTES", 50_000):
            self.assert_word("failed")
        self.assert_gone("pid")

    def assert_gone(self, *names: str) -> None:
        for name in names:
            pid = int((self.gh.folder / name).read_text(encoding="utf-8"))
            for _ in range(100):
                try:
                    stat = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8")
                except (FileNotFoundError, ProcessLookupError):  # it can also go while the file is read
                    break
                if stat.rsplit(")", 1)[1].split()[0] == "Z":
                    break
                time.sleep(0.02)
            else:
                self.fail(f"{name} still runs")

    def test_the_time_limit_stops_the_command_and_what_it_started(self) -> None:
        here = self.gh.folder
        self.gh.script(f"echo $$ > '{here}/first'\n/bin/sleep 60 &\necho $! > '{here}/second'\nwait")
        started = time.monotonic()
        with mock.patch.object(github, "TIMEOUT_S", 0.5):
            self.assert_word("timeout")
        self.assertLess(time.monotonic() - started, 5)
        self.assert_gone("first", "second")

    def test_the_time_limit_counts_after_the_answer_too(self) -> None:
        self.gh.script(f"echo $$ > '{self.gh.folder}/pid'\nexec >&-\nexec /bin/sleep 60")
        with mock.patch.object(github, "TIMEOUT_S", 0.5):
            self.assert_word("timeout")
        self.assert_gone("pid")

    def test_the_time_limit_is_ten_seconds(self) -> None:
        self.assertEqual(github.TIMEOUT_S, 10)

    def test_a_large_swarm_ends_within_the_time_limit_of_one_request(self) -> None:
        self.gh.script("exec /bin/sleep 60")
        started = time.monotonic()
        with mock.patch.object(github, "TIMEOUT_S", 1.0):
            self.assertEqual(self.ask(*(issue(n) for n in range(1, 601))), GitHubAnswer("timeout", {}))
        self.assertLess(time.monotonic() - started, 2)


class TestPartOfAnAnswer(_AskCase):
    def test_an_unknown_number_goes_alone_although_gh_ends_with_status_1(self) -> None:
        self.gh.answers(
            self.data(n12=issue_node(12), n13=None, cabcdef1=None), errors=[not_found("r0", "n13")]
        )
        answer = self.ask(issue(12), issue(13), commit("abcdef1"))
        self.assertEqual(answer.word, "ok")
        self.assertIsNotNone(answer.facts[(REPO, 12)])
        self.assertEqual(
            {k: v for k, v in answer.facts.items() if v is None}, {(REPO, 13): None, (REPO, "abcdef1"): None}
        )

    def test_an_item_with_another_error_is_not_answered(self) -> None:
        error = {"type": "RESOURCE_LIMITS_EXCEEDED", "path": ["r0", "n13"], "message": "Too much."}
        self.gh.answers(self.data(n12=issue_node(12), n13=None), errors=[error])
        answer = self.ask(issue(12), issue(13))
        self.assertEqual((answer.word, set(answer.facts)), ("failed", {(REPO, 12)}))

    def test_an_error_inside_an_item_leaves_the_item(self) -> None:
        error = {"type": "FORBIDDEN", "path": ["r0", "n12", "closedByPullRequestsReferences", "nodes", 0]}
        for connection in ({"nodes": [None, pull_node(40)]}, {"nodes": None}, None):
            with self.subTest(connection=connection):
                node = issue_node(12, closedByPullRequestsReferences=connection)
                self.gh.answers(self.data(n12=node), errors=[error])
                answer = self.ask(issue(12))
                fact = answer.facts[(REPO, 12)]
                assert isinstance(fact, IssueFact)
                self.assertEqual(
                    (answer.word, len(fact.pulls)), ("ok", 1 if connection and connection["nodes"] else 0)
                )

    def test_the_repository_of_the_swarm_that_the_login_cannot_see(self) -> None:
        for kind in ("NOT_FOUND", "FORBIDDEN"):
            with self.subTest(kind=kind):
                error = {"type": kind, "path": ["r0"], "message": "Could not resolve to a Repository."}
                self.gh.answers(
                    {"r0": None, "r1": {"nameWithOwner": "acme/docs", "n7": issue_node(7)}}, errors=[error]
                )
                answer = self.ask(issue(12, "Acme/App"), issue(7, "acme/docs"))
                self.assertEqual((answer.word, set(answer.facts)), ("no_access", {("acme/docs", 7)}))

    def test_a_repository_from_an_address_that_github_does_not_know_goes(self) -> None:
        self.gh.answers({"r0": None}, errors=[not_found("r0")])
        self.assertEqual(self.ask(issue(12), repository=None), GitHubAnswer("ok", {(REPO, 12): None}))

    def test_a_request_that_fails_leaves_the_others(self) -> None:
        items: dict[str, Any] = {f"n{n}": issue_node(n) for n in range(1, 201)}
        answer = json.dumps({"data": {"r0": {"nameWithOwner": REPO, **items}}})
        (self.gh.folder / "answer").write_text(answer, encoding="utf-8")
        self.gh.script(f'case "$6" in *number:201*) exit 4;; esac\n/bin/cat "{self.gh.folder}/answer"')
        found = self.ask(*(issue(number) for number in range(1, 203)))
        self.assertEqual((found.word, len(found.facts)), ("signed_out", 200))


class TestTextOfStrangers(_AskCase):
    def pull(self, **fields: Any) -> PullFact:
        self.gh.answers(self.data(n40=pull_node(40, **fields)))
        answer = self.ask(issue(40))
        fact = answer.facts[(REPO, 40)]
        assert isinstance(fact, PullFact)
        return fact

    def test_texts_are_one_line_of_at_most_256_characters(self) -> None:
        text = "x" * 9_000
        fact = self.pull(title=text, headRefName=text, baseRefName=text, author={"login": text})
        for value in (fact.title, fact.head, fact.base, fact.author):
            self.assertEqual(value, "x" * 255 + "\u2026")
        self.assertEqual(self.pull(title="x" * 256).title, "x" * 256)

    def test_control_characters_and_marks_that_turn_the_text_go(self) -> None:
        cases = [
            ("a\nb\r\n\tc", "a b c"),
            ("\x1b[31mred\x07\x00", "[31mred"),
            ("safe\u202egnp.exe\u2066x\u2069\u200f", "safegnp.exex"),
            ("a\u2028b\u2029c\x85d", "a b c d"),
            ("lone \ud800 half", "lone half"),
            ("<b>&amp;</b>", "<b>&amp;</b>"),
            ("fam\u00edlia \U0001f468\u200d\U0001f469", "fam\u00edlia \U0001f468\u200d\U0001f469"),
        ]
        for text, expected in cases:
            with self.subTest(text=ascii(text)):
                self.assertEqual(self.pull(title=text).title, expected)

    def test_a_field_of_another_type_is_left_out(self) -> None:
        fact = self.pull(additions="7", deletions=-1, headRefName=7, author={"login": None})
        self.assertEqual((fact.additions, fact.deletions, fact.head, fact.author), (None, None, None, None))
        self.assertEqual(self.pull(additions=True, deletions=10**30).additions, None)
        self.assertEqual(self.pull(createdAt="yesterday").at, None)
        self.assertEqual(self.pull(author=None).author, None)

    def test_a_pull_request_of_another_repository_needs_a_real_name(self) -> None:
        names = ["acme/docs", 'evil"/x', "../..", "javascript:alert(1)", 7, None]
        pulls = [pull_node(n, repo=name) for n, name in enumerate(names, 41)]  # type: ignore[arg-type]
        self.gh.answers(self.data(n12=issue_node(12, "OPEN", *pulls)))
        fact = self.ask(issue(12)).facts[(REPO, 12)]
        assert isinstance(fact, IssueFact)
        self.assertEqual([(pull.repo, pull.number) for pull in fact.pulls], [("acme/docs", 41)])

    def test_a_renamed_repository_keeps_the_name_of_the_post(self) -> None:
        self.gh.answers(self.data("acme/new", n12=issue_node(12, "OPEN", pull_node(40, repo="acme/new"))))
        fact = self.ask(issue(12)).facts[(REPO, 12)]
        assert isinstance(fact, IssueFact)
        self.assertEqual((fact.repo, fact.pulls[0].repo), (REPO, REPO))

    def test_a_commit_must_be_the_one_that_was_asked_about(self) -> None:
        for node in (
            {},
            {"oid": "1c95b77" + "0" * 33},
            {"oid": SHA + "0"},
            {"oid": "9f1df0b/../x"},
            {"oid": 7},
        ):
            with self.subTest(node=node):
                self.gh.answers(self.data(c9f1df0b={**commit_node(SHA), **node} if node else {}))
                self.assertEqual(self.ask(commit()).facts, {(REPO, SHA[:7]): None})

    def test_the_number_is_the_one_that_was_asked_about(self) -> None:
        """An issue that moved to another repository can answer with its new number."""
        self.gh.answers(self.data(n12=issue_node(999)))
        self.assertEqual(self.ask(issue(12)), GitHubAnswer("ok", {}))

    def test_nothing_that_gh_prints_about_an_error_is_told(self) -> None:
        secret = "ghp_" + "invented"
        self.gh.prints(json.dumps({"message": secret, "status": secret}), status=1, error=secret)
        with self.assertNoLogs():
            self.assertNotIn(secret, repr(self.ask(issue(12))))


if __name__ == "__main__":
    unittest.main()
