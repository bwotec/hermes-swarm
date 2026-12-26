"""The small file of the live actions: a reader takes what is whole in its folder, and never fails."""

from __future__ import annotations

import json
import os
import platform
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

from swarm_board.core import live_file
from swarm_board.core.live_file import LiveAction, LiveRun, read_live, remove_old, write_live

NOW = 1_800_000_000
SWARM = "sw_1"


def content(seen: int = NOW - 5, *, run: int = 7, **changes: Any) -> dict[str, Any]:
    process = {
        "pid": os.getpid(),
        "is_gateway": False,
        "machine": platform.node(),
        "uptime": int(time.monotonic()),
    }
    entry = {"swarm": SWARM, "seen": seen, "done": ["edit", NOW - 9], "running": ["run", NOW - 5]}
    return {"process": process, "runs": {str(run): {**entry, **changes}}}


WHOLE = LiveRun(NOW - 5, LiveAction("edit", NOW - 9), LiveAction("run", NOW - 5))


class LiveFileCase(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory(prefix="swarm-board-live-", dir="/var/tmp")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.folder = self.root / "last-actions"
        self.folder.mkdir()

    def put(self, name: str, value: Any, age: float = 0) -> Path:
        path = self.folder / name
        if isinstance(value, bytes):
            path.write_bytes(value)
        else:
            path.write_text(json.dumps(value))
        os.utime(path, (time.time() - age,) * 2)
        return path

    def read(self, *runs: int) -> dict[int, LiveRun]:
        return read_live(self.folder, SWARM, runs or (7,), now=NOW, host_started_at=None)


class TestReading(LiveFileCase):
    def test_a_whole_file_beside_any_other_one(self) -> None:
        self.put("11.json", b"")
        self.put("12.json", b'{"process": {}, "runs": {"7": {"sw')
        self.put("13.json", b"\xff\xfe\x00")
        self.put("14.json", b"[" * 5000)
        self.put("15.json", ["runs"])
        self.put("16.json", {"runs": [7]})
        self.put("17.json", {"runs": {"7": "x"}})
        self.put("18.json", json.dumps(content(NOW)).encode() + b" " * live_file.MAX_BYTES)
        self.put("notes.json", content(NOW))
        self.put("20.txt", content(NOW))
        self.put("20.tmp", content(NOW))
        (self.folder / "21.json").mkdir()
        os.mkfifo(self.folder / "22.json")
        self.put("10.json", content(), age=60)
        self.assertEqual(self.read(), {7: WHOLE})

    def test_no_folder_and_a_file_in_its_place(self) -> None:
        self.folder.rmdir()
        self.assertEqual(self.read(), {})
        self.folder.write_text("x")
        self.assertEqual(self.read(), {})

    def test_a_field_that_is_no_kind_with_a_past_second_is_left_out(self) -> None:
        bad: tuple[Any, ...] = (
            None, "run", [], ["run"], ["rm -rf /", 5], ["run", "5"], ["run", True], ["run", -1],
            ["run", NOW + 1], ["run", 1.5], [["run"], 5], ["run", 5, 6], {"run": 5},
        )  # fmt: skip
        for value in bad:
            with self.subTest(value=value):
                self.put("10.json", content(done=value, running=value))
                self.assertEqual(self.read(), {7: LiveRun(NOW - 5, None, None)})

    def test_an_entry_of_another_swarm_or_without_a_time_is_left_out(self) -> None:
        for changes in ({"swarm": "sw_2"}, {"swarm": None}, {"seen": None}, {"seen": "5"}):
            with self.subTest(changes=changes):
                self.put("10.json", content(**changes))
                self.assertEqual(self.read(), {})

    def test_a_process_that_the_file_does_not_name_whole_runs_nothing(self) -> None:
        for process in (
            None,
            {},
            {"pid": 0},
            {"pid": "1"},
            {"pid": True},
            {"machine": None},
            {"uptime": None},
        ):
            with self.subTest(process=process):
                value = content()
                value["process"] = {**value["process"], **process} if process else process
                self.put("10.json", value)
                self.assertEqual(self.read(), {7: LiveRun(NOW - 5, LiveAction("edit", NOW - 9), None)})

    def test_the_file_of_a_process_that_was_killed_runs_nothing(self) -> None:
        with subprocess.Popen([sys.executable, "-I", "-c", "input()"], stdin=subprocess.PIPE) as other:
            value = content()
            value["process"]["pid"] = other.pid
            self.put(f"{other.pid}.json", value)
            self.assertEqual(self.read(), {7: WHOLE})
            other.kill()
            other.wait()
        self.assertEqual(self.read(), {7: LiveRun(NOW - 5, LiveAction("edit", NOW - 9), None)})

    def test_of_two_files_the_one_that_heard_last_counts(self) -> None:
        self.put("10.json", content(NOW - 100, done=["read", NOW - 100]))
        self.put("11.json", content(), age=60)
        self.assertEqual(self.read(), {7: WHOLE})

    def test_no_link_is_followed(self) -> None:
        away = self.root / "away"
        away.mkdir()
        (away / "10.json").write_text(json.dumps(content()))
        (self.folder / "10.json").symlink_to(away / "10.json")
        self.assertEqual(self.read(), {})
        (self.folder / "10.json").unlink()
        self.folder.rmdir()
        self.folder.symlink_to(away)
        self.assertEqual(self.read(), {})
        with self.assertRaises(NotADirectoryError):
            write_live(self.folder, "{}")
        remove_old(self.folder, time.time() + 1e6)
        self.assertEqual([path.name for path in away.iterdir()], ["10.json"])

    def test_a_link_that_takes_the_place_of_a_file_meanwhile_is_not_followed(self) -> None:
        secret = self.root / "secret"
        secret.write_text(json.dumps(content()))
        self.put("10.json", content())
        real = live_file._files

        def swapped(folder: Path) -> Any:
            found = real(folder)
            (folder / "10.json").unlink()
            (folder / "10.json").symlink_to(secret)
            return found

        with mock.patch.object(live_file, "_files", swapped):
            self.assertEqual(self.read(), {})

    def test_one_look_opens_a_fixed_number_of_files_the_newest(self) -> None:
        for number in range(100, 160):
            self.put(f"{number}.json", content(run=number), age=number)
        with mock.patch.object(os, "open", wraps=os.open) as opened:
            found = self.read(*range(100, 160))
        self.assertEqual(sorted(found), list(range(100, 100 + live_file.MAX_FILES)))
        self.assertEqual(opened.call_count, live_file.MAX_FILES)

    def test_a_folder_full_of_names_is_not_walked_to_its_end(self) -> None:
        looked = 0

        class Name:
            name = "x"

        class Entries:
            def __enter__(self) -> Any:
                return self

            def __exit__(self, *_: object) -> None:
                pass

            def __iter__(self) -> Any:
                nonlocal looked
                while True:
                    looked += 1
                    yield Name()

        with mock.patch.object(os, "scandir", return_value=Entries()):
            self.assertEqual(self.read(), {})
        self.assertLess(looked, 300)

    def test_a_folder_that_refuses_is_empty(self) -> None:
        with mock.patch.object(os, "scandir", side_effect=PermissionError):
            self.assertEqual(self.read(), {})


class TestWriting(LiveFileCase):
    def test_what_a_crash_left_is_replaced(self) -> None:
        (self.folder / f"{os.getpid()}.tmp").write_text("half")
        write_live(self.folder, json.dumps(content()))
        self.assertEqual([path.name for path in self.folder.iterdir()], [f"{os.getpid()}.json"])
        self.assertEqual(self.read(), {7: WHOLE})

    def test_a_file_older_than_a_day_goes_and_nothing_else(self) -> None:
        for name, age in (("10.json", 3600 * 25), ("11.json", 3600 * 23), ("notes.json", 3600 * 99)):
            self.put(name, content(), age=age)
        remove_old(self.folder, time.time())
        self.assertEqual(sorted(path.name for path in self.folder.iterdir()), ["11.json", "notes.json"])


if __name__ == "__main__":
    unittest.main()
