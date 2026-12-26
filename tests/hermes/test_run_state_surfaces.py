"""Tests for run-state surfaces: show, detail, status, lead summary, health, doctor, read-only."""

from __future__ import annotations

import sqlite3
from collections.abc import Callable
from contextlib import closing
from pathlib import Path
from typing import Any

from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core import ReadQuery, SwarmBoard
from swarm_board.core.db import SwarmDB
from swarm_board.core.projection import read_snapshot
from swarm_board.hermes.hooks import lead_summary
from tests.core.test_concurrency import keep_journal_mode as keep_mode
from tests.hermes.fake_ctx import pre_llm_call_payload
from tests.hermes.test_cli import T0, CliCase

SHOW_RULES = [("needs_attention", "run_unconfirmed"), ("working", "run_active"), ("queued", "awaiting_start")]


class TestRunStateSurfaces(CliCase):
    def health(self, *, journal_policy: Callable[[Path], None] | None = None) -> dict[str, Any]:
        ctx = ApiContext(self.db_path, lambda: self.ctx.config, self.ctx.clock, journal_policy)
        res = dispatch(ctx, "GET", "/health", {})
        self.assertEqual(res.status, 200, res.body)
        return res.body

    def dump_db(self) -> bytes:
        with closing(sqlite3.connect(str(self.db_path))) as conn:
            return "\n".join(conn.iterdump()).encode("utf-8")

    def journal_mode(self) -> str:
        with closing(sqlite3.connect(str(self.db_path))) as conn:
            return str(conn.execute("PRAGMA journal_mode").fetchone()[0]).lower()

    def call_lead(self, tool: str, args: dict[str, Any], title: str) -> dict[str, Any]:
        return self.ctx.call_as_lead(tool, args, session_id=f"lead-{title}", conversation_id=f"conv-{title}")

    def pre_llm(self, title: str) -> str:
        (res,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=f"lead-{title}"))
        return str((res or {}).get("context", ""))

    def seed_pair(self, title: str, extra: tuple[str, ...] = ()) -> str:
        sid = self.seed_swarm(title, ("impl-1", "impl-2", *extra))
        self.start(sid, "impl-1")
        self.ctx.clock.advance(3 * 10 * 60)
        self.start(sid, "impl-2")
        return sid

    def test_show_and_detail_report_run_unconfirmed_and_run_open_since(self) -> None:
        sid = self.seed_pair("Show", ("impl-3",))
        text = self.cli("show", sid)
        self.assertEqual(text.rc, 0, text)
        lines = {ln.split()[0]: set(ln.split()) for ln in text.out.splitlines() if ln.startswith("impl-")}
        self.assertTrue({"needs_attention", "run_unconfirmed"} <= lines["impl-1"])
        self.assertTrue({"working", "run_active"} <= lines["impl-2"])
        names = ("impl-1", "impl-2", "impl-3")
        all_n = (*names, "coordinator")
        for body in (self.cli_json("show", sid), self.api(f"/swarms/{sid}")):
            by = {m["name"]: m for m in body["overview"]["members"]}
            self.assertEqual([(by[n]["status"], by[n]["rule"]) for n in names], SHOW_RULES)
            self.assertEqual([by[n]["run_open_since"] for n in all_n], [T0, None, None, None])

    def test_status_surfaces_report_member_rule(self) -> None:
        self.seed_pair("Status")
        full = {"action": "status", "detail": "full"}
        admin = self.call_lead("swarm_admin", full, "Status")
        read = self.call_lead("swarm_read", full, "Status")
        self.assertTrue(admin["ok"] and read["ok"])
        want = {"coordinator": "run_active", "impl-1": "run_unconfirmed", "impl-2": "run_active"}
        for rows in (admin["roster"], read["status"]["roster"]):
            self.assertEqual({m["name"]: m.get("rule") for m in rows}, want)
        slash = self.ctx.run_command("swarm-board", "status", session_id="lead-Status")
        self.assertIn("  @impl-1  worker  running  run_unconfirmed  unread 0", slash)
        self.assertIn("  @impl-2  worker  running  run_active  unread 0", slash)

    def test_lead_summary_distinguishes_unconfirmed_from_no_running_member(self) -> None:
        cases = (("Unconfirmed", True, 30, "confirmed running"), ("Idle", False, 10, "running"))
        for title, start_worker, mins, state in cases:
            sid = self.seed_swarm(title, ("impl-1",))
            if start_worker:
                self.start(sid, "impl-1")
            self.ctx.clock.advance(mins * 60)
            snap = read_snapshot(self.board().db, sid)
            assert snap is not None
            line = f"- Stall: unfinished work, no Member {state}, no Board post or Run end for {mins} min."
            summary = lead_summary(snap, now=int(self.ctx.clock()), stall_minutes=10) or ""
            self.assertIn(line, summary.splitlines())
            self.assertIn(line, self.pre_llm(title).splitlines())

    def test_health_missing_empty_and_delete_mode_stay_read_only(self) -> None:
        missing = self.health()
        self.assertEqual((missing.get("unconfirmed_runs"), missing["db"]["exists"]), (0, False))
        self.assertFalse(self.db_path.parent.exists())
        self.db_path.parent.mkdir(parents=True)
        self.db_path.touch(mode=0o600)
        seen: list[Path] = []
        self.assertEqual(self.health(journal_policy=seen.append).get("unconfirmed_runs"), 0)
        self.assertEqual((seen, self.db_path.stat().st_size), ([], 0))
        self.db_path.unlink()
        self._board = SwarmBoard(SwarmDB(self.db_path, journal_policy=keep_mode), clock=self.ctx.clock)
        self.start(self.seed_swarm("DeleteMode", ("impl-1",)), "impl-1")
        self.ctx.clock.advance(3 * 10 * 60)
        self.assertEqual(self.journal_mode(), "delete")
        body = self.health(journal_policy=seen.append)
        self.assertEqual((body.get("unconfirmed_runs"), body["db"]["journal_mode"]), (1, "delete"))
        self.assertEqual((seen, self.journal_mode()), ([], "delete"))

    def test_health_excludes_closed_sums_active_and_honors_stall_minutes(self) -> None:
        closed = self.seed_swarm("Closed", ("impl-c",))
        self.start(closed, "impl-c")
        self.board().close_swarm(closed)
        self.ctx.clock.advance(3 * 10 * 60)
        self.assertEqual(self.health().get("unconfirmed_runs"), 0)
        s1, s2 = self.seed_swarm("S1", ("impl-1", "impl-2")), self.seed_swarm("S2", ("impl-3", "impl-4"))
        for sid, name in ((s1, "impl-1"), (s1, "impl-2"), (s2, "impl-3")):
            self.start(sid, name)
        self.ctx.clock.advance(300)
        self.start(s2, "impl-4")
        self.ctx.clock.advance(600)
        self.assertEqual(self.health().get("unconfirmed_runs"), 3)
        self.ctx.set_setting("stall_minutes", 11)
        body = self.health()
        self.assertEqual((body["config"]["stall_minutes"], body.get("unconfirmed_runs")), (11, 0))

    def test_doctor_unconfirmed_runs_zero_and_nonzero_guidance(self) -> None:
        def check(count: int) -> None:
            res = self.cli("doctor")
            self.assertEqual(res.rc, 0, res)
            self.assertIn(f"Unconfirmed Runs in active Swarms: {count}", res.out.splitlines())
            self.assertNotIn("hermes swarm-board close", res.out)
            if count:
                want = ('delegate_task(action="list") once', "Lead session", "an empty list closes nothing")
                self.assertTrue(all(tok in res.out for tok in want), res.out)
            else:
                self.assertTrue("delegate_task" not in res.out and "swarm_admin kill" not in res.out)
                self.assertNotIn("empty list", res.out)

        check(0)
        self.assertEqual(self.cli_json("doctor").get("unconfirmed_runs"), 0)
        self.assertFalse(self.db_path.parent.exists())
        self.start(self.seed_swarm("Doc1", ("impl-1",)), "impl-1")
        self.ctx.clock.advance(60)
        check(0)
        self.start(self.seed_swarm("Doc2", ("impl-2",)), "impl-2")
        self.ctx.clock.advance(3 * 10 * 60)
        check(2)

    def test_read_surfaces_leave_sqlite_dump_byte_identical(self) -> None:
        sid = self.seed_swarm("RO", ("impl-1",))
        self.start(sid, "impl-1")
        self.post(sid, "coordinator", "@impl-1 check in")
        self.board().read_messages(sid, reader="impl-1", query=ReadQuery(limit=100))
        self.ctx.clock.advance(3 * 10 * 60)
        self.pre_llm("RO")  # the begin of a turn is written once; every read below writes nothing
        before = self.dump_db()
        for table in (b"member_runs", b"messages", b"cursors"):
            self.assertIn(b'INSERT INTO "' + table + b'"', before)

        def verify(label: str, ok: object) -> None:
            self.assertTrue(ok, label)
            self.assertEqual(self.dump_db(), before, label)

        members = {m["name"]: m for m in self.api(f"/swarms/{sid}")["overview"]["members"]}
        verify("detail", members["impl-1"]["rule"] == "run_unconfirmed")
        verify("health", self.health()["db"]["exists"])
        verify("show", "run_unconfirmed" in self.cli("show", sid).out)
        verify("doctor", "Unconfirmed Runs in active Swarms: 1" in self.cli("doctor").out)
        verify("admin", self.call_lead("swarm_admin", {"action": "status"}, "RO")["stalled"])
        verify("slash", "STALLED" in self.ctx.run_command("swarm-board", "status", session_id="lead-RO"))
        verify("pre_llm", "no Member confirmed running" in self.pre_llm("RO"))
