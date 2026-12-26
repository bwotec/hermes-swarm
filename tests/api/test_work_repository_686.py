"""Which GitHub repository a local git root belongs to, with the real git and no network."""

from __future__ import annotations

import contextlib
import io
import os
import subprocess
import tempfile
import unittest
from collections.abc import Callable
from pathlib import Path
from typing import Any
from unittest import mock

from swarm_board.api.repository import github_repository

APP = "https://github.com/acme/app.git"
# Apart, because the release check reads a user and a host together as an e-mail address.
HOST = "github.com"


class TestGithubRepository(unittest.TestCase):
    def setUp(self) -> None:
        tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-686-git-", dir="/var/tmp")
        self.addCleanup(tmpdir.cleanup)
        self.base = Path(tmpdir.name)
        # The git configuration of the person who runs the tests must not take part.
        environment = {"HOME": tmpdir.name, "XDG_CONFIG_HOME": tmpdir.name, "PATH": os.environ["PATH"]}
        patched = mock.patch.dict(os.environ, environment, clear=True)
        patched.start()
        self.addCleanup(patched.stop)

    def git(self, folder: Path, *arguments: str) -> None:
        subprocess.run(["git", "-C", str(folder), *arguments], check=True, capture_output=True)

    def root(self, name: str = "root", /, **remotes: str) -> Path:
        folder = self.base / name
        folder.mkdir(parents=True)
        self.git(folder, "init", "-q")
        for remote, address in remotes.items():
            self.git(folder, "remote", "add", remote, address)
        return folder

    def test_one_repository_decides(self) -> None:
        self.assertEqual(github_repository(str(self.root("a", origin=APP))), "acme/app")
        same = self.root("b", origin=APP, ssh=f"git@{HOST}:Acme/App.git")
        self.assertEqual(str(github_repository(str(same))).lower(), "acme/app")

    def test_several_repositories_need_the_mark_of_gh(self) -> None:
        root = self.root(origin="https://github.com/me/app", upstream=APP)
        self.assertIsNone(github_repository(str(root)))
        self.git(root, "config", "remote.upstream.gh-resolved", "base")
        self.assertEqual(github_repository(str(root)), "acme/app")
        self.git(root, "config", "remote.origin.gh-resolved", "base")
        self.assertIsNone(github_repository(str(root)))

    def test_the_mark_can_name_a_repository_without_a_remote(self) -> None:
        root = self.root(origin="https://github.com/me/app")
        self.git(root, "config", "remote.origin.gh-resolved", "acme/app")
        self.assertEqual(github_repository(str(root)), "acme/app")
        self.git(root, "config", "remote.origin.gh-resolved", "not a repository")
        self.assertIsNone(github_repository(str(root)))

    def test_another_host_beside_github_gives_no_answer(self) -> None:
        root = self.root(origin="https://git.example.invalid/acme/app.git", mirror=APP)
        self.assertIsNone(github_repository(str(root)))
        self.git(root, "config", "remote.origin.gh-resolved", "base")
        self.assertIsNone(github_repository(str(root)))

    def test_a_rewritten_address_counts_as_git_uses_it(self) -> None:
        root = self.root(origin="work:acme/app.git")
        self.assertIsNone(github_repository(str(root)))
        self.git(root, "config", "url.https://github.com/.insteadOf", "work:")
        self.assertEqual(github_repository(str(root)), "acme/app")

    def test_a_root_that_is_not_a_repository_gives_no_answer(self) -> None:
        outer = self.root("outer", origin=APP)
        inner = outer / "inner"
        inner.mkdir()
        file = self.base / "file"
        file.write_text("", encoding="utf-8")
        cases = (
            str(inner),
            str(self.base / "gone"),
            str(file),
            str(self.root("none")),
            "relative",
            "",
            "/a\0b",
        )
        for root in cases:
            with self.subTest(root=root):
                self.assertIsNone(github_repository(root))

    def test_the_folder_git_was_told_to_use_does_not_take_part(self) -> None:
        other = self.root("other", origin="https://github.com/me/other")
        root = self.root("mine", origin=APP)
        with mock.patch.dict(os.environ, {"GIT_DIR": str(other / ".git")}):
            self.assertEqual(github_repository(str(root)), "acme/app")

    def test_a_failure_of_git_gives_no_answer_and_says_nothing(self) -> None:
        token = "ghp_" + "invented"
        root = self.root(origin="https://user:" + token + "@github.com/acme/app.git")
        self.assertEqual(github_repository(str(root)), "acme/app")
        slow = subprocess.TimeoutExpired(["git"], 1, output=token)
        for error in (FileNotFoundError("git"), PermissionError("git"), slow):
            with (
                self.subTest(error=type(error).__name__),
                mock.patch.object(subprocess, "run", side_effect=error),
                contextlib.redirect_stderr(io.StringIO()) as stderr,
                contextlib.redirect_stdout(io.StringIO()) as stdout,
                self.assertNoLogs(),
            ):
                self.assertIsNone(github_repository(str(root)))
            self.assertEqual((stderr.getvalue(), stdout.getvalue()), ("", ""))

    def test_a_failure_of_the_second_command_gives_no_answer(self) -> None:
        # Without its answer nobody knows whether `gh` marked another repository.
        root = self.root(origin="https://github.com/me/app")
        real = subprocess.run

        def answering(outcome: BaseException | int) -> Callable[..., Any]:
            def run(command: list[str], **options: Any) -> Any:
                if command[3] != "config":
                    return real(command, **options)
                if isinstance(outcome, BaseException):
                    raise outcome
                return subprocess.CompletedProcess(command, outcome, stdout="")

            return run

        slow = subprocess.TimeoutExpired(["git"], 2)
        for outcome, expected in (
            (1, "me/app"),
            (slow, None),
            (OSError("git"), None),
            (3, None),
            (128, None),
        ):
            with (
                self.subTest(outcome=outcome),
                mock.patch.object(subprocess, "run", side_effect=answering(outcome)),
            ):
                self.assertEqual(github_repository(str(root)), expected)

    def test_git_only_reads_and_never_asks(self) -> None:
        root = self.root(origin=APP)
        with (
            mock.patch.dict(os.environ, {"GH_TOKEN": "invented"}),
            mock.patch.object(subprocess, "run", wraps=subprocess.run) as run,
        ):
            github_repository(str(root))
        self.assertEqual(
            [call.args[0][3:5] for call in run.call_args_list], [["remote", "-v"], ["config", "--null"]]
        )
        for call in run.call_args_list:
            self.assertIsInstance(call.args[0], list)
            self.assertNotIn("shell", call.kwargs)
            self.assertEqual(call.kwargs["stdin"], subprocess.DEVNULL)
            self.assertEqual(call.kwargs["env"]["GIT_TERMINAL_PROMPT"], "0")
            self.assertNotIn("GH_TOKEN", call.kwargs["env"])
            self.assertLessEqual(call.kwargs["timeout"], 2)


if __name__ == "__main__":
    unittest.main()
