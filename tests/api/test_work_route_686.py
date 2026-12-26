"""`GET /swarms/{id}/work`: which issues, pull requests and commits each Member worked on."""

from __future__ import annotations

import contextlib
import hashlib
import importlib
import importlib.util
import json
import re
import sqlite3
import subprocess
import time
import unittest
from collections.abc import Callable, Iterator
from pathlib import Path
from types import ModuleType, SimpleNamespace
from typing import Any
from unittest import mock

from swarm_board.api.handlers import ApiContext
from swarm_board.core.models import COORDINATOR_NAME, MemberRole, MemberSpec, SwarmSpec

from .test_http_api import _ApiCase, _FakeRequest, _ShimCase
from .test_lead_ended import _ShimReaderCase

PLUGIN_ROOT = Path(__file__).resolve().parents[2]
REPO = "acme/app"
ROOT = "/srv/app"
SHA = "9f1df0b"


def issue(number: int, repo: str = REPO) -> dict[str, Any]:
    url = f"https://github.com/{repo}/issues/{number}"
    return {"kind": "issue", "number": number, "repo": repo, "url": url, "state": None, "title": None}


def pull(number: int, repo: str = REPO) -> dict[str, Any]:
    url = f"https://github.com/{repo}/pull/{number}"
    return {"kind": "pull_request", "number": number, "repo": repo, "url": url, "state": None, "title": None}


def commit(sha: str, repo: str = REPO) -> dict[str, Any]:
    url = f"https://github.com/{repo}/commit/{sha}"
    head = {"kind": "commit", "sha": sha, "repo": repo, "url": url}
    return {**head, "state": None, "title": None, "confirmed": False}


@contextlib.contextmanager
def traced_statements() -> Iterator[list[str]]:
    real_connect = sqlite3.connect
    statements: list[str] = []

    def connect(*args: Any, **kwargs: Any) -> sqlite3.Connection:
        conn: sqlite3.Connection = real_connect(*args, **kwargs)
        conn.set_trace_callback(statements.append)
        return conn

    with mock.patch.object(sqlite3, "connect", connect):
        yield statements


class _WorkCase(_ApiCase):
    def setUp(self) -> None:
        super().setUp()
        self.roots: dict[str, str | None] = {}
        self.repositories: dict[str, str | None] = {ROOT: REPO}
        self.sessions_read: list[str] = []
        self.roots_read: list[str] = []
        self.session_reader: Callable[[str], str | None] | None = self.read_session

    def read_session(self, session_id: str) -> str | None:
        self.sessions_read.append(session_id)
        return self.roots.get(session_id)

    def read_repository(self, root: str) -> str | None:
        self.roots_read.append(root)
        return self.repositories.get(root)

    def ctx(self) -> ApiContext:
        return ApiContext(
            db_path=self.db_path,
            config_reader=lambda: self.config,
            clock=self.clock,
            session_root_reader=self.session_reader,
            repository_reader=self.read_repository,
        )

    def swarm(self, briefs: dict[str, str | None], **roles: MemberRole) -> str:
        members = tuple(
            MemberSpec(name=name, role=roles.get(name.replace("-", "_"), "worker"), brief=brief)
            for name, brief in briefs.items()
        )
        spec = SwarmSpec(
            title="Work",
            lead_session_id="lead",
            lead_conversation_id="conv",
            members=members,
            max_live_members=200,
        )
        return self.board().create_swarm(spec).id

    def run_in(self, swarm_id: str, name: str, root: str | None = ROOT) -> None:
        self.start(swarm_id, name)
        self.roots[f"cs-{name}"] = root

    def work(self, swarm_id: str) -> dict[str, Any]:
        return self.get_ok(f"/swarms/{swarm_id}/work")

    def members(self, swarm_id: str) -> dict[str, Any]:
        return dict(self.work(swarm_id)["members"])

    def turn(self, value: Any) -> None:
        self.config = {"plugins": {"entries": {"swarm-board": {"settings": {"show_work_links": value}}}}}


class TestWorkRoute(_WorkCase):
    def test_the_answer_names_members_numbers_and_commits_and_no_text(self) -> None:
        sid = self.swarm(
            {"impl-1": "Build issue 12", "rev-1": None, "s-1": f"Look at PR {40}", "w-1": "Write the guide"},
            rev_1="verifier",
            s_1="scout",
        )
        self.run_in(sid, "impl-1")
        self.post(sid, "impl-1", f"[done] @coordinator issue 13 and PR {41} are ready, commit {SHA}")
        self.post(sid, "rev-1", f"[done] issue 12 holds at {SHA}\nACCEPT @impl-1")
        self.post(sid, "s-1", f"[done] read it all at commit {SHA}")
        self.post(sid, "w-1", "[checkpoint] half of the guide is ready")
        self.post(sid, COORDINATOR_NAME, "[done] issue 99")
        self.assertEqual(
            self.work(sid),
            {
                "id": sid,
                "rev": self.get_ok(f"/swarms/{sid}")["rev"],
                "enabled": True,
                "github": "not_asked",
                "members": {
                    "impl-1": [issue(12), issue(13), pull(41), commit(SHA)],
                    "rev-1": [issue(12), commit(SHA)],
                    "s-1": [pull(40)],
                },
            },
        )

    def test_a_commit_says_that_it_was_not_confirmed(self) -> None:
        sid = self.swarm({"impl-1": f"Go on with https://github.com/{REPO}/issues/12"})
        self.run_in(sid, "impl-1")
        self.post(sid, "impl-1", f"[done] commit {SHA}")
        number, named = self.members(sid)["impl-1"]
        self.assertNotIn("confirmed", number)
        self.assertIs(named["confirmed"], False)

    def test_a_number_and_its_address_are_one_line_once_the_repository_is_known(self) -> None:
        sid = self.swarm({"impl-1": "Build issue 12"})
        self.run_in(sid, "impl-1")
        self.post(sid, "impl-1", "[done] https://github.com/Acme/App/issues/12")
        self.assertEqual(self.members(sid), {"impl-1": [issue(12)]})

    def test_an_unknown_swarm_and_a_missing_store_are_not_found(self) -> None:
        self.assertEqual(self.get("/swarms/sw_none/work").status, 404)
        self.assertFalse(self.db_path.exists())
        self.swarm({"impl-1": None})
        self.assertEqual(self.get("/swarms/sw_none/work").status, 404)
        self.turn(False)
        self.assertEqual(self.get("/swarms/sw_none/work").status, 404)

    def test_the_store_stays_the_same_byte_for_byte(self) -> None:
        sid = self.swarm({"impl-1": "Build issue 12"})
        self.run_in(sid, "impl-1")

        def files() -> dict[str, str]:
            folder = self.db_path.parent
            return {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in folder.iterdir()}

        before = files()
        self.assertEqual(self.members(sid), {"impl-1": [issue(12)]})
        self.assertEqual(files(), before)


class TestRepositoryOfBareNumbers(_WorkCase):
    ADDRESS = "https://github.com/acme/other/issues/7"

    def setUp(self) -> None:
        super().setUp()
        # `first` runs first and `last` last; `named` gives an address, which needs no repository.
        self.sid = self.swarm(
            {
                "first": "Build issue 12",
                "middle": "Build issue 13",
                "last": f"commit {SHA}",
                "named": self.ADDRESS,
            }
        )
        self.post(self.sid, "last", f"[done] commit {SHA}")

    def assert_only_the_address(self) -> None:
        self.assertEqual(self.members(self.sid), {"named": [issue(7, "acme/other")]})

    def test_the_first_and_the_newest_run_decide_together(self) -> None:
        self.run_in(self.sid, "first")
        self.run_in(self.sid, "middle", "/srv/elsewhere")
        self.run_in(self.sid, "last")
        expected = {
            "first": [issue(12)],
            "middle": [issue(13)],
            "last": [commit(SHA)],
            "named": [issue(7, "acme/other")],
        }
        self.assertEqual(self.members(self.sid), expected)
        self.assertEqual((self.sessions_read, self.roots_read), (["cs-first", "cs-last"], [ROOT]))

    def test_two_roots_give_no_bare_link(self) -> None:
        self.run_in(self.sid, "first")
        self.run_in(self.sid, "last", "/srv/elsewhere")
        self.repositories["/srv/elsewhere"] = REPO
        self.assert_only_the_address()
        self.assertEqual(self.roots_read, [])

    def test_no_root_gives_no_bare_link(self) -> None:
        for root in (None, ""):
            with self.subTest(root=root):
                self.run_in(self.sid, "first", root)
                self.assert_only_the_address()
        self.assertEqual(self.roots_read, [])

    def test_a_deleted_session_gives_no_bare_link(self) -> None:
        self.run_in(self.sid, "first")
        self.run_in(self.sid, "last")
        del self.roots["cs-first"]
        self.assert_only_the_address()

    def test_no_run_gives_no_bare_link(self) -> None:
        self.assert_only_the_address()
        self.assertEqual(self.sessions_read, [])

    def test_a_run_without_a_session_gives_no_bare_link(self) -> None:
        self.run_in(self.sid, "first")
        self.run_in(self.sid, "last")
        with contextlib.closing(sqlite3.connect(self.db_path)) as conn, conn:
            conn.execute("UPDATE member_runs SET child_session_id = NULL WHERE member = 'last'")
        self.assert_only_the_address()

    def test_a_root_without_one_repository_gives_no_bare_link(self) -> None:
        self.run_in(self.sid, "first")
        self.repositories[ROOT] = None
        self.assert_only_the_address()
        self.assertEqual(self.roots_read, [ROOT])

    def test_a_failure_gives_no_bare_link_and_no_error(self) -> None:
        self.run_in(self.sid, "first")
        failure = mock.Mock(side_effect=OSError("the store is busy"))
        with mock.patch.object(self, "read_repository", failure):
            self.assert_only_the_address()
        self.session_reader = failure
        self.assert_only_the_address()
        self.session_reader = None
        self.assert_only_the_address()

    def test_a_bare_commit_alone_starts_the_lookup(self) -> None:
        self.run_in(self.sid, "last")
        self.assertEqual(self.members(self.sid)["last"], [commit(SHA)])
        self.assertEqual(self.roots_read, [ROOT])

    def test_addresses_alone_start_no_lookup(self) -> None:
        sid = self.board().create_swarm(
            SwarmSpec(
                title="Addresses",
                lead_session_id="lead-2",
                lead_conversation_id="conv-2",
                members=(MemberSpec(name="named", brief=self.ADDRESS), MemberSpec(name="w-1", brief="Write")),
            )
        )
        self.run_in(sid.id, "named")
        self.assertEqual(self.members(sid.id), {"named": [issue(7, "acme/other")]})
        self.assertEqual((self.sessions_read, self.roots_read), ([], []))


class TestSetting(_WorkCase):
    def test_off_reads_no_post_no_session_and_no_git(self) -> None:
        sid = self.swarm({"impl-1": "Build issue 12"})
        self.run_in(sid, "impl-1")
        self.turn(False)
        with traced_statements() as statements:
            body = self.work(sid)
        rev = self.get_ok(f"/swarms/{sid}")["rev"]
        self.assertEqual(
            body, {"id": sid, "rev": rev, "enabled": False, "github": "not_asked", "members": {}}
        )
        self.assertTrue(statements)
        for table in ("messages", "members", "member_runs"):
            self.assertFalse([s for s in statements if table in s], table)
        self.assertEqual((self.sessions_read, self.roots_read), ([], []))

    def test_only_false_turns_it_off(self) -> None:
        sid = self.swarm({"impl-1": "Build issue 12"})
        self.run_in(sid, "impl-1")
        self.assertIs(self.work(sid)["enabled"], True)
        for value in (True, None, 0, "", "off"):
            with self.subTest(value=value):
                self.turn(value)
                self.assertEqual(self.work(sid)["members"], {"impl-1": [issue(12)]})


class TestWhatTheTextsSay(unittest.TestCase):
    """The setting and the guides promise what the plugin does, and no more."""

    def test_the_setting_speaks_of_the_api_and_of_the_pane_and_the_guide_repeats_it(self) -> None:
        manifest = (PLUGIN_ROOT / "plugin.yaml").read_text(encoding="utf-8")
        found = re.search(r'\n  show_work_links:\n(?:    .*\n)*?    description: "(.*)"\n', manifest)
        description = found[1] if found is not None else ""
        self.assertIn("the plugin's API names the issues, pull requests and commits", description)
        self.assertIn("the tab Members shows them as links", description)
        self.assertIn("The visible Members list or an authenticated dashboard client", description)
        self.assertNotIn("only while the Members tab is open", description)
        guide = (PLUGIN_ROOT / "docs/operations.md").read_text(encoding="utf-8")
        self.assertIn(f"plugins.entries.swarm-board.settings.show_work_links — {description}\n", guide)

    def test_the_guides_say_what_starts_the_local_git(self) -> None:
        guide = (PLUGIN_ROOT / "docs/operations.md").read_text(encoding="utf-8")
        section = guide.split("\n### Work links\n")[1].split("\n## ")[0]
        for text in (section, (PLUGIN_ROOT / "README.md").read_text(encoding="utf-8")):
            self.assertIn("a bare number of an issue or a pull request, or a bare sha of a commit", text)


class TestCost(_WorkCase):
    LIMIT = 0.06  # seconds of CPU, without git
    SENTENCE = "The parser reads each line once and the tests cover the empty file."

    def filled(self, briefs: list[str], posts: list[str]) -> str:
        """A Swarm of 200 Members with these texts, dealt out one by one."""
        names = [f"impl-{n}" for n in range(200)]
        sid = self.swarm(dict.fromkeys(names, None))
        texts = [("brief", text) for text in briefs] + [("post", text) for text in posts]
        rows = [(sid, seq + 1, names[seq % 200], kind, text) for seq, (kind, text) in enumerate(texts)]
        with contextlib.closing(sqlite3.connect(self.db_path)) as conn, conn:
            conn.executemany(
                "INSERT INTO messages (swarm_id, seq, author, kind, text, created_at) "
                "VALUES (?, ?, ?, ?, ?, 0)",
                rows,
            )
            conn.executemany(
                "UPDATE members SET brief_seq = ? WHERE swarm_id = ? AND name = ?",
                [(seq, sid, name) for _, seq, name, kind, _ in rows if kind == "brief"],
            )
        self.run_in(sid, "impl-0")
        return sid

    def least_cpu_seconds(self, sid: str) -> float:
        def cpu_seconds() -> float:
            start = time.process_time()
            self.work(sid)
            return time.process_time() - start

        return min(cpu_seconds() for _ in range(5))

    def test_200_members_and_900_posts_take_less_than_60_ms(self) -> None:
        filler = f"{self.SENTENCE} " * 20
        texts = [f"issue {100 + n} is ready at {SHA}. {filler}" for n in range(900)]
        sid = self.filled(texts[:200], [f"[done] @coordinator #12: {text}" for text in texts[200:]])
        self.assertEqual(sum(len(refs) for refs in self.members(sid).values()), 900 + 200)
        self.assertLess(self.least_cpu_seconds(sid), self.LIMIT)

    def test_a_mix_of_long_posts_with_and_without_a_mark_takes_less_than_60_ms(self) -> None:
        lines = f"{self.SENTENCE}\n- `{self.SENTENCE}`\n" * 40

        def post(number: int) -> str:
            # From one line to the longest post the Board takes, and one of three without a mark.
            mark = "[done] @coordinator #12: " if number % 3 else ""
            text = f"{mark}issue {100 + number} is ready at {SHA}.\n{lines}"
            return text[: (400, 1000, 1400, 2400, 4096)[number % 5]]

        sid = self.filled(
            [f"Build issue {100 + n}.\n{lines}"[:2000] for n in range(200)], [*map(post, range(900))]
        )
        found = [ref for refs in self.members(sid).values() for ref in refs]
        self.assertEqual(len([ref for ref in found if ref["kind"] == "commit"]), 200)
        self.assertEqual(
            {ref["number"] for ref in found if ref["kind"] == "issue"} - set(range(100, 300)),
            {100 + number for number in range(200, 900) if number % 3},
        )
        self.assertLess(self.least_cpu_seconds(sid), self.LIMIT)


class TestWorkThroughTheShim(_ShimReaderCase):
    """The route behind the catch-all of `dashboard/plugin_api.py`, with the real git."""

    def setUp(self) -> None:
        super().setUp()
        self.token = "ghp_" + "invented"
        self.root = self.home / "app"
        for arguments in (
            ("init", "-q", str(self.root)),
            (
                "-C",
                str(self.root),
                "remote",
                "add",
                "origin",
                "https://" + f"user:{self.token}@" + f"github.com/{REPO}.git",
            ),
        ):
            subprocess.run(["git", *arguments], check=True, capture_output=True)
        self.sid = self.seed_swarm(members=("impl-1",))
        self.start(self.sid, "impl-1")
        self.post(self.sid, "impl-1", "[done] issue 12")
        row = {"ended_at": None, "end_reason": None, "git_repo_root": str(self.root)}
        self.stores[str(self.profile_dir("default"))] = {"cs-impl-1": row}

    def answer(self) -> Any:
        request = _FakeRequest({})
        return self.run_shim(
            lambda shim: self.route(shim, "/{path:path}")(path=f"swarms/{self.sid}/work", request=request)
        )

    def test_the_session_store_and_the_remote_give_the_repository(self) -> None:
        body = self.answer()
        self.assertEqual(body["members"], {"impl-1": [issue(12)]})
        self.assertNotIn(self.token, json.dumps(body))

    def test_the_setting_of_the_bound_profile_counts(self) -> None:
        settings = {"show_work_links": False}
        self.profile_configs["default"] = {"plugins": {"entries": {"swarm-board": {"settings": settings}}}}
        self.assertIs(self.answer()["enabled"], False)
        self.assertEqual(self.opened, [])

    def test_a_failure_of_the_session_store_gives_no_bare_link(self) -> None:
        for error in (ModuleNotFoundError("No module named 'persistence_assembly'"), OSError("no state.db")):
            with self.subTest(error=error):
                self.storage_error = error
                self.assertEqual(self.answer()["members"], {})

    def test_handlers_of_an_older_install_get_what_they_know(self) -> None:
        given: dict[str, Any] = {}
        older = SimpleNamespace(
            ApiContext=lambda **known: given.update(known),
            dispatch=lambda *_: SimpleNamespace(status=200, body={}),
        )

        loader = SimpleNamespace(current=lambda: contextlib.nullcontext(older))

        def serve(shim: ModuleType) -> Any:
            with mock.patch.object(shim, "_handlers", loader):
                return self.route(shim, "/health")()

        self.assertEqual(self.run_shim(serve), {})
        self.assertEqual(set(given), {"db_path", "config_reader", "journal_policy", "session_end_reader"})


@unittest.skipUnless(
    importlib.util.find_spec("persistence_assembly") is not None,
    "Hermes' session store is only in Hermes' runtime",
)
class TestWorkWithRealSessionStore(_ShimCase):
    """Hermes' own session store behind the shim, in a profile under /var/tmp."""

    def test_the_root_comes_from_hermes_and_its_store_is_only_read(self) -> None:
        root = self.home / "app"
        subprocess.run(["git", "init", "-q", str(root)], check=True, capture_output=True)
        remote = ("remote", "add", "origin", f"https://github.com/{REPO}")
        subprocess.run(["git", "-C", str(root), *remote], check=True, capture_output=True)
        sessions = importlib.import_module("persistence.conversation.sessions")
        assembly = importlib.import_module("persistence_assembly")
        with assembly.open_persistence(assembly.profile_scope(home=self.home), eager=True) as store:
            new = sessions.NewSession(session_id="cs-impl-1", source="tool", git_repo_root=str(root))
            store.sessions.create(new)
        sid = self.seed_swarm(members=("impl-1",))
        self.start(sid, "impl-1")
        self.post(sid, "impl-1", "[done] issue 12")

        def serve(shim: ModuleType) -> Any:
            return self.route(shim, "/{path:path}")(path=f"swarms/{sid}/work", request=_FakeRequest({}))

        state: Path = self.home / "state.db"
        before = state.read_bytes()
        with mock.patch.dict("os.environ", {"HERMES_HOME": str(self.home)}):
            body = self.run_shim(serve, real_hermes_config=True)
        self.assertEqual(body["members"], {"impl-1": [issue(12)]})
        self.assertEqual(state.read_bytes(), before)


if __name__ == "__main__":
    unittest.main()
