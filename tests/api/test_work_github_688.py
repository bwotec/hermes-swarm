"""`GET /swarms/{id}/work?github=1`: the state of what each Member worked on, with a fake `gh`."""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
import shutil
import sqlite3
import sys
import typing
import unittest
from collections.abc import Iterator
from types import ModuleType
from typing import Any
from unittest import mock

from swarm_board.api import github

from . import test_work_route_686 as plain_route
from .fake_gh import REPO, FakeGh, FakeGhCase, commit_node, issue_node, not_found, pull_node
from .test_http_api import _FakeRequest
from .test_kept_handlers_683 import imported
from .test_work_route_686 import _WorkCase, commit, issue, pull, traced_statements

SHA = "9f1df0b27c1e4a5d8b3f6a7c9e0d1b2a3c4d5e6f"
FIRST = 1_796_083_200  # 2026-12-01 00:00 UTC
DAY = 86_400
MERGED_AT = FIRST + 2 * DAY + 36_000


def shown_pull(number: int, state: str, at: int) -> dict[str, Any]:
    return {
        **pull(number),
        "state": state,
        "title": f"Change {number}",
        "author": "ana",
        "at": at,
        "head": f"feat/{number}",
        "base": "main",
        "additions": 97,
        "deletions": 13,
    }


class _GitHubCase(FakeGhCase, _WorkCase):
    def setUp(self) -> None:
        super().setUp()
        self.clock.now = FIRST

    def ask(self, swarm_id: str, value: str = "1") -> dict[str, Any]:
        return self.get_ok(f"/swarms/{swarm_id}/work", github=value)

    def one(self, text: str = "Build issue 12") -> str:
        sid = self.swarm({"impl-1": text})
        self.run_in(sid, "impl-1")
        return sid


class TestGitHubState(_GitHubCase):
    def test_the_answer_has_the_fields_of_the_contract(self) -> None:
        sid = self.swarm(
            {"impl-1": "Build issue 12", "rev-1": "Review issue 12", "s-1": f"Read PR {41}"}, s_1="scout"
        )
        self.run_in(sid, "impl-1")
        self.post(sid, "impl-1", f"[done] commit {SHA[:7]}, and issue 13")
        merged = pull_node(40, "MERGED")
        nodes: dict[str, Any] = {
            "n12": issue_node(12, "CLOSED", merged),
            "n13": None,
            "n41": pull_node(41),
            "c9f1df0b": commit_node(SHA, merged),
        }
        self.gh.answers({"r0": {"nameWithOwner": REPO, **nodes}}, errors=[not_found("r0", "n13")])
        wish = {
            **issue(12),
            "state": "closed",
            "title": "Wish 12",
            "author": "bia",
            "at": MERGED_AT + 1,
            "pull_request": 40,
        }
        own = {
            **commit(SHA),
            "state": "pushed",
            "title": "Read an empty file",
            "confirmed": True,
            "author": "ana",
            "at": FIRST + DAY + 36_000,
            "pull_request": 40,
        }
        self.assertEqual(
            self.ask(sid),
            {
                "id": sid,
                "rev": self.get_ok(f"/swarms/{sid}")["rev"],
                "enabled": True,
                "github": "ok",
                "members": {
                    "impl-1": [wish, shown_pull(40, "merged", MERGED_AT), own],
                    "rev-1": [wish, shown_pull(40, "merged", MERGED_AT)],
                    "s-1": [shown_pull(41, "open", FIRST + 36_000)],
                },
            },
        )

    def test_a_pull_request_of_another_repository_is_not_named_by_its_number_alone(self) -> None:
        sid = self.one()
        self.gh.answers(
            {"r0": {"nameWithOwner": REPO, "n12": issue_node(12, "OPEN", pull_node(40, repo="acme/docs"))}}
        )
        wish, linked = self.ask(sid)["members"]["impl-1"]
        self.assertIsNone(wish["pull_request"])
        self.assertEqual(linked["url"], "https://github.com/acme/docs/pull/40")

    def test_a_member_whose_items_all_go_is_left_out(self) -> None:
        sid = self.one()
        self.gh.answers({"r0": {"nameWithOwner": REPO, "n12": None}}, errors=[not_found("r0", "n12")])
        self.assertEqual(self.ask(sid)["members"], {})

    def test_the_brief_keeps_an_issue_that_was_closed_before_the_member_joined(self) -> None:
        self.clock.now = FIRST + 10 * DAY
        sid = self.one()
        self.post(sid, "impl-1", "[done] issue 13")
        nodes = {"n12": issue_node(12, "CLOSED"), "n13": issue_node(13, "CLOSED")}
        self.gh.answers({"r0": {"nameWithOwner": REPO, **nodes}})
        self.assertEqual([item["number"] for item in self.ask(sid)["members"]["impl-1"]], [12])

    def test_the_newest_members_are_asked_about_first(self) -> None:
        sid = self.swarm({f"impl-{n}": f"Build issue {n}" for n in range(1, 5)})
        self.run_in(sid, "impl-1")
        with contextlib.closing(sqlite3.connect(self.db_path)) as conn, conn:
            conn.executemany(
                "UPDATE members SET created_at = ? WHERE name = ?",
                [(FIRST + age, f"impl-{n}") for n, age in ((1, 3), (2, 9), (3, 1), (4, 9))],
            )
        with mock.patch.object(github, "MAX_ITEMS", 3):
            self.gh.answers({"r0": {"nameWithOwner": REPO, **{f"n{n}": issue_node(n) for n in (1, 2, 4)}}})
            body = self.ask(sid)
        self.assertEqual(self.gh.asked(), [["2", "4", "1"]])
        self.assertEqual((body["github"], body["members"]["impl-3"]), ("ok", [issue(3)]))


class TestWithoutAnAnswer(_GitHubCase):
    def test_a_failure_gives_the_plain_references_and_a_word(self) -> None:
        sid = self.one()
        self.post(sid, "impl-1", f"[done] commit {SHA[:7]}")
        plain = self.work(sid)
        self.gh.prints("", status=4)
        self.assertEqual(self.ask(sid), {**plain, "github": "signed_out"})
        with (
            mock.patch.object(github, "USUAL_FOLDERS", ()),
            mock.patch.dict(os.environ, {"PATH": "/var/empty"}),
        ):
            self.assertEqual(self.ask(sid), {**plain, "github": "no_gh"})

    def test_an_issue_and_a_pull_request_of_one_number_stay_until_github_says_which_it_is(self) -> None:
        sid = self.swarm({"impl-1": f"Review PR {12}", "impl-2": "Review acme/app#12"})
        self.run_in(sid, "impl-1")
        self.post(sid, "impl-1", "[done] issue 13")
        self.post(sid, "impl-1", "[done] acme/app#12")
        self.post(sid, "impl-2", "[done] issue 13")
        self.post(sid, "impl-2", f"[done] PR {12}")
        plain = self.work(sid)
        self.assertEqual(
            plain["members"],
            {"impl-1": [pull(12), issue(13), issue(12)], "impl-2": [issue(12), issue(13), pull(12)]},
        )
        self.gh.prints("", status=4)
        self.assertEqual(self.ask(sid), {**plain, "github": "signed_out"})
        self.gh.answers(
            {"r0": {"nameWithOwner": REPO, "n12": None, "n13": issue_node(13)}},
            errors=[{"type": "INTERNAL", "path": ["r0", "n12"]}],
        )
        body = self.ask(sid)
        self.assertEqual(body["github"], "failed")
        for name, (first, _, last) in plain["members"].items():
            with self.subTest(name=name):
                line = body["members"][name]
                self.assertEqual((line[0], line[1]["state"], line[2:]), (first, "open", [last]))
        self.gh.answers({"r0": {"nameWithOwner": REPO, "n12": pull_node(12), "n13": issue_node(13)}})
        for name, items in self.ask(sid)["members"].items():
            with self.subTest(name=name):
                self.assertEqual(
                    [(item["kind"], item["number"]) for item in items], [("pull_request", 12), ("issue", 13)]
                )

    def test_only_github_1_asks(self) -> None:
        sid = self.one()
        plain = self.work(sid)
        for value in ("0", ""):
            self.assertEqual(self.ask(sid, value), plain)
        for value in ("2", "yes", "-1"):
            with self.subTest(value=value):
                self.assertEqual(self.get(f"/swarms/{sid}/work", github=value).status, 400)
        self.assertEqual((plain["github"], self.gh.runs()), ("not_asked", []))

    def test_with_the_setting_off_nothing_runs(self) -> None:
        sid = self.one()
        self.turn(False)
        with traced_statements() as statements:
            body = self.ask(sid)
        self.assertEqual((body["enabled"], body["github"], body["members"]), (False, "not_asked", {}))
        self.assertFalse([s for s in statements if "messages" in s])
        self.assertEqual((self.gh.runs(), self.sessions_read, self.roots_read), ([], [], []))

    def test_a_swarm_without_references_starts_nothing(self) -> None:
        body = self.ask(self.one("Write the guide"))
        self.assertEqual((body["github"], body["members"], self.gh.runs()), ("ok", {}, []))


class TestPrivacy(_GitHubCase):
    def test_no_statement_and_no_open_store_while_github_is_asked(self) -> None:
        sid = self.one()
        with traced_statements() as statements, mock.patch.object(github, "_run") as run:
            seen: list[int] = []

            def answer(_: str) -> tuple[int, bytes]:
                seen.append(len(statements))
                # A store that is still read holds the lock that this write needs.
                with contextlib.closing(sqlite3.connect(self.db_path, timeout=0)) as conn, conn:
                    conn.execute("BEGIN EXCLUSIVE")
                return 4, b""

            run.side_effect = answer
            self.assertEqual(self.ask(sid)["github"], "signed_out")
        self.assertEqual([s for s in statements[seen[0] :] if "EXCLUSIVE" not in s and "COMMIT" not in s], [])

    def test_a_title_goes_into_the_answer_and_nowhere_else(self) -> None:
        sid = self.one()
        title = "a private title"
        self.gh.answers({"r0": {"nameWithOwner": REPO, "n12": issue_node(12, title=title)}})

        def files() -> dict[str, str]:
            return {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in self.db_path.parent.iterdir()}

        before = files()
        with self.assertNoLogs():
            body = self.ask(sid)
        self.assertEqual(body["members"]["impl-1"][0]["title"], title)
        self.assertEqual(files(), before)
        for path in ("", "/messages", "/raw", "/work"):
            self.assertNotIn(title, json.dumps(self.get_ok(f"/swarms/{sid}{path}")))

    def test_only_names_numbers_and_commits_go_out(self) -> None:
        sid = self.swarm({"impl-1": "Build issue 12 for the secret launch"})
        self.run_in(sid, "impl-1")
        self.post(sid, "impl-1", f"[done] a private word, commit {SHA[:7]}")
        self.ask(sid)
        ((query,), *_) = [self.gh.queries()]
        blocks = query.split("fragment ")[0]
        expected = (
            'query=query{r0:repository(owner:"acme",name:"app"){nameWithOwner '
            'n12:issueOrPullRequest(number:12){...N} c9f1df0b:object(expression:"9f1df0b"){...C}}} '
        )
        self.assertEqual(blocks, expected)
        for word in ("secret", "private", "impl-1", sid, "Work"):
            self.assertNotIn(word, query)


class TestThroughTheShim(plain_route.TestWorkThroughTheShim):
    """`github=1` reaches the handlers through the catch-all of `dashboard/plugin_api.py`."""

    def setUp(self) -> None:
        super().setUp()
        self.gh = FakeGh(self.home / "fake")
        (self.gh.bin / "git").symlink_to(str(shutil.which("git")))  # the one other program it needs
        started = mock.patch.dict(os.environ, {"PATH": str(self.gh.bin), "GH_TOKEN": self.token})
        started.start()
        self.addCleanup(started.stop)

    def asked(self, shim: ModuleType, github: str = "1") -> Any:
        current = shim._handlers.current

        @contextlib.contextmanager
        def only_here() -> Iterator[ModuleType]:
            # The router has a copy of its own of the module that looks for the command.
            with current() as handlers:
                own = sys.modules[f"{handlers.__package__}.github"]
                with mock.patch.object(own, "USUAL_FOLDERS", ()):
                    yield handlers

        request = _FakeRequest({"github": github})
        with mock.patch.object(shim._handlers, "current", only_here):
            return self.route(shim, "/{path:path}")(path=f"swarms/{self.sid}/work", request=request)

    def answer(self) -> Any:
        return self.run_shim(self.asked)

    def test_the_session_store_and_the_remote_give_the_repository(self) -> None:
        self.gh.answers({"r0": {"nameWithOwner": REPO, "n12": issue_node(12)}})
        body = self.answer()
        self.assertEqual(body["github"], "ok")
        self.assertEqual(
            [(item["number"], item["state"]) for item in body["members"]["impl-1"]], [(12, "open")]
        )
        (run,) = self.gh.runs()
        self.assertNotIn(self.token, json.dumps([body, run]))

    def test_one_import_answers_each_request_with_the_facts_of_now(self) -> None:
        def requests(shim: ModuleType) -> list[Any]:
            before = imported()
            self.gh.answers({"r0": {"nameWithOwner": REPO, "n12": issue_node(12)}})
            seen = [self.asked(shim, "0"), self.asked(shim)]
            nodes = {"n12": issue_node(12, title="Another title"), "n13": issue_node(13)}
            self.gh.answers({"r0": {"nameWithOwner": REPO, **nodes}})
            self.post(self.sid, "impl-1", "[done] issue 13")
            seen.append(self.asked(shim))
            settings = {"show_work_links": False}
            self.profile_configs["default"] = {
                "plugins": {"entries": {"swarm-board": {"settings": settings}}}
            }
            seen.append(self.asked(shim))
            self.assertEqual(len(imported() - before), 1)
            return seen

        shown = [
            (body["github"], [(item["number"], item["title"]) for item in body["members"].get("impl-1", [])])
            for body in self.run_shim(requests)
        ]
        self.assertEqual(
            shown,
            [
                ("not_asked", [(12, None)]),
                ("ok", [(12, "Wish 12")]),
                ("ok", [(12, "Another title"), (13, "Wish 13")]),
                ("not_asked", []),
            ],
        )
        self.assertCountEqual(self.gh.asked(), [["12"], ["12", "13"]])

    def test_no_program_outside_the_folder_of_the_test_is_found(self) -> None:
        with mock.patch.object(shutil, "which", return_value=None) as search:
            self.assertEqual(self.answer()["github"], "no_gh")
        self.assertEqual(search.call_args.kwargs["path"], str(self.gh.bin))


class TestWhatTheTextsSay(unittest.TestCase):
    """Every text that speaks of the network says what goes out, to whom, when and how to stop it."""

    SENT = "repository names, issue and pull request numbers, and commit IDs"
    FILES = (
        "README.md",
        "docs/operations.md",
        "docs/adr/0014-ask-github-with-the-users-own-gh.md",
        "plugin.yaml",
        "release/catalog/swarm-board.yaml",
        "release/public/SECURITY.md",
        "release/public/CHANGELOG.md",
    )

    def texts(self) -> dict[str, str]:
        # One line, without the marks of Markdown, so that a sentence can wrap.
        root = plain_route.PLUGIN_ROOT
        # The public export has the overlay documents at its root and no catalog draft.
        exported = not (root / "release").exists()
        paths = {
            name: root / (name.removeprefix("release/public/") if exported else name)
            for name in self.FILES
            if not (exported and name.startswith("release/catalog/"))
        }
        return {
            name: " ".join(re.sub(r"[*`]", "", path.read_text(encoding="utf-8")).split())
            for name, path in paths.items()
        }

    def test_what_is_sent_to_whom_when_and_how_to_stop_it(self) -> None:
        for name, text in self.texts().items():
            for part in (
                self.SENT,
                "GitHub",
                "service\u2019s gh login",
                "Members list",
                "authenticated dashboard client",
                "private titles",
                "show_work_links",
            ):
                with self.subTest(name=name, part=part):
                    self.assertIn(part, text)

    def test_no_text_promises_that_nothing_goes_out(self) -> None:
        for name, document in self.texts().items():
            with self.subTest(name=name):
                text = document
                if name == "release/public/CHANGELOG.md":
                    published = (
                        "Local-only footprint: makes no external network requests, never writes config.yaml, "
                        "and keeps register(ctx) strictly inert."
                    )
                    current, heading, history = text.partition("## [1.0.0-beta.1] - 2026-12-16")
                    self.assertTrue(heading)
                    self.assertIn(published, history)
                    text = current + history.replace(published, "", 1)
                self.assertNotRegex(
                    text.lower(), r"no external (network|request)|never initiates outbound|local-only"
                )

    def test_the_guide_has_every_word_of_the_answer(self) -> None:
        guide = (plain_route.PLUGIN_ROOT / "docs/operations.md").read_text(encoding="utf-8")
        for word in typing.get_args(github.GitHubWord):
            self.assertIn(f"`{word}`", guide)


if __name__ == "__main__":
    unittest.main()
