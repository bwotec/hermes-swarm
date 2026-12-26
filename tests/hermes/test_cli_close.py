"""CLI seam tests for ``hermes swarm-board close`` driven through ``register(FakePluginContext)``."""

from __future__ import annotations

import sqlite3
import tempfile
from contextlib import closing
from pathlib import Path

from swarm_board import core, register
from tests.hermes.fake_ctx import FakePluginContext, subagent_start_payload, subagent_stop_payload
from tests.hermes.test_cli import T0, CliCase, CliResult, collect_leaked_connections

LONG_LEAD = "12345678-90ab-cdef-1234-567890abcdef"
PREVIEW_END = "Nothing changed. Add --yes to close."
CLI_DONE = "[done] Swarm closed from the CLI"


class TestClose(CliCase):
    def setUp(self) -> None:
        collect_leaked_connections()
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-cli-close-", dir="/var/tmp")
        self.db_path = Path(self._tmpdir.name) / "plugin-data" / "swarm-board" / "swarm.db"
        self.ctx = FakePluginContext(db_path=self.db_path, config={"timezone": "UTC"})
        register(self.ctx)
        self._board = None

    def _swarm(self, sid: str) -> core.SwarmRecord:
        rec = self.board().get_swarm(sid)
        assert rec is not None
        return rec

    def _snap(self, path: Path | None = None) -> tuple[bytes, list[str]]:
        target = path or self.db_path
        with closing(sqlite3.connect(f"file:{target}?mode=ro", uri=True)) as conn:
            return target.read_bytes(), list(conn.iterdump())

    def _ok(self, *argv: str) -> str:
        res = self.cli(*argv)
        self.assertEqual((res.rc, res.err), (0, ""), res)
        return res.out

    def _lead_start(self, lead: str, title: str, members: list[dict[str, str]] | None = None) -> str:
        payload = {"action": "start", "title": title, "members": members or [{"name": "ww1"}]}
        res = self.ctx.call_as_lead("swarm_admin", payload, session_id=lead, conversation_id=lead)
        self.assertTrue(res["ok"], res)
        return str(res["swarm_id"])

    def _seed_running(self, title: str, lead: str, impl2: str, posts: int) -> str:
        b = self.board()
        ms = tuple(core.MemberSpec(name=f"impl-{i}") for i in range(1, 5))
        sid = b.create_swarm(core.SwarmSpec(title, lead, f"c-{title}", members=ms)).id
        for n in ("1", "3"):
            b.bind_member_run(sid, f"impl-{n}", core.RunBinding(f"sa-impl-{n}", f"cs-impl-{n}"))
        b.finish_member_run("cs-impl-3")
        with closing(sqlite3.connect(self.db_path)) as c, c:
            c.execute("UPDATE members SET run_state=? WHERE swarm_id=? AND name='impl-2'", (impl2, sid))
        for i in range(posts):
            self.post(sid, "impl-1", f"p{i}")
        return sid

    def _refused(self, *argv: str, check_db: bool = True) -> CliResult:
        before = self._snap() if check_db else None
        res = self.cli(*argv)
        self.assertEqual((res.rc, res.out, len(res.err.splitlines())), (1, "", 1), (argv, res))
        ok_err = res.err.startswith("swarm-board: ") and "Traceback" not in res.err
        self.assertTrue(ok_err and "hermes swarm-board" not in res.err, (argv, res.err))
        if before is not None:
            self.assertEqual(self._snap(), before, argv)
        return res

    def _check_running_out(self, out: str, no_stop: str) -> None:
        stop = 'delegate_task(action="stop", subagent_id="sa-impl-1")'
        low, lines = out.lower(), out.splitlines()
        self.assertTrue(all(s in out for s in ("impl-1", stop, "impl-2", no_stop)), out)
        bad = ('subagent_id="None"', "hermes swarm-board", "impl-3", "sa-impl-3", "impl-4")
        self.assertFalse(any(s in out for s in bad) or "worker" in low or core.COORDINATOR_NAME in low, out)
        idx = next(i for i, ln in enumerate(lines) if stop in ln)
        self.assertTrue(any("hermes" in ln.lower() and "session" in ln.lower() for ln in lines[:idx]), out)
        self.assertFalse(any("impl-2" in ln and 'delegate_task(action="stop"' in ln for ln in lines), out)
        lows = low.splitlines()
        self.assertTrue("no subagent id" in low and any("board" in x and "serv" in x for x in lows), out)
        self.assertTrue(any("late" in x and "stop" in x and "run" in x for x in lows), out)

    def _closed(self, sid: str, actor: str, text: str, *, hs: bool, seq: int = 1, at: int = 0) -> None:
        b, sw = self.board(), self._swarm(sid)
        self.assertEqual((sw.state, sw.head_seq, sw.closed_at if at else 0), ("closed", seq, at))
        msg = b.read_messages(sid, query=core.ReadQuery(since=0, advance_cursor=False)).messages[-1]
        self.assertEqual((msg.seq, msg.author, msg.kind, msg.text), (seq, core.SYSTEM_AUTHOR, "system", text))
        [e] = [e for e in b.list_audit_events(swarm_id=sid) if e.action == "close"]
        self.assertTrue(e.actor == actor and e.detail["head_seq"] == seq and e.detail["has_summary"] is hs)

    def test_preview_writes_nothing(self) -> None:
        sid = self._seed_running("Orphaned parser", LONG_LEAD, "starting", 7)
        before, sw, audit = self._snap(), self._swarm(sid), self.board().list_audit_events(swarm_id=sid)
        out = self._ok("close", sid)
        want = (sid, "Orphaned parser", LONG_LEAD[:8], "Posts: 7")
        self.assertTrue(all(s in out for s in want) and LONG_LEAD not in out, out)
        self._check_running_out(out, "stops no Member")
        self.assertEqual((out.splitlines()[-1], self._snap(), self._swarm(sid)), (PREVIEW_END, before, sw))
        self.assertEqual(self.board().list_audit_events(swarm_id=sid), audit)
        ws = self._ok("close", sid, "--summary", "ignored on preview")
        self.assertEqual((ws.splitlines()[-1], self._snap()), (PREVIEW_END, before))

    def test_apply_closes_once_as_operator(self) -> None:
        sid = self._seed_running("Apply default", "lead-apply", "running", 1)
        rev0 = self._swarm(sid).rev
        self.ctx.clock.advance(45)
        self._check_running_out(self._ok("close", sid, "--yes"), "No Member was stopped")
        self._closed(sid, "operator", f"{CLI_DONE}.", hs=False, seq=2, at=T0 + 45)
        self.assertEqual(self._swarm(sid).rev, rev0 + 1)
        self._refused("close", sid, "--yes")
        for arg, suf, hs in (("  Lead lost  ", ": Lead lost", True), ("   \t ", ".", False)):
            tid = self.seed_swarm(f"S-{hs}")
            self._ok("close", tid, "--yes", "--summary", arg)
            self._closed(tid, "operator", f"{CLI_DONE}{suf}", hs=hs, at=T0 + 45)
        self._refused("close", self.seed_swarm("Oversized"), "--yes", "--summary", "x" * 4097)

    def test_refusals(self) -> None:
        for extra in ((), ("--yes",)):
            self._refused("close", "sw_missing", *extra, check_db=False)
            self.assertFalse(self.db_path.exists() or self.db_path.parent.exists(), extra)
        a_id, c_id, ab_id = self.seed_swarm("A"), self.seed_swarm("C"), self.seed_swarm("Ab")
        self.board().close_swarm(c_id)
        self.board().close_swarm(ab_id, state="abandoned")
        for argv in (("close", t, *e) for t in ("sw_unknown", c_id, ab_id) for e in ((), ("--yes",))):
            self._refused(*argv)
        self.assertEqual(self._swarm(a_id).state, "active")

    def test_abbreviated_yes_is_rejected(self) -> None:
        sid = self.seed_swarm("No abbrev")
        before = self._snap()
        for flag in ("--y", "--ye"):
            r = self.cli("close", sid, flag)
            self.assertEqual((r.rc, r.out), (2, ""), (flag, r))
            self.assertTrue(f"unrecognized arguments: {flag}" in r.err and self._snap() == before, r)
        self.assertEqual(self._swarm(sid).state, "active")

    def test_newline_and_tab_in_title_and_summary_stay_on_one_line(self) -> None:
        sid = self._lead_start("lead-nl", "Fix\nnow\tfast")
        for extra in ((), ("--yes",)):
            out = self._ok("close", sid, *extra, "--summary", "reason\nline2\tmore")
            lines = out.splitlines()
            self.assertTrue("Fix\\nnow\\tfast" in lines[0] and "\t" not in out, out)
            self.assertFalse(any(ln.startswith(("now", "line2")) for ln in lines), out)
            if not extra:
                sum_ln = [ln for ln in lines if ln.startswith("Summary: ")]
                self.assertEqual((sum_ln, lines[-1]), (["Summary: reason\\nline2\\tmore"], PREVIEW_END))

    def test_other_profile_reads_not_found(self) -> None:
        swarm_a = self.seed_swarm("Profile A")
        self.start(swarm_a, "impl-1")
        db_b = Path(self._tmpdir.name) / "profile-b" / "swarm.db"
        self.ctx = FakePluginContext(db_path=db_b, profile_name="other", config={"timezone": "UTC"})
        register(self.ctx)
        for extra in ((), ("--yes",)):
            self._refused("close", swarm_a, *extra)
            self.assertFalse(db_b.exists() or db_b.parent.exists(), extra)
        core.SwarmBoard(db_b).create_swarm(core.SwarmSpec("B", "lb", "cb", profile="other"))
        before_b = self._snap(db_b)
        cross = self._refused("close", swarm_a, "--yes")
        self.assertTrue("not found" in cross.err.lower() and self._snap(db_b) == before_b, cross.err)

    def test_late_stop_after_cli_close_ends_the_run(self) -> None:
        sid = self._lead_start("late", "Late stop", [{"name": "impl-1", "role": "worker"}])
        s1, s2, g = subagent_start_payload, subagent_stop_payload, f"[swarm:{sid} member:impl-1] W"
        e1 = s1(parent_session_id="late", child_subagent_id="sa-1", child_session_id="ch-1", child_goal=g)
        self.ctx.fire("subagent_start", **e1)
        self.ctx.clock.advance(60)
        self._ok("close", sid, "--yes")
        child = self.ctx.call_as_child
        p = child("swarm_post", {"text": "x"}, session_id="ch-1", conversation_id="late", task_id="sa-1")
        self.assertEqual((p["ok"], p["error"]), (False, "not_bound"))
        self.ctx.clock.advance(30)
        e2 = s2(parent_session_id="late", child_session_id="ch-1", child_status="interrupted")
        self.ctx.fire("subagent_stop", **e2)
        (run,) = self.board().list_member_runs(sid, member="impl-1")
        m, sw = self.board().get_member(sid, "impl-1"), self._swarm(sid)
        assert m is not None
        self.assertEqual((run.ended_at, run.end_status, m.run_state), (T0 + 90, "interrupted", "stopped"))
        self.assertEqual((sw.state, sw.closed_at), ("closed", T0 + 60))

    def test_lead_close_text_and_actor_unchanged(self) -> None:
        c = ((None, ".", False), ("   ", ":    ", False), ("  shipped  ", ":   shipped  ", True))
        for i, (s, suf, hs) in enumerate(c):
            sid = self._lead_start(f"c{i}", f"L{i}")
            a = {"action": "close"} if s is None else {"action": "close", "summary": s}
            self.assertTrue(self.ctx.call_as_lead("swarm_admin", a, session_id=f"c{i}")["ok"])
            self._closed(sid, core.COORDINATOR_NAME, f"[done] Swarm closed{suf}", hs=hs)
        sid = self._lead_start("pad", "Padded")
        pad = {"action": "close", "summary": " " * 20 + "x" * 4066 + " " * 10}
        bad = self.ctx.call_as_lead("swarm_admin", pad, session_id="pad", conversation_id="pad")
        self.assertEqual((bad["ok"], bad["error"]), (False, "validation_error"), bad)
        self.assertEqual(self._swarm(sid).state, "active")
        cmd = self.ctx.run_command("swarm-board", "close", session_id="pad")
        self.assertEqual(cmd, f"Closed Swarm {sid} with [done] at #1.\nClosing the Swarm stops no Member.")
        self._closed(sid, core.COORDINATOR_NAME, "[done] Swarm closed.", hs=False)
