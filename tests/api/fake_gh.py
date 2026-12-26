"""A stand-in for the command line of GitHub: a small shell script in a folder of its own, put first on the
PATH. It writes down how it was started and prints an answer that the test wrote. Nothing reaches GitHub."""

from __future__ import annotations

import json
import os
import re
import shutil
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

from swarm_board.api import github

REPO = "acme/app"
COMMAND = "g" + "h"  # the file name that the plugin looks for
_SCRIPT = """#!/bin/sh
here='{here}'
run=$(/usr/bin/mktemp -d "$here/run.XXXXXX")
for argument in "$@"; do printf '%s\\0' "$argument"; done > "$run/arguments"
/usr/bin/env -0 > "$run/environment"
/bin/pwd > "$run/folder"
if [ -t 0 ]; then echo terminal; else /bin/cat; fi > "$run/input"
{body}
"""


class FakeGh:
    """The runs of the script, and what it does next."""

    def __init__(self, folder: Path) -> None:
        self.folder = folder
        self.bin = folder / "bin"
        self.bin.mkdir(parents=True)
        self.answers({})

    def script(self, body: str) -> None:
        path = self.bin / COMMAND
        path.write_text(_SCRIPT.format(here=self.folder, body=body), encoding="utf-8")
        path.chmod(0o755)

    def prints(self, text: str, *, status: int = 0, error: str = "") -> None:
        (self.folder / "answer").write_text(text, encoding="utf-8")
        (self.folder / "error").write_text(error, encoding="utf-8")
        self.script(f"/bin/cat '{self.folder}/answer'\n/bin/cat '{self.folder}/error' >&2\nexit {status}")

    def answers(self, data: Any, *, errors: list[dict[str, Any]] | None = None) -> None:
        """One GraphQL answer. The real command ends with status 1 when the answer holds an error."""
        body = {"data": data, **({"errors": errors} if errors else {})}
        self.prints(
            json.dumps(body), status=1 if errors else 0, error="gh: " + "Could not resolve" if errors else ""
        )

    def runs(self) -> list[dict[str, Any]]:
        found = []
        for run in self.folder.glob("run.*"):
            environment = (run / "environment").read_text(encoding="utf-8").split("\0")[:-1]
            found.append(
                {
                    "arguments": (run / "arguments").read_text(encoding="utf-8").split("\0")[:-1],
                    "environment": dict(line.split("=", 1) for line in environment),
                    "folder": (run / "folder").read_text(encoding="utf-8").strip(),
                    "input": (run / "input").read_text(encoding="utf-8"),
                }
            )
        return found

    def queries(self) -> list[str]:
        return [run["arguments"][-1] for run in self.runs()]

    def asked(self) -> list[list[str]]:
        """The numbers and commits of each request, in the order of its query."""
        pattern = re.compile(r'(?:issueOrPullRequest\(number:|object\(expression:")([0-9a-f]+)')
        return [pattern.findall(query) for query in self.queries()]


class FakeGhCase(unittest.TestCase):
    """A test with the fake on the PATH, and no other folder to search."""

    def setUp(self) -> None:
        super().setUp()
        folder = Path(tempfile.mkdtemp(prefix="swarm-board-fake-", dir="/var/tmp"))
        self.addCleanup(shutil.rmtree, folder, ignore_errors=True)
        self.gh = FakeGh(folder)
        for only_here in (
            mock.patch.dict(os.environ, {"PATH": str(self.gh.bin)}),
            mock.patch.object(github, "USUAL_FOLDERS", ()),
        ):
            only_here.start()
            self.addCleanup(only_here.stop)


def pull_node(number: int, state: str = "OPEN", *, repo: str = REPO, **fields: Any) -> dict[str, Any]:
    return {
        "__typename": "PullRequest",
        "number": number,
        "title": f"Change {number}",
        "state": state,
        "isDraft": False,
        "createdAt": "2026-12-01T10:00:00Z",
        "closedAt": None if state == "OPEN" else "2026-12-03T10:00:00Z",
        "additions": 97,
        "deletions": 13,
        "headRefName": f"feat/{number}",
        "baseRefName": "main",
        "author": {"login": "ana"},
        "repository": {"nameWithOwner": repo},
        **fields,
    }


def issue_node(number: int, state: str = "OPEN", *pulls: dict[str, Any], **fields: Any) -> dict[str, Any]:
    return {
        "__typename": "Issue",
        "number": number,
        "title": f"Wish {number}",
        "state": state,
        "stateReason": None if state == "OPEN" else "COMPLETED",
        "createdAt": "2026-12-01T09:00:00Z",
        "closedAt": None if state == "OPEN" else "2026-12-03T10:00:01Z",
        "author": {"login": "bia"},
        "closedByPullRequestsReferences": {"nodes": list(pulls)},
        **fields,
    }


def commit_node(sha: str, *pulls: dict[str, Any], **fields: Any) -> dict[str, Any]:
    return {
        "oid": sha,
        "messageHeadline": "Read an empty file",
        "committedDate": "2026-12-02T10:00:00Z",
        "author": {"user": {"login": "ana"}},
        "associatedPullRequests": {"nodes": list(pulls)},
        **fields,
    }


def not_found(*path: str) -> dict[str, Any]:
    return {"type": "NOT_FOUND", "path": list(path), "message": "Could not resolve to an item."}
