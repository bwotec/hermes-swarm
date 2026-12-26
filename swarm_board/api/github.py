"""Ask GitHub about issues, pull requests and commits, with the `gh` of the user and its own login.

Out go repository names, numbers and commit ids, all checked here, in one fixed command and never through a
shell. The plugin sees no token: `gh` finds its login by itself, and no token from this process reaches it.
What comes back is text of strangers. It is limited and cleaned here, every address is built by the plugin,
and what `gh` prints about an error is thrown away: a failure is one word of this module.
"""

from __future__ import annotations

import json
import os
import re
import selectors
import shutil
import signal
import subprocess
import time
from collections.abc import Iterable, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from contextlib import suppress
from dataclasses import dataclass
from datetime import datetime
from typing import IO, Any, Literal, cast

from ..core.work_refs import WorkRef, repository_of
from ..core.work_state import (
    CommitFact,
    IssueFact,
    IssueState,
    PullFact,
    PullState,
    WorkFact,
    WorkFacts,
    WorkKey,
    ref_key,
)

TIMEOUT_S = 10.0
MAX_ANSWER_BYTES = 4 * 1024 * 1024
ITEMS_PER_REQUEST = 200
MAX_ITEMS = 600
MAX_TEXT = 256  # characters: the longest title GitHub takes
# A backend started from the desktop has a short PATH.
USUAL_FOLDERS = (
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/home/linuxbrew/.linuxbrew/bin",
    "/usr/bin",
    "/snap/bin",
)

GitHubWord = Literal[
    "not_asked",
    "ok",
    "no_gh",
    "signed_out",
    "unreachable",
    "timeout",
    "rate_limited",
    "no_access",
    "failed",
]

# What `gh` needs to start, to find its login and to reach the network. A token in this process can belong to
# another profile, so none goes along, and neither does a key of a model provider.
_CHILD_ENV = (
    *("PATH", "HOME", "XDG_CONFIG_HOME", "GH_CONFIG_DIR"),
    *("USER", "LOGNAME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"),  # a login kept in a keyring
    *("HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR"),
)
# No question, no other request, and no usage report, which `gh` sends from a second process.
_QUIET = {
    "GH_PROMPT_DISABLED": "1",
    "GH_NO_UPDATE_NOTIFIER": "1",
    "GH_NO_EXTENSION_UPDATE_NOTIFIER": "1",
    "GH_TELEMETRY": "0",
    "DO_NOT_TRACK": "1",
    "GH_PAGER": "",
    "NO_COLOR": "1",
}

_SHA_RE = re.compile(r"[0-9a-f]{7,40}")
_PULL = (
    "fragment P on PullRequest{number title state isDraft createdAt closedAt additions deletions "
    "headRefName baseRefName author{login} repository{nameWithOwner}}"
)
_NUMBER = (
    "fragment N on IssueOrPullRequest{__typename ...P ...on Issue{number title state stateReason createdAt "
    "closedAt author{login} closedByPullRequestsReferences(first:5){nodes{...P}}}}"
)
_COMMIT = (
    "fragment C on Commit{oid messageHeadline committedDate author{user{login}} "
    "associatedPullRequests(first:5,orderBy:{field:CREATED_AT,direction:ASC}){nodes{...P}}}"
)
_CONTROL_RE = re.compile("[\\x00-\\x1f\\x7f-\\x9f\\u2028\\u2029]")
# Half characters, which no answer can carry, and the marks that change the direction of a text.
_HIDDEN_RE = re.compile("[\\ud800-\\udfff\\u061c\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]")
_PULL_STATES: Mapping[str, PullState] = {"OPEN": "open", "MERGED": "merged", "CLOSED": "closed"}
_LIKELIEST: tuple[PullState, ...] = ("merged", "open", "draft", "closed")


@dataclass(frozen=True, slots=True)
class GitHubAnswer:
    """What GitHub said, and one word for how the asking went."""

    word: GitHubWord
    facts: WorkFacts


class _Failure(Exception):
    def __init__(self, word: GitHubWord) -> None:
        super().__init__(word)
        self.word = word


# -- the request ------------------------------------------------------------------------------


def _is_repository(name: Any) -> bool:
    """Whether `name` is an `owner/name` that is safe in a query and in an address."""
    return isinstance(name, str) and repository_of(f"https://github.com/{name}") == name


def _is_checked(ref: WorkRef) -> bool:
    if not _is_repository(ref.repo):
        return False
    if ref.kind == "commit":
        return isinstance(ref.value, str) and _SHA_RE.fullmatch(ref.value) is not None
    return isinstance(ref.value, int) and 0 < ref.value < 2**31


def _alias(value: int | str) -> str:
    return f"n{value}" if isinstance(value, int) else f"c{value}"


def _by_repository(refs: Iterable[WorkRef]) -> list[tuple[str, list[int | str]]]:
    groups: dict[str, tuple[str, list[int | str]]] = {}
    for ref in refs:
        repo = cast(str, ref.repo)
        groups.setdefault(repo.lower(), (repo, []))[1].append(ref.value)
    return list(groups.values())


def _query(groups: Sequence[tuple[str, list[int | str]]]) -> str:
    blocks = []
    for index, (repo, values) in enumerate(groups):
        owner, _, name = repo.partition("/")
        items = " ".join(
            f"{_alias(value)}:issueOrPullRequest(number:{value}){{...N}}"
            if isinstance(value, int)
            else f'{_alias(value)}:object(expression:"{value}"){{...C}}'
            for value in values
        )
        blocks.append(f'r{index}:repository(owner:"{owner}",name:"{name}"){{nameWithOwner {items}}}')
    kinds = {type(value) for _, values in groups for value in values}
    # GitHub refuses a query with a fragment that nothing uses.
    fragments = [_PULL, *([_NUMBER] if int in kinds else []), *([_COMMIT] if str in kinds else [])]
    return f"query{{{' '.join(blocks)}}} {' '.join(fragments)}"


def _command() -> str | None:
    """The `gh` to run. A folder that is not absolute depends on where this process stands: skipped."""
    folders = [*os.environ.get("PATH", "").split(os.pathsep), *USUAL_FOLDERS]
    return shutil.which("gh", path=os.pathsep.join(folder for folder in folders if os.path.isabs(folder)))


def _stop(child: subprocess.Popen[bytes]) -> None:
    """End the command and everything it started: it leads a process group of its own."""
    if child.returncode is None:
        with suppress(ProcessLookupError, PermissionError):
            os.killpg(child.pid, signal.SIGKILL)
        child.wait()


def _run(query: str) -> tuple[int, bytes]:
    """The status and the output of one request, within the limits of time and size."""
    if (command := _command()) is None:
        raise _Failure("no_gh")
    variables = {key: value for key in _CHILD_ENV if (value := os.environ.get(key)) is not None}
    # The backend can run with the config folder of Hermes' own screen, which has no login. Only whether the
    # file is there counts; it is never read.
    if not os.path.isfile(os.path.join(variables.get("XDG_CONFIG_HOME", ""), "gh", "hosts.yml")):
        variables.pop("XDG_CONFIG_HOME", None)
    deadline = time.monotonic() + TIMEOUT_S
    try:
        child = subprocess.Popen(
            [command, "api", "graphql", "--hostname", "github.com", "--raw-field", f"query={query}"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env={**variables, **_QUIET},
            cwd="/",
            start_new_session=True,  # no terminal to ask on, and one group to stop
        )
    except (OSError, ValueError):
        raise _Failure("no_gh") from None
    printed = bytearray()
    output = cast(IO[bytes], child.stdout)
    try:
        with output, selectors.DefaultSelector() as selector:
            selector.register(output, selectors.EVENT_READ)
            while True:
                if not selector.select(max(0.0, deadline - time.monotonic())):
                    raise _Failure("timeout")
                if not (part := os.read(output.fileno(), 65_536)):
                    break
                printed += part
                if len(printed) > MAX_ANSWER_BYTES:
                    raise _Failure("failed")
        return child.wait(max(0.0, deadline - time.monotonic())), bytes(printed)
    except subprocess.TimeoutExpired:
        raise _Failure("timeout") from None
    finally:
        _stop(child)


# -- the answer -------------------------------------------------------------------------------


def _text(value: Any) -> str | None:
    """One line of at most `MAX_TEXT` characters, or None."""
    if not isinstance(value, str):
        return None
    line = " ".join(_HIDDEN_RE.sub("", _CONTROL_RE.sub(" ", value[: MAX_TEXT * 8])).split())
    return (line if len(line) <= MAX_TEXT else f"{line[: MAX_TEXT - 1]}\u2026") or None


def _count(value: Any) -> int | None:
    return value if type(value) is int and 0 <= value < 2**53 else None


def _seconds(value: Any) -> int | None:
    try:
        return int(datetime.fromisoformat(value).timestamp())
    except (TypeError, ValueError, OverflowError):
        return None


def _login(account: Any) -> str | None:
    return _text(account.get("login")) if isinstance(account, dict) else None


def _pull(node: Mapping[str, Any], repo: str) -> PullFact:
    word = node["state"]
    closed_at = _seconds(node["closedAt"])
    return PullFact(
        repo=repo,
        number=node["number"],
        state="draft" if word == "OPEN" and node["isDraft"] is True else _PULL_STATES[word],
        title=_text(node["title"]),
        author=_login(node["author"]),
        at=_seconds(node["createdAt"]) if closed_at is None else closed_at,
        closed_at=closed_at,
        head=_text(node["headRefName"]),
        base=_text(node["baseRefName"]),
        additions=_count(node["additions"]),
        deletions=_count(node["deletions"]),
    )


def _pulls(connection: Any, canonical: str, repo: str) -> tuple[PullFact, ...]:
    """The linked pull requests, the likeliest first. One can be in another repository, which counts only
    with a name that an address can hold."""
    found = []
    for node in (connection or {}).get("nodes") or ():
        name = ((node or {}).get("repository") or {}).get("nameWithOwner")
        if name is not None and (name == canonical or _is_repository(name)) and _count(node["number"]):
            found.append(_pull(node, repo if name == canonical else name))
    return tuple(sorted(found, key=lambda pull: _LIKELIEST.index(pull.state)))


def _commit(sha: str, node: Mapping[str, Any], canonical: str, repo: str) -> CommitFact | None:
    """None for what is not that commit: a branch or a tag can have the name that was asked about."""
    oid = node.get("oid")
    if not isinstance(oid, str) or len(oid) != 40 or not oid.startswith(sha) or not _SHA_RE.fullmatch(oid):
        return None
    return CommitFact(
        repo=repo,
        sha=oid,
        title=_text(node["messageHeadline"]),
        author=_login((node["author"] or {}).get("user")),
        at=_seconds(node["committedDate"]),
        pulls=_pulls(node["associatedPullRequests"], canonical, repo),
    )


def _issue(node: Mapping[str, Any], canonical: str, repo: str) -> IssueFact:
    closed_at = _seconds(node["closedAt"])
    closed: IssueState = "not_planned" if node["stateReason"] in ("NOT_PLANNED", "DUPLICATE") else "closed"
    return IssueFact(
        repo=repo,
        number=node["number"],
        state="open" if node["state"] == "OPEN" else closed,
        title=_text(node["title"]),
        author=_login(node["author"]),
        at=_seconds(node["createdAt"]) if closed_at is None else closed_at,
        closed_at=closed_at,
        pulls=_pulls(node["closedByPullRequestsReferences"], canonical, repo),
    )


def _body(status: int, printed: bytes) -> dict[str, Any]:
    """The GraphQL answer. `gh` ends with status 1 also when only one item is unknown, so the output counts.
    What GitHub writes about an error is compared here and goes no further."""
    if status == 4:
        raise _Failure("signed_out")
    if not printed and status == 1:
        raise _Failure("unreachable")
    body = json.loads(printed)
    errors = body.get("errors") or []
    if any(error.get("type") in ("RATE_LIMIT", "RATE_LIMITED") for error in errors):
        raise _Failure("rate_limited")
    if "data" not in body:
        refused, message = str(body.get("status")), str(body.get("message")).lower()
        if refused == "401":
            raise _Failure("signed_out")
        raise _Failure("rate_limited" if refused == "429" or "rate limit" in message else "failed")
    return cast(dict[str, Any], body)


def _item_fact(value: int | str, node: dict[str, Any], canonical: str, repo: str) -> WorkFact | None:
    if isinstance(value, str):
        return _commit(value, node, canonical, repo)
    return _pull(node, repo) if node["__typename"] == "PullRequest" else _issue(node, canonical, repo)


def _request(refs: Sequence[WorkRef], repository: str | None) -> GitHubAnswer:
    """One request. After a failure the facts that were read before it still count."""
    groups = _by_repository(refs)
    facts: dict[WorkKey, WorkFact | None] = {}
    word: GitHubWord = "ok"
    try:
        body = _body(*_run(_query(groups)))
        # Why something is null. Without an entry, GitHub has no such commit.
        reasons = {
            tuple(error.get("path") or ())[:2]: error.get("type") for error in body.get("errors") or ()
        }
        for index, (repo, values) in enumerate(groups):
            block = body["data"][f"r{index}"]
            hidden = block is None and reasons.get((f"r{index}",)) in ("NOT_FOUND", "FORBIDDEN")
            if hidden and repository is not None and repository.lower() == repo.lower():
                word = "no_access"  # the repository exists, so its links stay
            elif hidden:
                facts.update({(repo.lower(), value): None for value in values})
            elif block is None:
                word = "failed"
            for value in values if block is not None else ():
                key, node = (repo.lower(), value), block[_alias(value)]
                if node is not None:
                    # An issue that moved to another repository can answer with its new number.
                    if isinstance(value, str) or node["number"] == value:
                        facts[key] = _item_fact(value, node, block["nameWithOwner"], repo)
                elif reasons.get((f"r{index}", _alias(value)), "NOT_FOUND") == "NOT_FOUND":
                    facts[key] = None
                else:
                    word = "failed"
    except _Failure as failure:
        word = failure.word
    except (LookupError, TypeError, ValueError, AttributeError, RecursionError):
        word = "failed"
    return GitHubAnswer(word, facts)


def ask_github(refs: Iterable[WorkRef], repository: str | None) -> GitHubAnswer:
    """What GitHub says about the first `MAX_ITEMS` of `refs`. `repository` is the one of the Swarm."""
    distinct: dict[WorkKey, WorkRef] = {}
    for ref in refs:
        if _is_checked(ref):
            distinct.setdefault(ref_key(ref), ref)
    items = list(distinct.values())[:MAX_ITEMS]
    if not items:
        return GitHubAnswer("ok", {})
    parts = [items[start : start + ITEMS_PER_REQUEST] for start in range(0, len(items), ITEMS_PER_REQUEST)]
    # Side by side, so that a large Swarm also ends within the time limit of one request.
    with ThreadPoolExecutor(len(parts)) as pool:
        answers = list(pool.map(lambda part: _request(part, repository), parts))
    facts = {key: fact for answer in answers for key, fact in answer.facts.items()}
    return GitHubAnswer(next((a.word for a in answers if a.word != "ok"), "ok"), facts)
