"""Tests for slash-command and admin messages: honest open, close, kill, status, and removed start."""

from __future__ import annotations

from typing import Any
from unittest import mock

from swarm_board import register
from swarm_board.core import SwarmBoard
from swarm_board.hermes.tools import directive
from tests.hermes.fake_ctx import FakePluginContext, subagent_start_payload, subagent_stop_payload
from tests.hermes.test_commands import LEAD, CommandCase, open_text
from tests.hermes.test_tools import LEAD_CONV, SwarmTestCase

CLOSE_KEYS = {"ok", "swarm_id", "state", "head_seq", "rev", "still_running", "note"}
KILL_KEYS = {"ok", "swarm_id", "member", "previous_state", "run_state", "subagent_id", "guidance", "note"}
REMOVED_KILL_KEYS = {"stops_workers", "retired_on_board", "stop_requested", "still_running"}
NO_MEMBER = "Closing the Swarm stops no Member."
STOP_LEAD = f"{NO_MEMBER} Stop each still-running Member from the Lead"
KILL_PREFIX = "Retired on the Board only; retiring does not stop the subagent."
RUN_Q = "INSERT INTO member_runs (swarm_id, member, subagent_id, started_at) VALUES (?, ?, NULL, 1700000100)"
_LIVE_1 = (("a-live", "sa-0-live"), ("b-no-id", None), ("d-retired-open", "sa-0-open"))
_LIVE_2 = (("f-run-wins", "sa-0-run-wins"), ("g-stale-open", None), ("h-roster-id", "sa-roster"))
EXPECTED_LIVE: tuple[tuple[str, str | None], ...] = (*_LIVE_1, *_LIVE_2)
_EXTRA = ({"name": "c-retired-done", "role": "verifier"}, {"name": "e-planned", "role": "scout"})
MIXED_MEMBERS: list[dict[str, Any]] = [*({"name": m, "role": "worker"} for m, _ in EXPECTED_LIVE), *_EXTRA]


def _stop(subagent_id: str | None) -> str | None:
    return f'delegate_task(action="stop", subagent_id="{subagent_id}")' if subagent_id else None


class _Helpers:
    ctx: FakePluginContext
    conv: str = LEAD

    def _exec(self, sql: str, p: tuple[Any, ...]) -> None:
        assert SwarmBoard(self.ctx.db_path).db.write_transaction(lambda c: c.execute(sql, p).rowcount) == 1

    def _set_member(self, sid: str, member: str, sub_id: str | None, *, running: bool = True) -> None:
        clause = "run_state = 'running', subagent_id = ?" if running else "subagent_id = ?"
        self._exec(f"UPDATE members SET {clause} WHERE swarm_id = ? AND name = ?", (sub_id, sid, member))

    def _checkin(self, sid: str, member: str, tid: str, cs: str, *, kill: bool = False) -> None:
        payload = subagent_start_payload(
            parent_session_id=LEAD,
            child_subagent_id=tid,
            child_session_id="",
            child_goal=f"[swarm:{sid} member:{member}]",
        )
        self.ctx.fire("subagent_start", **payload)
        a = {"action": "checkin", "swarm_id": sid, "member": member}
        res = self.ctx.call_as_child("swarm_read", a, session_id=cs, conversation_id=self.conv, task_id=tid)
        assert res["ok"], res
        if kill:
            self._kill(member)

    def _kill(self, member: str) -> None:
        a = {"action": "kill", "member": member}
        assert self.ctx.call_as_lead("swarm_admin", a, session_id=LEAD, conversation_id=self.conv)["ok"]

    def _stop_child(self, cs: str) -> None:
        self.ctx.fire("subagent_stop", **subagent_stop_payload(parent_session_id=LEAD, child_session_id=cs))

    def _reopen_no_id(self, sid: str, member: str, cs: str) -> None:
        self._checkin(sid, member, "sa-old", cs)
        self._stop_child(cs)
        self._exec(RUN_Q, (sid, member))

    def _seed_mixed(self, sid: str) -> None:
        self._checkin(sid, "a-live", "sa-0-live", "child-live")
        self._set_member(sid, "b-no-id", None)
        self._checkin(sid, "c-retired-done", "sa-0-done", "child-done", kill=True)
        self._stop_child("child-done")
        self._checkin(sid, "d-retired-open", "sa-0-open", "child-open", kill=True)
        self._checkin(sid, "f-run-wins", "sa-0-run-wins", "child-run-wins")
        self._set_member(sid, "f-run-wins", "sa-0-stale", running=False)
        self._reopen_no_id(sid, "g-stale-open", "child-old")
        self._set_member(sid, "h-roster-id", "sa-roster")

    def _db_bytes(self) -> dict[str, bytes]:
        return {p.name: p.read_bytes() for p in sorted(self.ctx.db_path.parent.iterdir()) if p.is_file()}


class TestSlashMessages(_Helpers, CommandCase):
    def _alt(self, cmd: str, raw: str, **kw: Any) -> str:
        ctx = FakePluginContext(db_path=self.db_path, **kw)
        register(ctx)
        return str(ctx.run_command(cmd, raw, session_id=LEAD))

    def test_start_is_removed_and_usage_points_to_swarm_skill(self) -> None:
        for raw in ("start  Port the  parser to Rust ", "start", "start   "):
            out = self.swarm_board(raw)
            self.assertTrue(out.startswith("Unknown subcommand: start\n\nUsage:\n"), raw)
            self.assertNotIn("/swarm-board start", out, raw)
            last_line = out.splitlines()[-1]
            self.assertIn("/swarm <goal>", last_line, raw)
            self.assertIn("/swarm-board:coordinator <goal>", last_line, raw)
        for raw in ("start Port the parser", "start"):
            fb_out = self._alt("swarmboard", raw, builtin_commands=frozenset({"swarm-board"}))
            self.assertTrue(fb_out.startswith("Unknown subcommand: start\n\nUsage:\n  /swarmboard [status]"))
            self.assertNotIn("/swarm-board ", fb_out)
            last_line = fb_out.splitlines()[-1]
            self.assertIn("/swarm <goal>", last_line)
            self.assertIn("/swarm-board:coordinator <goal>", last_line)
        self.assertEqual((self.db_path.exists(), list(self.root.iterdir())), (False, []))

    def test_open_says_it_prints_instructions(self) -> None:
        sid = self.start_swarm()
        expected = open_text(sid)
        for plat in ("local", "telegram"):
            self.assertEqual(
                self.ctx.run_command("swarm-board", "open", session_id=LEAD, platform=plat), expected
            )
        self.assertIn(directive(sid), expected)
        self.assertIn(f"hermes -p default swarm-board tail {sid} --follow", expected)
        work = self._alt("swarm-board", "open", profile_name="work")
        self.assertEqual(work, expected.replace(" -p default ", " -p work "))
        fb_out = self._alt("swarmboard", "open", builtin_commands=frozenset({"swarm-board"}))
        self.assertEqual(fb_out, open_text(sid, cmd="swarmboard"))
        for out in (expected, work, fb_out):
            self.assertNotIn("opened", out.lower())

    def test_close_reply_with_and_without_running_members(self) -> None:
        sid_idle = self.start_swarm()
        with self.subTest("idle"):
            self.assertEqual(
                self.swarm_board("close"), f"Closed Swarm {sid_idle} with [done] at #1.\n{NO_MEMBER}"
            )
        args = {"action": "start", "title": "Port the parser", "goal": "Honest", "members": MIXED_MEMBERS}
        started = self.ctx.call_as_lead("swarm_admin", args, session_id=LEAD)
        self.assertTrue(started["ok"], started)
        self._seed_mixed(sid := str(started["swarm_id"]))
        out = self.swarm_board("close")
        lines = "\n".join(f"  @{m}: {_stop(s) or 'no subagent id recorded'}" for m, s in EXPECTED_LIVE)
        with self.subTest("mixed"):
            self.assertEqual(out, f"Closed Swarm {sid} with [done] at #1.\n{STOP_LEAD}:\n{lines}")
        with self.subTest("absent"):
            for absent in ("sa-old", "sa-0-stale", "c-retired-done", "e-planned", "@coordinator"):
                self.assertNotIn(absent, out)
        sid_done = self.start_swarm(title="Retired and finished")
        self._checkin(sid_done, "impl-1", "sa-0-finished", "child-finished", kill=True)
        self._stop_child("child-finished")
        self.assertEqual(
            self.swarm_board("close"), f"Closed Swarm {sid_done} with [done] at #1.\n{NO_MEMBER}"
        )

    def test_status_shows_a_retired_member_whose_run_is_open(self) -> None:
        self._checkin(self.start_swarm(), "impl-1", "sa-0-impl", "child-impl", kill=True)
        open_out = self.swarm_board("status")
        self.assertIn(
            "  @impl-1  worker  killed (Run still open)  member_killed  unread 0", open_out.splitlines()
        )
        self._stop_child("child-impl")
        closed_out = self.swarm_board("status")
        self.assertIn("  @impl-1  worker  killed  member_killed  unread 0", closed_out.splitlines())
        self.assertNotIn("Run still open", closed_out)

    def test_no_new_host_call(self) -> None:
        self.start_swarm()
        before = self._db_bytes()
        with (
            mock.patch.object(self.ctx, "fire", wraps=self.ctx.fire) as fire_spy,
            mock.patch.object(self.ctx, "invoke", wraps=self.ctx.invoke) as invoke_spy,
        ):
            for cmd in ("start Port the parser", "open"):
                self.swarm_board(cmd)
                self.assertEqual(self._db_bytes(), before)
            self.swarm_board("status")
            self.swarm_board("close")
            self.assertEqual((fire_spy.call_count, invoke_spy.call_count), (0, 0))
            self._checkin(self.start_swarm(title="Second swarm"), "impl-1", "sa-0-impl", "child-impl")
            fire_spy.reset_mock()
            invoke_spy.reset_mock()
            self._kill("impl-1")
            self.assertTrue(self.ctx.call_as_lead("swarm_admin", {"action": "close"}, session_id=LEAD)["ok"])
            self.assertEqual(fire_spy.call_count, 0)
            self.assertEqual([c.args[0] for c in invoke_spy.call_args_list], ["swarm_admin", "swarm_admin"])
        self.assertEqual(self.ctx.unmodelled_attributes, [])


class TestAdminMessages(_Helpers, SwarmTestCase):
    conv = LEAD_CONV

    def _assert_close(self, sid: str, running: list[dict[str, Any]], note: str) -> None:
        r = self.admin({"action": "close"})
        with self.subTest(sid=sid):
            self.assertEqual((r["ok"], r["swarm_id"], r["state"], r["head_seq"]), (True, sid, "closed", 1))
            self.assertIsInstance(r["rev"], int)
            self.assertEqual(r["still_running"], running)
            self.assertEqual(set(r), CLOSE_KEYS)
            self.assertEqual((r["note"], "stops_workers" in r), (note, False))

    def _assert_kill(self, m: str, prev: str, sid: str | None, guide: str | None, detail: str) -> None:
        r = self.admin({"action": "kill", "member": m})
        with self.subTest(member=m, prev=prev):
            self.assertEqual((r["ok"], r["swarm_id"], r["member"]), (True, self.sid, m))
            self.assertEqual((r["previous_state"], r["run_state"], r["subagent_id"]), (prev, "killed", sid))
            self.assertEqual(r["guidance"], guide)
            self.assertEqual(r["note"], f"{KILL_PREFIX} {detail}")
            self.assertEqual((set(r), REMOVED_KILL_KEYS.isdisjoint(r)), (KILL_KEYS, True))

    def test_close_result_lists_still_running_members(self) -> None:
        self._assert_close(self.sid, [], NO_MEMBER)
        started = self.start(MIXED_MEMBERS)
        self.assertTrue(started["ok"], started)
        self._seed_mixed(sid2 := str(started["swarm_id"]))
        want = [{"member": m, "subagent_id": s, "stop_call": _stop(s)} for m, s in EXPECTED_LIVE]
        self._assert_close(sid2, want, f"{STOP_LEAD}.")

    def test_kill_result_separates_retired_from_stop(self) -> None:
        self.checkin("impl-1")
        stop_impl = 'delegate_task(action="stop", subagent_id="sa-0-impl")'
        self._assert_kill("impl-1", "running", "sa-0-impl", stop_impl, f"To stop it, call {stop_impl}.")
        self._assert_kill("rev-1", "planned", None, None, "No Run is open.")
        self._assert_kill("impl-1", "killed", "sa-0-impl", stop_impl, f"To stop it, call {stop_impl}.")
        self._stop_child("child-impl")
        self._assert_kill("impl-1", "killed", "sa-0-impl", None, "No Run is open.")
        assert self.admin({"action": "enlist", "members": [{"name": "no-id"}, {"name": "stale-open"}]})["ok"]
        self._set_member(self.sid, "no-id", None)
        self._assert_kill("no-id", "running", None, None, "No subagent id is recorded.")
        self._reopen_no_id(self.sid, "stale-open", "child-old")
        self._assert_kill("stale-open", "stopped", None, None, "No subagent id is recorded.")

    def test_status_view_reports_run_open(self) -> None:
        extra = [{"name": "stopped-1", "role": "scout"}, {"name": "no-run-1", "role": "worker"}]
        self.assertTrue(self.admin({"action": "enlist", "members": extra})["ok"])
        self.checkin("impl-1")
        self._checkin(self.sid, "stopped-1", "sa-0-stop", "child-stop")
        self._stop_child("child-stop")
        self._set_member(self.sid, "no-run-1", "sa-roster")
        want = {"coordinator": False, "rev-1": False, "stopped-1": False, "no-run-1": False, "impl-1": True}
        roster = {str(m["name"]): m for m in self.admin({"action": "status", "detail": "full"})["roster"]}
        for name, is_open in want.items():
            self.assertIs(roster[name].get("run_open"), is_open, name)
        self._kill("impl-1")
        for is_open in (True, False):
            row = {str(m["name"]): m for m in self.admin({"action": "status", "detail": "full"})["roster"]}[
                "impl-1"
            ]
            self.assertEqual(row["run_state"], "killed")
            self.assertIs(row.get("run_open"), is_open)
            self._stop_child("child-impl")
