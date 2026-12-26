"""Real CLI-vs-Lead concurrency race tests for ``hermes swarm-board close`` (WAL and DELETE)."""

from __future__ import annotations

import sqlite3
import tempfile
import threading
from collections.abc import Callable
from contextlib import closing
from functools import partial
from pathlib import Path
from typing import Any, TypeVar
from unittest.mock import patch

from swarm_board import core, register
from tests.core.test_concurrency import keep_journal_mode
from tests.hermes.fake_ctx import FakePluginContext
from tests.hermes.test_cli import CliCase, collect_leaked_connections

T = TypeVar("T")


class TestCliCloseRace(CliCase):
    expected_mode = "wal"

    def setUp(self) -> None:
        collect_leaked_connections()
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-cli-close-race-", dir="/var/tmp")
        self.db_path = Path(self._tmpdir.name) / "swarm.db"
        self.ctx = self._ctx()

    def _ctx(self) -> FakePluginContext:
        policy = keep_journal_mode if self.expected_mode == "delete" else None
        ctx = FakePluginContext(db_path=self.db_path, config={"timezone": "UTC"}, journal_policy=policy)
        register(ctx)
        return ctx

    def assert_journal_mode(self) -> None:
        with closing(sqlite3.connect(str(self.db_path))) as c:
            self.assertEqual(str(c.execute("PRAGMA journal_mode").fetchone()[0]).lower(), self.expected_mode)

    def _race(self, lead: str, *, cli_first: bool) -> tuple[str, int, Any, Any]:
        call = partial(self._ctx().call_as_lead, "swarm_admin", session_id=lead, conversation_id=lead)
        st = call({"action": "start", "title": lead, "members": [{"name": "ww1"}]})
        self.assertTrue(st["ok"], st)
        sid, rev = str(st["swarm_id"]), int(st["rev"])
        fns = (partial(self.cli, "close", sid, "--yes"), partial(call, {"action": "close"}))
        first, second = fns if cli_first else (fns[1], fns[0])
        first_in_tx, second_entered, release = threading.Event(), threading.Event(), threading.Event()
        local = threading.local()
        out: dict[str, Any] = {}
        errors: list[BaseException] = []

        class _RaceDB(core.SwarmDB):
            def __init__(self, path: str | Path, **kw: Any) -> None:
                if getattr(local, "role", None) == "first":
                    kw["before_commit_hook"] = self._pause
                elif getattr(local, "role", None) == "second":
                    kw.update(busy_timeout_ms=50, max_retries=30)
                super().__init__(path, **kw)

            def _pause(self) -> None:
                first_in_tx.set()
                release.wait(5.0)

            def write_transaction(self, fn: Callable[[sqlite3.Connection], T], *, tell: bool = True) -> T:
                if getattr(local, "role", None) == "second":
                    second_entered.set()
                return super().write_transaction(fn, tell=tell)

        def _run(role: str, fn: Callable[[], Any]) -> None:
            local.role = role
            try:
                out[role] = fn()
            except BaseException as exc:  # pragma: no cover
                errors.append(exc)

        t1, t2 = (threading.Thread(target=_run, args=p) for p in (("first", first), ("second", second)))
        with patch("swarm_board.core.db.SwarmDB", _RaceDB):
            t1.start()
            try:
                self.assertTrue(first_in_tx.wait(2.0), "first closer never entered tx")
                t2.start()
                self.assertTrue(second_entered.wait(2.0), "second closer never entered tx")
                threading.Event().wait(0.08)
                self.assertTrue(t1.is_alive() and t2.is_alive(), "closers did not overlap in BEGIN IMMEDIATE")
            finally:
                release.set()
                for t in (t1, t2):
                    if t.ident is not None:
                        t.join(5.0)
        self.assertEqual((t1.is_alive(), t2.is_alive(), errors), (False, False, []))
        return sid, rev, out["first"], out["second"]

    def _assert_single_close(self, sid: str, rev: int, actor: str, text: str) -> None:
        b = core.SwarmBoard(core.SwarmDB(self.db_path, journal_policy=self.ctx.journal_policy))
        sw = b.get_swarm(sid)
        assert sw is not None and sw.closed_at is not None
        self.assertEqual((sw.state, sw.head_seq, sw.rev), ("closed", 1, rev + 1))
        [m] = b.read_messages(sid, query=core.ReadQuery(since=0, advance_cursor=False)).messages
        self.assertEqual((m.seq, m.author, m.kind, m.text), (1, core.SYSTEM_AUTHOR, "system", text))
        [e] = [e for e in b.list_audit_events(swarm_id=sid) if e.action == "close"]
        self.assertEqual((e.actor, e.detail["head_seq"]), (actor, 1))
        self.assert_journal_mode()

    def test_cli_wins_over_racing_lead_close(self) -> None:
        sid, rev, cli_res, lead_res = self._race("lead-cli", cli_first=True)
        self.assertEqual((cli_res.rc, cli_res.err), (0, ""), cli_res)
        self.assertEqual((lead_res["ok"], lead_res["error"]), (False, "conflict"), lead_res)
        self._assert_single_close(sid, rev, "operator", "[done] Swarm closed from the CLI.")

    def test_lead_wins_over_racing_cli_close(self) -> None:
        sid, rev, lead_res, cli_res = self._race("lead-wins", cli_first=False)
        self.assertTrue(lead_res["ok"], lead_res)
        self.assertEqual((cli_res.rc, cli_res.out, len(cli_res.err.splitlines())), (1, "", 1), cli_res)
        self.assertTrue(cli_res.err.startswith("swarm-board: ConflictError:"), cli_res.err)
        self._assert_single_close(sid, rev, core.COORDINATOR_NAME, "[done] Swarm closed.")


class TestCliCloseRaceInDeleteMode(TestCliCloseRace):
    expected_mode = "delete"
