"""Run the unit tests of ``tests`` in parts, one process per test file, several at a time.

``scripts/check.sh`` starts it once per Python, from the repository root:

    <python> -m unittest discover -s scripts -p unit_test_parts.py

unittest is the way in because ``hermes --run-module`` runs a module by name and nothing puts this
folder on its path. unittest imports this file and calls ``load_tests``, which never returns.

Environment: SWARM_BOARD_TEST_PARTS_AT_ONCE, SWARM_BOARD_TEST_FOLDER (an empty folder of this run)
and HERMES_HOME, whose config.yaml every part gets in a Hermes home of its own.

One process finds the tests with unittest's own discovery and writes down their names. Each part is
then forked from a process that has imported no test, so a value that a module makes at import (a
folder, a port, a lock) belongs to one part. A worker that is free takes the next file. At the end the
names that ran must be the names that were found, each as often as discovery found it.
"""

from __future__ import annotations

import atexit
import contextlib
import ctypes
import json
import os
import signal
import sys
import tempfile
import time
import traceback
import unittest
from collections import Counter
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from pathlib import Path
from types import FrameType, ModuleType
from typing import Any, NoReturn

STOP_SIGNALS = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)
PR_SET_PDEATHSIG = 1
PR_SET_CHILD_SUBREAPER = 36


class _Stop(BaseException):
    """A stop signal arrived."""


def _prctl(option: int, value: int) -> None:
    """Linux only; elsewhere the gate still runs, without this protection."""
    call = getattr(ctypes.CDLL(None), "prctl", None)
    if call is not None:
        call(option, value, 0, 0, 0)


def _each_test(suite: unittest.TestSuite) -> Iterator[unittest.TestCase]:
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            yield from _each_test(item)
        else:
            yield item


class _FindingLoader(unittest.TestLoader):
    """Remembers which module each test came from."""

    def __init__(self) -> None:
        super().__init__()
        self.found: dict[str, list[str]] = {}

    def loadTestsFromModule(
        self, module: ModuleType, *args: Any, pattern: str | None = None
    ) -> unittest.TestSuite:
        suite = super().loadTestsFromModule(module, *args, pattern=pattern)
        self.found[module.__name__] = [test.id() for test in _each_test(suite)]
        return suite


class _OneFileLoader(unittest.TestLoader):
    """Discovery as unittest does it, for one file."""

    def __init__(self, file: Path) -> None:
        super().__init__()
        self._file = file.resolve()

    def _match_path(self, path: str, full_path: str, pattern: str) -> bool:
        return Path(full_path).resolve() == self._file


class _NamedResult(unittest.TextTestResult):
    """Writes down the name of each test that starts."""

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self.names: list[str] = []

    def startTest(self, test: unittest.TestCase) -> None:
        self.names.append(test.id())
        super().startTest(test)


def _find(report: Path) -> bool:
    loader = _FindingLoader()
    names = Counter(test.id() for test in _each_test(loader.discover("tests", top_level_dir=".")))
    parts = {module: ids for module, ids in loader.found.items() if ids}
    # A file that cannot be imported, or skips itself at import, is one test named after its module.
    for name in names - Counter(name for ids in parts.values() for name in ids):
        parts[name.removeprefix("unittest.loader.").partition(".")[2]] = [name]
    report.write_text(json.dumps({"names": list(names.elements()), "modules": sorted(parts)}))
    return True


def _run_file(module: str, report: Path) -> bool:
    suite = _OneFileLoader(Path(*module.split(".")).with_suffix(".py")).discover("tests", top_level_dir=".")
    result = unittest.TextTestRunner(verbosity=2, resultclass=_NamedResult).run(suite)
    assert isinstance(result, _NamedResult)
    report.write_text(json.dumps({"names": result.names, "skipped": len(result.skipped)}))
    return result.wasSuccessful()


def _own_folders(folder: Path, config: bytes) -> None:
    home, tmp = folder / "hermes-home", folder / "tmp"
    home.mkdir(parents=True)
    tmp.mkdir()
    (home / "config.yaml").write_bytes(config)
    os.environ.update(HERMES_HOME=str(home), TMPDIR=str(tmp))
    tempfile.tempdir = None
    # Many tests ask for a folder in /var/tmp by name, so that a plain unittest run never uses /tmp.
    # Here that folder goes to the part too, and a stopped run leaves nothing in /var/tmp.
    make = tempfile.mkdtemp
    tempfile.mkdtemp = lambda suffix=None, prefix=None, dir=None: make(  # type: ignore[assignment]
        suffix, prefix, None if dir == "/var/tmp" else dir
    )


@dataclass
class _Part:
    name: str
    folder: Path
    status: int = 0

    @property
    def log(self) -> str:
        return (self.folder / "log").read_text(encoding="utf-8", errors="replace")

    def report(self) -> dict[str, Any] | None:
        with contextlib.suppress(OSError, ValueError):
            found: dict[str, Any] = json.loads((self.folder / "report.json").read_text())
            return found
        return None

    def problem(self) -> str | None:
        """Why this part failed, or None."""
        code = os.waitstatus_to_exitcode(self.status)
        report = self.report()
        if code < 0:
            return f"ended by {signal.Signals(-code).name}"
        if code > 1 or (code == 1 and report is None):
            return f"exit code {code}"
        if report is None:
            return "exit code 0 before its tests ended"
        if not report["names"]:
            return "ran 0 tests"
        return "failed" if code else None

    def detail(self) -> str:
        """The errors that unittest printed, or the last lines when it did not come that far."""
        _, line, errors = self.log.partition("=" * 70 + "\n")
        return line + errors.partition("\nRan ")[0] if line else "\n".join(self.log.splitlines()[-20:])


class _Runner:
    def __init__(self, folder: Path, config: bytes) -> None:
        self.folder = folder
        self.config = config
        self.running: dict[int, _Part] = {}
        self.old_handlers: dict[int, Any] = {}

    def _stop(self, signum: int, _frame: FrameType | None) -> None:
        raise _Stop(signum)

    def __enter__(self) -> _Runner:
        # A process whose parent ends becomes a child of this one, so none can get away.
        _prctl(PR_SET_CHILD_SUBREAPER, 1)
        for signum in STOP_SIGNALS:
            self.old_handlers[signum] = signal.signal(signum, self._stop)
        return self

    def __exit__(self, *_exc: object) -> None:
        for signum in STOP_SIGNALS:
            signal.signal(signum, signal.SIG_IGN)
        for pid in self.running:
            with contextlib.suppress(OSError):
                os.killpg(pid, signal.SIGKILL)
        while children := _children():
            for pid in children:
                with contextlib.suppress(OSError):
                    os.kill(pid, signal.SIGKILL)
            os.wait()

    def start(self, name: str, work: Callable[[Path], bool]) -> None:
        part = _Part(name, self.folder / name)
        sys.stdout.flush()
        sys.stderr.flush()
        pid = os.fork()
        if pid == 0:
            self._in_child(part, work)
        self.running[pid] = part

    def _in_child(self, part: _Part, work: Callable[[Path], bool]) -> NoReturn:
        code = 1
        try:
            for signum, handler in self.old_handlers.items():
                signal.signal(signum, handler)
            os.setsid()
            _prctl(PR_SET_PDEATHSIG, signal.SIGKILL)  # a part never outlives a killed runner
            atexit._clear()  # what the launcher registered is for the launcher's own end
            _own_folders(part.folder, self.config)
            log = os.open(part.folder / "log", os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
            os.dup2(log, 1)
            os.dup2(log, 2)
            code = 0 if work(part.folder / "report.json") else 1
        except BaseException:
            traceback.print_exc()
        finally:
            atexit._run_exitfuncs()
            sys.stdout.flush()
            sys.stderr.flush()
            os._exit(code)

    def next_ended(self) -> _Part:
        while True:
            ended = os.waitid(os.P_ALL, 0, os.WEXITED | os.WNOWAIT)
            assert ended is not None
            if ended.si_pid in self.running:
                # The group goes before the part is reaped: until then nobody else can get its number.
                with contextlib.suppress(OSError):
                    os.killpg(ended.si_pid, signal.SIGKILL)
            _, status = os.waitpid(ended.si_pid, 0)
            part = self.running.pop(ended.si_pid, None)
            if part is not None:
                part.status = status
                return part


def _children() -> list[int]:
    own, found = os.getpid(), []
    for entry in Path("/proc").glob("[0-9]*"):
        with contextlib.suppress(OSError):
            if int((entry / "stat").read_text(errors="replace").rpartition(")")[2].split()[1]) == own:
                found.append(int(entry.name))
    return found


def _run_all(runner: _Runner, at_once: int) -> bool:
    started = time.monotonic()
    runner.start("discovery", _find)
    discovery = runner.next_ended()
    plan = discovery.report()
    if plan is None or discovery.problem():
        print(f"{discovery.detail()}\n\nthe search for tests: {discovery.problem()}\nRan 0 tests\n\nFAILED")
        return False

    waiting = list(plan["modules"])
    ended: list[_Part] = []
    while waiting or runner.running:
        while waiting and len(runner.running) < at_once:
            module = waiting.pop(0)
            runner.start(module, lambda report, module=module: _run_file(module, report))  # type: ignore[misc]
        ended.append(runner.next_ended())

    ran: Counter[str] = Counter()
    skipped, summary = 0, []
    for part in sorted(ended, key=lambda part: part.name):
        report = part.report() or {"names": [], "skipped": 0}
        ran.update(report["names"])
        skipped += report["skipped"]
        if problem := part.problem():
            print(f"{part.detail()}\n")
            summary.append(f"{part.name}: {problem}")
    planned = Counter(plan["names"])
    missing = sorted((planned - ran).elements())
    summary += [f"did not run to its end: {name}" for name in missing[:10]]
    if missing[10:]:
        summary.append(f"did not run to their end: {len(missing) - 10} more")
    summary += [f"ran more than once: {name}" for name in sorted(ran - planned)]
    print("\n".join(summary))
    seconds = f"{time.monotonic() - started:.3f}s"
    print(f"Ran {ran.total()} tests in {seconds} ({len(ended)} files, {at_once} at once)\n")
    ok = not summary and ran == planned and ran.total() > 0
    print(f"{'OK' if ok else 'FAILED'} (skipped={skipped})")
    return ok


def load_tests(_loader: unittest.TestLoader, _tests: unittest.TestSuite, _pattern: str | None) -> NoReturn:
    at_once = int(os.environ.pop("SWARM_BOARD_TEST_PARTS_AT_ONCE"))
    folder = Path(os.environ.pop("SWARM_BOARD_TEST_FOLDER"))
    config = Path(os.environ["HERMES_HOME"], "config.yaml").read_bytes()
    try:
        with _Runner(folder, config) as runner:
            ok = _run_all(runner, at_once)
    except _Stop as stop:
        sys.exit(128 + int(stop.args[0]))
    sys.exit(0 if ok else 1)
