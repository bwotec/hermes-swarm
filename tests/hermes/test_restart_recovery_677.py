"""A restart of Hermes as the Lead, the API and the command line read it, from the real lock file."""

from __future__ import annotations

import json
import os
import sqlite3
import threading
from contextlib import closing
from pathlib import Path
from typing import Any
from unittest import mock

from swarm_board.core.models import RunBinding
from swarm_board.core.projection import read_snapshot
from swarm_board.hermes.unfinished_notice import LIST_CALL, UNCONFIRMED_STEP
from swarm_board.host_start import host_start_reader, read_host_start
from tests.hermes.fake_ctx import pre_llm_call_payload, subagent_stop_payload
from tests.hermes.test_cli import CliCase
from tests.hermes.test_hooks import LEAD, HookTestCase

STALL = 10 * 60
NAMES = ("impl-1", "impl-2", "impl-3")


def write_lock(home: Path, at: float, text: str = '{"pid": 7, "kind": "hermes-gateway"}') -> Path:
    path = home / "gateway.lock"
    path.write_text(text, encoding="utf-8")
    os.utime(path, (at, at))
    return path


class TestReadHostStart(CliCase):
    AT = 1_800_000_000.9

    def test_the_time_is_the_whole_second_of_the_record(self) -> None:
        write_lock(self.root, self.AT)
        self.assertEqual(read_host_start(self.root), 1_800_000_000)

    def test_a_file_that_says_nothing_is_unknown(self) -> None:
        self.assertIsNone(read_host_start(self.root / "missing"))
        self.assertIsNone(read_host_start(self.root))
        texts = ("", "\n", '{"pid": 7, "ki', "not json", "[]", "7", "null", "[" * 60_000)
        for text in texts:
            with self.subTest(text=text[:12]):
                write_lock(self.root, self.AT, text)
                self.assertIsNone(read_host_start(self.root))
        (self.root / "gateway.lock").write_bytes(b"\xff\xfe\x00")
        self.assertIsNone(read_host_start(self.root))

    def test_a_file_without_permission_is_unknown(self) -> None:
        write_lock(self.root, self.AT)
        for call in ("open", "read"):  # root reads every file, so the refusal is made here
            with mock.patch(f"swarm_board.host_start.os.{call}", side_effect=PermissionError(13, "denied")):
                self.assertIsNone(read_host_start(self.root))

    def test_a_maintenance_reservation_is_no_start(self) -> None:
        write_lock(self.root, self.AT, json.dumps({"pid": 7, "purpose": "state-repair"}))
        self.assertIsNone(read_host_start(self.root))

    def test_a_link_a_folder_a_pipe_and_a_closed_file_are_unknown(self) -> None:
        target = write_lock(self.root, self.AT).rename(self.root / "elsewhere")
        path = self.root / "gateway.lock"
        path.symlink_to(target)
        self.assertIsNone(read_host_start(self.root))
        path.unlink()
        path.mkdir()
        self.assertIsNone(read_host_start(self.root))
        path.rmdir()
        os.mkfifo(path)
        found: list[int | None] = [0]
        reader = threading.Thread(target=lambda: found.append(read_host_start(self.root)), daemon=True)
        reader.start()
        reader.join(5)
        self.assertEqual((reader.is_alive(), found[-1]), (False, None))

    def test_a_read_changes_nothing(self) -> None:
        self.assertIsNone(read_host_start(self.root))
        self.assertFalse((self.root / "gateway.lock").exists())
        path = write_lock(self.root, self.AT)
        before = (path.read_bytes(), path.stat().st_mtime_ns)
        read_host_start(self.root)
        self.assertEqual((path.read_bytes(), path.stat().st_mtime_ns), before)

    def test_a_database_outside_a_home_has_no_reader(self) -> None:
        self.assertIsNone(host_start_reader(self.root / "some" / "swarm.db"))


class _RestartedCase(CliCase):
    def restart(self, off: float) -> None:
        self.ctx.clock.advance(off)
        write_lock(self.root, self.ctx.clock())

    def lead(self, title: str) -> str:
        (result,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=f"lead-{title}"))
        text = str((result or {}).get("context", ""))
        self.assertLessEqual(len(text), 800)
        return text

    def status(self, title: str) -> dict[str, Any]:
        keys = {"session_id": f"lead-{title}", "conversation_id": f"conv-{title}"}
        return dict(self.ctx.call_as_lead("swarm_admin", {"action": "status"}, **keys))

    def working(self, title: str = "Shop", names: tuple[str, ...] = NAMES) -> str:
        sid = self.seed_swarm(title, names)
        for name in names:
            self.start(sid, name)
        return sid

    def resume(self, sid: str, name: str) -> None:
        run = self.board().list_member_runs(sid, member=name)[-1]
        self.assertIsNotNone(run.subagent_id)
        binding = RunBinding(subagent_id=str(run.subagent_id), child_session_id=str(run.child_session_id))
        self.board().bind_member_run(sid, name, binding, supersede_open=True)

    def dump(self) -> str:
        with closing(sqlite3.connect(str(self.db_path))) as conn:
            return "\n".join(conn.iterdump())

    def member(self, sid: str, name: str = "impl-1") -> dict[str, Any]:
        rows = self.api(f"/swarms/{sid}")["overview"]["members"]
        return dict(next(row for row in rows if row["name"] == name))


class TestTheLeadReads(_RestartedCase):
    LINE = f"- No sign of life since Hermes started again: @impl-1, @impl-2, @impl-3; {UNCONFIRMED_STEP}."

    def test_one_line_for_all_with_the_one_list_call(self) -> None:
        for off in (300, 8 * 3600):
            with self.subTest(off=off):
                self.working(f"Shop{off}")
                self.restart(off)
                text = self.lead(f"Shop{off}")
                self.assertIn(self.LINE, text.splitlines())
                self.assertEqual(text.count(LIST_CALL), 1)
                self.assertNotIn("Stall", text)

    def test_the_line_shrinks_as_they_come_back_and_then_goes(self) -> None:
        sid = self.working()
        self.restart(300)
        self.resume(sid, "impl-2")
        self.assertIn("started again: @impl-1, @impl-3;", self.lead("Shop"))
        self.resume(sid, "impl-1")
        self.resume(sid, "impl-3")
        self.assertEqual(self.lead("Shop"), "")
        self.assertEqual({r["state"] for r in self.status("Shop")["roster"][1:]}, {"working"})

    def test_the_status_beside_a_read_says_what_the_status_alone_says(self) -> None:
        self.working()
        keys = {"session_id": "lead-Shop", "conversation_id": "conv-Shop"}
        self.restart(STALL)
        beside = self.ctx.call_as_lead("swarm_read", {"status": True}, **keys)["status"]["roster"]
        self.assertEqual([row["state"] for row in beside[1:]], ["interrupted"] * 3)
        self.assertEqual(beside, self.status("Shop")["roster"])

    def test_the_later_warning_keeps_the_line_and_says_what_to_check(self) -> None:
        self.working()
        self.restart(300)
        self.ctx.clock.advance(STALL)
        text = self.lead("Shop")
        self.assertIn(self.LINE, text.splitlines())
        self.assertEqual(text.count(LIST_CALL), 1)
        self.assertIn("next: follow the line about the restart.", text)
        for word in ("dead", "crash", "lost", "Hermes continues it by itself"):
            self.assertNotIn(word, text)

    def test_many_members_fit(self) -> None:
        names = tuple(f"long-name-{n:03d}" for n in range(8))
        self.working("Crowd", names)
        self.restart(300)
        text = self.lead("Crowd")
        self.assertIn(
            f"@{names[0]}, @{names[1]}, @{names[2]}, @{names[3]}, @{names[4]} (+3 more); {UNCONFIRMED_STEP}.",
            text,
        )

    def test_two_swarms_each_read_their_own(self) -> None:
        self.working("One", ("impl-1",))
        self.working("Two", ("data-1",))
        self.restart(8 * 3600)
        self.assertIn("@impl-1;", self.lead("One"))
        self.assertNotIn("data-1", self.lead("One"))
        self.assertIn("@data-1;", self.lead("Two"))


class TestRetiredAfterACrash(_RestartedCase):
    def stall(self, sid: str) -> dict[str, Any]:
        return dict(self.api(f"/swarms/{sid}")["stall"])

    def turns(self, sid: str) -> int:
        return sum(event.action == "lead_turn" for event in self.board().list_audit_events(swarm_id=sid))

    def test_the_lead_is_told_once_that_the_rest_waits(self) -> None:
        sid = self.seed_swarm("Shop", NAMES[:2])
        self.start(sid, "impl-1")
        self.restart(300)
        self.board().kill_member(sid, "impl-1")
        self.ctx.clock.advance(STALL)
        before = self.stall(sid)
        self.assertEqual((before["reason"], before["needs_you"]), ("no_activity", True))
        self.assertIn("needs you", self.lead("Shop"))
        after = self.stall(sid)
        self.assertEqual((after["stalled"], after["needs_you"], after["lead_told"]), (True, False, True))
        self.lead("Shop")
        self.assertEqual(self.turns(sid), 1)

    def test_the_seat_the_hint_and_a_late_stop_stay_as_they_are(self) -> None:
        sid = self.seed_swarm("Shop", NAMES[:2])
        self.start(sid, "impl-1")
        (run,) = self.board().list_member_runs(sid, member="impl-1")
        self.board().kill_member(sid, "impl-1")
        self.ctx.clock.advance(STALL)
        text = self.lead("Shop")
        self.assertIn("check that the retired Member's task has stopped before dispatching a writer", text)
        status = self.status("Shop")
        self.assertEqual(status["seats"]["used"], 1)
        row = next(row for row in status["roster"] if row["name"] == "impl-1")
        stop = f'delegate_task(action="stop", subagent_id="{run.subagent_id}")'
        self.assertEqual((row["reason"], row["stop"]), ("run_open", stop))
        self.assertEqual(self.board().list_member_runs(sid, member="impl-1"), (run,))
        self.board().finish_member_run(str(run.child_session_id))
        (ended,) = self.board().list_member_runs(sid, member="impl-1")
        self.assertEqual((ended.end_status, ended.ended_at), ("completed", int(self.ctx.clock())))
        self.assertEqual(self.member(sid)["rule"], "member_killed")


class TestTheViews(_RestartedCase):
    def test_api_status_and_command_line(self) -> None:
        sid = self.working()
        self.restart(8 * 3600)
        row = self.member(sid)
        self.assertEqual(
            (row["status"], row["rule"], row["state"], row["state_reason"], row["reason"]),
            ("idle", "run_interrupted", "interrupted", None, None),
        )
        listed = next(s for s in self.api("/swarms")["swarms"] if s["id"] == sid)
        self.assertEqual(
            (listed["running_count"], listed["needs_attention"], listed["stalled"]), (0, 0, False)
        )
        self.assertEqual(self.api("/health")["unconfirmed_runs"], 0)
        self.assertEqual({r["state"] for r in self.status("Shop")["roster"][1:]}, {"interrupted"})
        self.assertIn("run_interrupted", self.cli("show", sid).out)
        self.ctx.clock.advance(STALL)
        row = self.member(sid)
        self.assertEqual((row["rule"], row["state_reason"]), ("run_unconfirmed", "interrupted"))
        self.assertEqual(self.api("/health")["unconfirmed_runs"], 3)

    def test_a_poll_of_the_list_sees_the_restart(self) -> None:
        """Nothing is written at a restart, so the token of the list must tell the count of the bar apart."""
        self.working()
        before = self.api("/swarms")
        self.assertEqual(before["swarms"][0]["running_count"], 3)
        self.assertNotIn("interrupted_count", before["swarms"][0])
        self.restart(300)
        after = self.api("/swarms", rev=before["rev"])
        self.assertFalse(after["unchanged"])
        (listed,) = after["swarms"]
        self.assertEqual((listed["running_count"], listed["interrupted_count"]), (0, 3))
        self.assertTrue(self.api("/swarms", rev=after["rev"])["unchanged"])
        self.resume(listed["id"], "impl-1")
        self.assertEqual(self.api("/swarms")["swarms"][0]["interrupted_count"], 2)

    def test_the_list_asks_for_an_action_only_when_the_overview_does_and_calls_it_no_failure(self) -> None:
        sid = self.working()
        self.restart(60)
        self.assertEqual((self.member(sid)["state"], self.needs()), ("interrupted", (0, 0)))
        self.ctx.clock.advance(STALL)
        self.assertEqual((self.member(sid)["state"], self.needs()), ("must_act", (3, 0)))

    def needs(self) -> tuple[int, int]:
        (listed,) = self.api("/swarms")["swarms"]
        return listed["needs_attention"], listed["failed_members"]

    def test_the_command_line_is_no_restart(self) -> None:
        sid = self.working()
        write_lock(self.root, self.ctx.clock() - 60)
        self.ctx.clock.advance(120)
        self.assertNotIn("run_interrupted", self.cli("show", sid).out)
        self.assertEqual(self.member(sid)["rule"], "run_active")

    def test_a_read_writes_nothing(self) -> None:
        sid = self.working()
        self.restart(300)
        self.lead("Shop")  # the begin of a turn is written once; every read below writes nothing
        before = self.dump()
        self.api(f"/swarms/{sid}")
        self.lead("Shop")
        self.status("Shop")
        self.assertEqual(self.dump(), before)


class TestLateResult(HookTestCase):
    def test_a_late_result_of_a_cut_run_is_stored(self) -> None:
        sid = self.start_swarm()
        goal = f"[swarm:{sid} member:rev-1] Review."
        self.spawn("sa-1-rev", "child-rev", goal=goal)
        self.ctx.clock.advance(300)
        write_lock(self.root, self.ctx.clock())
        self.ctx.clock.advance(60)
        self.spawn("sa-1-rev", "child-rev", goal=goal)
        stop = subagent_stop_payload(
            parent_session_id=LEAD, child_session_id="child-rev", child_status="failed"
        )
        self.ctx.fire("subagent_stop", **{**stop, "duration_ms": 200_000})
        snapshot = read_snapshot(self.core().db, sid)
        assert snapshot is not None
        cut, resumed = (run for run in snapshot.runs if run.member == "rev-1")
        self.assertEqual((cut.end_status, resumed.ended_at), ("failed", None))
