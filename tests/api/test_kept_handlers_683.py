"""The dashboard router imports its handlers once for each state of the plugin's files."""

from __future__ import annotations

import os
import shutil
import sys
import threading
import unittest
from collections.abc import Callable
from pathlib import Path
from types import ModuleType
from typing import Any

from swarm_board.core.failures import RunFailure
from swarm_board.core.models import RunBinding

from .test_http_api import REPO_ROOT, _FakeHTTPException, _ShimCase
from .test_lead_ended import REAPED_ROW, _ShimReaderCase

PACKAGE = "_swarm_board_dashboard_"


def imported() -> set[str]:
    """The packages of the handlers that are importable now."""
    return {name.split(".")[0] for name in sys.modules if name.startswith(PACKAGE)}


class _InstalledCase(_ShimCase):
    """The router of a copy of the plugin, so that a test can reinstall it."""

    def setUp(self) -> None:
        super().setUp()
        self.plugin_root = self.home / "installed"
        self.package = self.plugin_root / "swarm_board"
        shutil.copytree(REPO_ROOT / "swarm_board", self.package)
        shutil.copytree(REPO_ROOT / "dashboard", self.plugin_root / "dashboard")
        shutil.copy(REPO_ROOT / "plugin.yaml", self.plugin_root / "plugin.yaml")
        self.addCleanup(self.forget_imports)

    @staticmethod
    def forget_imports() -> None:
        for name in [name for name in sys.modules if name.startswith(PACKAGE)]:
            del sys.modules[name]

    def edit(self, module: str, old: str, new: str) -> None:
        path = self.package / module
        source = path.read_text(encoding="utf-8")
        self.assertIn(old, source)
        path.write_text(source.replace(old, new), encoding="utf-8")

    def rename_plugin(self, name: str) -> None:
        """A reinstall that a request can see: /health answers with the new name."""
        self.edit("api/handlers.py", 'PLUGIN_NAME = "swarm-board"', f'PLUGIN_NAME = "{name}"')

    def name(self, shim: ModuleType) -> str:
        return str(self.route(shim, "/health")()["plugin"])


class TestOneImportForEachStateOfTheFiles(_InstalledCase):
    def test_requests_share_one_import_while_no_file_changed(self) -> None:
        def requests(shim: ModuleType) -> list[set[str]]:
            seen = []
            for path in ("/health", "/swarms", "/activity", "/health"):
                self.route(shim, path)()
                seen.append(imported())
            return seen

        seen = self.run_shim(requests)
        self.assertEqual(len(seen[0]), 1)
        self.assertEqual(seen, [seen[0]] * 4)

    def test_a_change_in_any_module_reaches_the_next_request(self) -> None:
        def requests(shim: ModuleType) -> list[Any]:
            before = self.route(shim, "/health")()["config"]["stall_minutes"]
            self.edit("core/projection.py", "DEFAULT_STALL_MINUTES = 10", "DEFAULT_STALL_MINUTES = 11")
            return [before, self.route(shim, "/health")()["config"]["stall_minutes"], len(imported())]

        self.assertEqual(self.run_shim(requests), [10, 11, 1])

    def test_one_import_answers_with_the_facts_of_the_store_as_it_is_now(self) -> None:
        """Two Swarms with a Member of the same name, and posts and a failure written between the requests."""
        swarms = [self.seed_swarm(lead, members=("impl-1",)) for lead in ("lead-1", "lead-2")]
        for swarm_id in swarms:
            binding = RunBinding(subagent_id=f"sa-{swarm_id}", child_session_id=f"cs-{swarm_id}")
            self.board().bind_member_run(swarm_id, "impl-1", binding)

        def requests(shim: ModuleType) -> list[Any]:
            def facts() -> list[tuple[Any, ...]]:
                found = []
                for swarm_id in swarms:
                    body = self.route(shim, "/swarms/{swarm_id}")(swarm_id)
                    row = next(m for m in body["overview"]["members"] if m["name"] == "impl-1")
                    member = next(m for m in body["members"] if m["name"] == "impl-1")
                    found.append((member["post_count"], row["unread_mentions"], row.get("failure_kind")))
                return found

            seen = [facts()]
            self.post(swarms[0], "impl-1", "a first post")
            self.post(swarms[0], "coordinator", "@impl-1 one more thing")
            seen.append(facts())
            self.board().finish_member_run(
                f"cs-{swarms[0]}", end_status="failed", failure=RunFailure("limit")
            )
            seen.append(facts())
            return [*seen, len(imported())]

        before, posted, failed, imports = self.run_shim(requests)
        self.assertEqual(before, [(0, 0, None), (0, 0, None)])
        self.assertEqual(posted, [(1, 1, None), (0, 0, None)])
        self.assertEqual(failed, [(1, 1, "limit"), (0, 0, None)])
        self.assertEqual(imports, 1)

    def test_a_replacement_with_the_same_size_and_time_is_seen(self) -> None:
        def requests(shim: ModuleType) -> tuple[str, str]:
            before = self.name(shim)
            path = self.package / "api" / "handlers.py"
            stat = path.stat()
            staged = path.with_suffix(".new")
            source = path.read_text(encoding="utf-8")
            staged.write_text(
                source.replace('NAME = "swarm-board"', 'NAME = "swarm-bored"'), encoding="utf-8"
            )
            os.utime(staged, ns=(stat.st_atime_ns, stat.st_mtime_ns))
            self.assertEqual(staged.stat().st_size, stat.st_size)
            shutil.rmtree(path.parent / "__pycache__", ignore_errors=True)
            staged.replace(path)
            return before, self.name(shim)

        self.assertEqual(self.run_shim(requests), ("swarm-board", "swarm-bored"))

    def test_new_code_that_does_not_import_fails_until_it_is_repaired(self) -> None:
        def requests(shim: ModuleType) -> list[Any]:
            self.name(shim)
            handlers = self.package / "api" / "handlers.py"
            source = handlers.read_text(encoding="utf-8")
            handlers.write_text("this is no Python", encoding="utf-8")
            for _ in range(2):
                with self.assertRaises(SyntaxError):
                    self.name(shim)
            handlers.write_text(source, encoding="utf-8")
            return [self.name(shim), len(imported())]

        self.assertEqual(self.run_shim(requests), ["swarm-board", 1])


class TestRequestsThatMeetAReinstall(_InstalledCase):
    def in_thread(self, run: Callable[[], Any]) -> tuple[threading.Thread, list[Any]]:
        answers: list[Any] = []
        thread = threading.Thread(target=lambda: answers.append(run()), daemon=True)
        thread.start()
        return thread, answers

    def test_a_request_ends_on_the_code_it_started_with(self) -> None:
        """The handlers read the config halfway through a request: the first request waits there, the plugin
        is reinstalled, and a second request runs to its end. Then the first goes on and imports lazily."""
        # What a write does: it imports a module of the package when it needs it, by its relative name.
        self.edit(
            "api/handlers.py",
            "    config = config_diagnostics(raw_config)\n    if raw_config is None:",
            "    config = config_diagnostics(raw_config)\n"
            "    from ..core.projection import DEFAULT_STALL_MINUTES as lazy\n"
            '    config["lazy"] = lazy\n'
            "    if raw_config is None:",
        )
        is_waiting, go_on = threading.Event(), threading.Event()
        waits = [True]

        def requests(shim: ModuleType) -> tuple[Any, Any, int, int]:
            read = shim._read_config

            def slow_read() -> Any:
                if waits and waits.pop():
                    is_waiting.set()
                    self.assertTrue(go_on.wait(30))
                return read()

            shim._read_config = slow_read  # type: ignore[attr-defined]
            first, first_answer = self.in_thread(self.route(shim, "/health"))
            self.assertTrue(is_waiting.wait(30))
            self.rename_plugin("swarm-board-new")
            self.edit("core/projection.py", "DEFAULT_STALL_MINUTES = 10", "DEFAULT_STALL_MINUTES = 11")
            second = self.route(shim, "/health")()
            while_both = len(imported())
            go_on.set()
            first.join(30)
            return first_answer[0], second, while_both, len(imported())

        old, new, while_both, at_the_end = self.run_shim(requests)
        self.assertEqual((old["plugin"], old["config"]["lazy"]), ("swarm-board", 10))
        self.assertEqual((new["plugin"], new["config"]["lazy"]), ("swarm-board-new", 11))
        self.assertEqual((while_both, at_the_end), (2, 1))

    def test_an_import_that_a_reinstall_overtook_is_not_used(self) -> None:
        """The files change between the first module of an import and the last one. Without a second look, the
        request would run new handlers on the old core."""
        marker = self.home / "reinstalled"
        self.edit(
            "api/handlers.py",
            'PLUGIN_NAME = "swarm-board"',
            "from pathlib import Path as _P\n"
            f"if not _P({str(marker)!r}).exists():\n"
            f"    _P({str(marker)!r}).touch()\n"
            f"    _core = _P({str(self.package / 'core' / 'projection.py')!r})\n"
            '    _text = _core.read_text(encoding="utf-8")\n'
            '    _text = _text.replace("STALL_MINUTES = 10", "STALL_MINUTES = 11")\n'
            '    _core.write_text(_text, encoding="utf-8")\n'
            'PLUGIN_NAME = "swarm-board"',
        )
        body = self.run_shim(lambda shim: self.route(shim, "/health")())
        self.assertTrue(marker.exists())
        self.assertEqual(body["config"]["stall_minutes"], 11)

    def test_files_that_never_come_to_rest_are_an_error_and_not_a_mixture(self) -> None:
        self.edit(
            "api/handlers.py",
            'PLUGIN_NAME = "swarm-board"',
            "from pathlib import Path as _P\n"
            f"_extra = _P({str(self.package / 'core' / 'extra.py')!r})\n"
            '_extra.write_text((_extra.read_text() if _extra.exists() else "") + "#\\n")\n'
            'PLUGIN_NAME = "swarm-board"',
        )

        def request(shim: ModuleType) -> tuple[int, str, set[str]]:
            with self.assertRaises(_FakeHTTPException) as caught:
                self.route(shim, "/health")()
            return caught.exception.status_code, caught.exception.detail["code"], imported()

        self.assertEqual(self.run_shim(request), (503, "plugin_changing", set()))

    def test_many_requests_at_once_share_one_import(self) -> None:
        count = self.home / "imports"
        self.edit(
            "api/handlers.py",
            'PLUGIN_NAME = "swarm-board"',
            f"with open({str(count)!r}, 'a') as _f:\n    _f.write('x')\nPLUGIN_NAME = \"swarm-board\"",
        )

        def requests(shim: ModuleType) -> list[str]:
            threads = [self.in_thread(lambda: self.name(shim)) for _ in range(8)]
            for thread, _ in threads:
                thread.join(60)
            return [answers[0] for _, answers in threads]

        self.assertEqual(self.run_shim(requests), ["swarm-board"] * 8)
        self.assertEqual(Path(count).read_text(encoding="utf-8"), "x")


class _WaitingRow(dict[str, Any]):
    """The row of a session whose first title lookup waits, as on a busy store."""

    def __init__(self, title: str) -> None:
        super().__init__(REAPED_ROW, title=title)
        self.is_waiting, self.go_on, self.looks = threading.Event(), threading.Event(), 0

    def get(self, key: str, default: Any = None) -> Any:
        if key == "title":
            self.looks += 1
            if self.looks == 1:
                self.is_waiting.set()
                self.go_on.wait(30)
        return super().get(key, default)


class TestSessionStoreAndAReinstall(_InstalledCase, _ShimReaderCase):
    """Each request has a session store of its own, whichever code it runs on."""

    def setUp(self) -> None:
        super().setUp()
        self.seed_swarm("lead-1")  # idle since T0: stalled, so the end of its session is looked up too
        self.closed: list[int] = []

    def fake_modules(self, **options: bool) -> dict[str, ModuleType | None]:
        modules = super().fake_modules(**options)
        reader = vars(modules["persistence_assembly"])["open_persistence_reader"]
        closed = self.closed

        class _Counted(reader):  # type: ignore[misc, valid-type]
            def __exit__(self, *exc: object) -> None:
                closed.append(1)

        vars(modules["persistence_assembly"])["open_persistence_reader"] = _Counted
        return modules

    @staticmethod
    def said(body: Any) -> list[tuple[Any, Any]]:
        return [(s["lead_session_title"], s["lead_ended"]) for s in body["swarms"]]

    def test_a_request_keeps_its_store_and_its_code_when_the_files_change_under_it(self) -> None:
        row = _WaitingRow("Garden talk")
        self.stores[str(self.home)] = {"lead-1": row}

        def requests(shim: ModuleType) -> list[Any]:
            answers: list[Any] = []
            first = threading.Thread(
                target=lambda: answers.append(self.route(shim, "/swarms")()), daemon=True
            )
            first.start()
            self.assertTrue(row.is_waiting.wait(30))
            self.edit(
                "api/handlers.py", "titles = dict(reader(session_ids))", "titles = {'lead-1': 'New code'}"
            )
            second = self.route(shim, "/swarms")()
            during = (len(self.closed), len(imported()))
            row.go_on.set()
            first.join(30)
            return [self.said(answers[0]), self.said(second), during, len(imported())]

        old, new, during, left = self.run_shim(requests)
        self.assertEqual((old, new), ([("Garden talk", True)], [("New code", True)]))
        self.assertEqual((during, left), ((1, 2), 1))
        self.assertEqual((len(self.opened), len(self.closed)), (2, 2))

    def test_titles_go_and_come_back_with_the_code_that_knows_them(self) -> None:
        self.stores[str(self.home)] = {"lead-1": {**REAPED_ROW, "title": "Garden talk"}}
        path = self.package / "api" / "handlers.py"

        def requests(shim: ModuleType) -> list[Any]:
            now = path.read_text(encoding="utf-8")
            seen = [self.said(self.route(shim, "/swarms")())]
            older = now.replace("SessionTitlesReader", "Unknown").replace("session_titles_reader", "unknown")
            for source in (older, now):
                path.write_text(source, encoding="utf-8")
                seen.append(self.said(self.route(shim, "/swarms")()))
            return seen

        named, unnamed = [("Garden talk", True)], [(None, True)]
        self.assertEqual(self.run_shim(requests), [named, unnamed, named])
        self.assertEqual((len(self.opened), len(self.closed)), (3, 3))


if __name__ == "__main__":
    unittest.main()
