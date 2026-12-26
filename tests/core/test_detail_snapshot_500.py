"""Constant SQL statement count, transaction/query bounds, and edge cases for detail snapshots."""

from __future__ import annotations

import re
import sqlite3
import tempfile
import unittest
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any
from unittest import mock

from swarm_board.api.handlers import MAX_TAIL, ApiContext, dispatch
from swarm_board.core.board import MemberDispatch, SwarmBoard
from swarm_board.core.models import (
    COORDINATOR_NAME,
    MemberSpec,
    MessageDraft,
    ReadQuery,
    RunBinding,
    SwarmSpec,
)
from swarm_board.core.projection import (
    LAST_POST_PREVIEW_CHARS,
    VerdictEvent,
    derive_overview,
    read_snapshot,
)

T0 = 1_700_000_000

_FROM_MESSAGES_RE = re.compile(r"\bFROM\s+messages\b", re.IGNORECASE)
_SWARM_ID_FILTER_RE = re.compile(r"\bswarm_id\s*(?:=|IN\b)", re.IGNORECASE)
# All posts of the Swarm in one row, whatever their number.
_ALL_IN_ONE_ROW_RE = re.compile(r"\bjson_group_array\(.*\bGROUP\s+BY\s+swarm_id\b", re.IGNORECASE)
_SEQ_BOUND_RE = re.compile(
    r"\bseq\s*(?:<=|>=|<|>|=|\bIN\b|\bBETWEEN\b)|\bORDER\s+BY\s+seq\s+DESC\s+LIMIT\b",
    re.IGNORECASE,
)
_WRITE_SQL_RE = re.compile(
    r"\A\s*(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|VACUUM|ATTACH|DETACH)\b",
    re.IGNORECASE,
)


class _FakeClock:
    def __init__(self, start: float = float(T0)) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


@contextmanager
def _traced_statements() -> Iterator[list[str]]:
    """Record every SQL statement executed on sqlite3 connections opened in this block."""
    real_connect = sqlite3.connect
    statements: list[str] = []

    def connect(*args: Any, **kwargs: Any) -> sqlite3.Connection:
        conn: sqlite3.Connection = real_connect(*args, **kwargs)
        conn.set_trace_callback(statements.append)
        return conn

    with mock.patch.object(sqlite3, "connect", connect):
        yield statements


def _roster_plan(
    member_count: int,
) -> tuple[
    tuple[MemberSpec, ...],
    tuple[str, ...],
    tuple[str, ...],
    tuple[str, ...],
    tuple[str, ...],
    tuple[str, ...],
]:
    if member_count == 3:
        specs: list[MemberSpec] = [
            MemberSpec(name="w-01", role="worker", brief="Build core with @v-01"),
            MemberSpec(name="w-02", role="worker", brief="Build api with @v-01"),
            MemberSpec(name="v-01", role="verifier", brief="Verify @w-01 and @w-02"),
        ]
        return tuple(specs), ("w-01",), ("w-02",), (), (), ("v-01",)
    assert member_count == 30
    specs = []
    for idx in range(1, 23):
        name = f"w-{idx:02d}"
        brief = f"Implement slice {idx} with @v-{(idx - 1) % 5 + 1:02d}" if idx <= 16 else None
        specs.append(MemberSpec(name=name, role="worker", brief=brief))
    for idx in range(1, 6):
        specs.append(
            MemberSpec(
                name=f"v-{idx:02d}",
                role="verifier",
                brief=f"Verify @w-{idx:02d} and @w-{idx + 5:02d}",
            )
        )
    for idx in range(1, 4):
        specs.append(MemberSpec(name=f"s-{idx:02d}", role="scout"))
    return (
        tuple(specs),
        tuple(f"w-{idx:02d}" for idx in range(1, 9)),
        tuple(f"w-{idx:02d}" for idx in range(9, 15)),
        tuple(f"w-{idx:02d}" for idx in range(15, 19)),
        tuple(f"w-{idx:02d}" for idx in range(19, 21)),
        tuple(f"v-{idx:02d}" for idx in range(1, 6)),
    )


def _seed_realistic_swarm(
    board: SwarmBoard,
    clock: _FakeClock,
    *,
    lead_id: str,
    member_count: int,
    target_messages: int,
) -> str:
    """Create a Swarm with `member_count` non-coordinator Members and realistic Board history.

    Both small (3) and large (30) rosters include delivered `[done]` Members, stopped Members with
    unread Mentions and unread REJECTs, briefs with co-recipients, verifier and Lead verdicts,
    `@all` posts, and cursor advances, padded to the same total message count.
    """
    (
        specs,
        delivered_done,
        stopped_unread_reject,
        stopped_unread_plain,
        active_workers,
        verifiers,
    ) = _roster_plan(member_count)

    swarm = board.create_swarm(
        SwarmSpec(
            title=f"Roster {member_count}",
            lead_session_id=lead_id,
            lead_conversation_id=f"conv-{lead_id}",
            members=specs,
            max_live_members=max(8, member_count + 2),
        )
    )
    sid = swarm.id

    def _run_and_stop(name: str, post_text: str | None = None) -> None:
        clock.advance(2)
        board.bind_member_run(
            sid,
            name,
            RunBinding(subagent_id=f"sa-{lead_id}-{name}", child_session_id=f"cs-{lead_id}-{name}"),
        )
        if post_text is not None:
            clock.advance(2)
            board.post_message(sid, MessageDraft(author=name, text=post_text))
        clock.advance(2)
        board.finish_member_run(f"cs-{lead_id}-{name}")

    for name in delivered_done:
        _run_and_stop(name, f"[done] {name} delivered")
    for name in stopped_unread_reject:
        _run_and_stop(name, f"[done] {name} awaiting review")
    for name in stopped_unread_plain:
        _run_and_stop(name, f"{name} paused mid-task")
    for name in active_workers:
        clock.advance(2)
        board.bind_member_run(
            sid,
            name,
            RunBinding(subagent_id=f"sa-{lead_id}-{name}", child_session_id=f"cs-{lead_id}-{name}"),
        )
        clock.advance(2)
        board.post_message(sid, MessageDraft(author=name, text=f"{name} working"))

    # Verifier ACCEPTs for delivered_done and REJECTs for stopped_unread_reject.
    clock.advance(2)
    board.bind_member_run(
        sid,
        verifiers[0],
        RunBinding(
            subagent_id=f"sa-{lead_id}-{verifiers[0]}",
            child_session_id=f"cs-{lead_id}-{verifiers[0]}",
        ),
    )
    accept_lines = "\n".join(f"ACCEPT @{name}" for name in delivered_done)
    board.post_message(sid, MessageDraft(author=verifiers[0], text=f"[done]\n{accept_lines}"))
    clock.advance(2)
    reject_lines = "\n".join(f"REJECT @{name} check" for name in stopped_unread_reject)
    board.post_message(sid, MessageDraft(author=verifiers[0], text=f"[done]\n{reject_lines}"))
    clock.advance(2)
    board.finish_member_run(f"cs-{lead_id}-{verifiers[0]}")

    # Lead verdict and @all announcement so cursors and @all are exercised.
    clock.advance(2)
    board.post_message(sid, MessageDraft(author=COORDINATOR_NAME, text=f"ACCEPT @{delivered_done[0]}"))
    clock.advance(2)
    board.post_message(sid, MessageDraft(author=COORDINATOR_NAME, text="@all sync checkpoint"))
    if stopped_unread_plain:
        clock.advance(2)
        mentions = " ".join(f"@{name}" for name in stopped_unread_plain)
        board.post_message(sid, MessageDraft(author=COORDINATOR_NAME, text=f"{mentions} follow up"))

    # Advance one cursor to mid-board so both cursor > 0 and cursor == 0 exist.
    board.read_messages(sid, reader=delivered_done[0], query=ReadQuery(limit=2))

    # Pad both Swarms to the exact same message count so Board size is identical.
    current = board.get_swarm(sid)
    assert current is not None
    assert current.head_seq <= target_messages, (
        f"seeded {current.head_seq} messages, exceeds target_messages={target_messages}"
    )
    for idx in range(current.head_seq + 1, target_messages + 1):
        clock.advance(1)
        board.post_message(sid, MessageDraft(author=COORDINATOR_NAME, text=f"progress note #{idx}"))

    final = board.get_swarm(sid)
    assert final is not None and final.head_seq == target_messages
    return sid


class TestDetailSnapshotConstantQueries(unittest.TestCase):
    """The read_snapshot SQL statement count must not scale with roster size."""

    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-agy500-sql-", dir="/var/tmp")
        self.db_path = Path(self._tmpdir.name) / "swarm.db"
        self.clock = _FakeClock()
        self.board = SwarmBoard(self.db_path, clock=self.clock)
        self.sid_3 = _seed_realistic_swarm(
            self.board, self.clock, lead_id="lead-3", member_count=3, target_messages=60
        )
        self.sid_30 = _seed_realistic_swarm(
            self.board, self.clock, lead_id="lead-30", member_count=30, target_messages=60
        )
        # Ensure DB is already initialized before tracing so probe SQL is not mixed into counts.
        self.board.db.ensure_initialized(read_only=True)

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def _trace_snapshot(self, swarm_id: str, *, include_verdicts: bool) -> list[str]:
        with _traced_statements() as statements:
            snapshot = read_snapshot(
                self.board.db,
                swarm_id,
                tail=50,
                include_audit=True,
                include_thread_times=True,
                include_verdicts=include_verdicts,
            )
        self.assertIsNotNone(snapshot)
        assert snapshot is not None
        if not include_verdicts:
            self.assertEqual(snapshot.verdicts, ())
        else:
            self.assertGreater(len(snapshot.verdicts), 0)
        return statements

    def _assert_single_read_tx_and_bounded_messages(self, swarm_id: str, statements: list[str]) -> None:
        upper = [stmt.strip().upper() for stmt in statements]
        begins = [i for i, s in enumerate(upper) if s == "BEGIN"]
        rollbacks = [i for i, s in enumerate(upper) if s == "ROLLBACK"]
        commits = [i for i, s in enumerate(upper) if s == "COMMIT"]
        self.assertEqual(len(begins), 1, f"expected 1 BEGIN, saw {statements!r}")
        self.assertEqual(len(rollbacks), 1, f"expected 1 ROLLBACK, saw {statements!r}")
        self.assertEqual(len(commits), 0, f"expected 0 COMMITs, saw {statements!r}")
        self.assertLess(begins[0], rollbacks[0])
        self.assertIn("PRAGMA QUERY_ONLY = ON", upper)

        for idx, stmt in enumerate(statements):
            self.assertIsNone(_WRITE_SQL_RE.search(stmt), f"unexpected write SQL in read_snapshot: {stmt!r}")
            if upper[idx].startswith("SELECT"):
                self.assertGreater(idx, begins[0], f"SELECT outside transaction: {stmt!r}")
                self.assertLess(idx, rollbacks[0], f"SELECT after ROLLBACK: {stmt!r}")
            if _FROM_MESSAGES_RE.search(stmt):
                self.assertIsNotNone(
                    _SWARM_ID_FILTER_RE.search(stmt),
                    f"messages query missing swarm_id filter: {stmt!r}",
                )
                self.assertIn(swarm_id, stmt, f"messages query did not bind {swarm_id!r}: {stmt!r}")
                if not _ALL_IN_ONE_ROW_RE.search(stmt):
                    self.assertIsNotNone(
                        _SEQ_BOUND_RE.search(stmt),
                        f"messages query missing seq bound: {stmt!r}",
                    )

    def test_read_snapshot_single_read_transaction_and_bounded_message_queries(self) -> None:
        for include_verdicts in (True, False):
            for sid in (self.sid_3, self.sid_30):
                with self.subTest(swarm_id=sid, include_verdicts=include_verdicts):
                    stmts = self._trace_snapshot(sid, include_verdicts=include_verdicts)
                    self._assert_single_read_tx_and_bounded_messages(sid, stmts)

    def test_read_snapshot_statement_count_constant_include_verdicts_true(self) -> None:
        stmts_3 = self._trace_snapshot(self.sid_3, include_verdicts=True)
        stmts_30 = self._trace_snapshot(self.sid_30, include_verdicts=True)
        self._assert_single_read_tx_and_bounded_messages(self.sid_3, stmts_3)
        self._assert_single_read_tx_and_bounded_messages(self.sid_30, stmts_30)
        self.assertEqual(
            len(stmts_3),
            len(stmts_30),
            f"include_verdicts=True SQL count scaled with roster: 3-member={len(stmts_3)}, "
            f"30-member={len(stmts_30)}",
        )

    def test_read_snapshot_statement_count_constant_include_verdicts_false(self) -> None:
        stmts_3 = self._trace_snapshot(self.sid_3, include_verdicts=False)
        stmts_30 = self._trace_snapshot(self.sid_30, include_verdicts=False)
        self._assert_single_read_tx_and_bounded_messages(self.sid_3, stmts_3)
        self._assert_single_read_tx_and_bounded_messages(self.sid_30, stmts_30)
        self.assertEqual(
            len(stmts_3),
            len(stmts_30),
            f"include_verdicts=False SQL count scaled with roster: 3-member={len(stmts_3)}, "
            f"30-member={len(stmts_30)}",
        )


class TestDetailSnapshotEdgeCases(unittest.TestCase):
    """Targeted boundary tests for Mentions, verdicts, Cursors, limits, and Swarm isolation."""

    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-agy500-edge-", dir="/var/tmp")
        self.db_path = Path(self._tmpdir.name) / "swarm.db"
        self.clock = _FakeClock()
        self.board = SwarmBoard(self.db_path, clock=self.clock)

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def _start(self, sid: str, name: str) -> None:
        self.clock.advance(2)
        self.board.bind_member_run(
            sid, name, RunBinding(subagent_id=f"sa-{sid}-{name}", child_session_id=f"cs-{sid}-{name}")
        )

    def _stop(self, sid: str, name: str) -> None:
        self.clock.advance(2)
        self.board.finish_member_run(f"cs-{sid}-{name}")

    def _post(self, sid: str, author: str, text: str) -> int:
        self.clock.advance(2)
        return self.board.post_message(sid, MessageDraft(author=author, text=text)).message.seq

    def test_own_brief_excluded_from_unread_and_links_co_recipients_including_all(self) -> None:
        swarm = self.board.create_swarm(
            SwarmSpec(
                title="Briefs",
                lead_session_id="lead-briefs",
                lead_conversation_id="conv-briefs",
                members=(
                    MemberSpec(name="w-a", role="worker", brief="Build with @v-1 and @all"),
                    MemberSpec(name="w-b", role="worker", brief="Pair with @w-a"),
                    MemberSpec(name="v-1", role="verifier", brief="Check @w-b"),
                ),
            )
        )
        sid = swarm.id
        # seq 1: w-a brief (@w-a, @v-1, @all) -> excluded for w-a, counts for w-b and v-1.
        # seq 2: w-b brief (@w-b, @w-a) -> counts for w-a, excluded for w-b.
        # seq 3: v-1 brief (@v-1, @w-b) -> counts for w-b, excluded for v-1.
        snap = read_snapshot(self.board.db, sid, include_verdicts=True)
        assert snap is not None
        self.assertEqual(snap.facts["w-a"].unread_mentions, 1)
        self.assertEqual(snap.facts["w-a"].first_unread_mention_seq, 2)
        self.assertEqual(snap.facts["w-b"].unread_mentions, 2)
        self.assertEqual(snap.facts["w-b"].first_unread_mention_seq, 1)
        self.assertEqual(snap.facts["v-1"].unread_mentions, 1)
        self.assertEqual(snap.facts["v-1"].first_unread_mention_seq, 1)
        # Lead authored all briefs, so author != coordinator excludes all 3.
        self.assertEqual(snap.facts[COORDINATOR_NAME].unread_mentions, 0)

        # Deliver both workers: w-a links v-1 via own brief; w-b links v-1 via v-1's brief.
        self._start(sid, "w-a")
        self._post(sid, "w-a", "[done] a ready")
        self._start(sid, "w-b")
        self._post(sid, "w-b", "[done] b ready")
        snap_done = read_snapshot(self.board.db, sid, include_verdicts=False)
        assert snap_done is not None
        assert snap_done.facts["w-a"].verdict is not None
        assert snap_done.facts["w-b"].verdict is not None
        self.assertEqual(snap_done.facts["w-a"].verdict.pending, ("v-1",))
        self.assertEqual(snap_done.facts["w-b"].verdict.pending, ("v-1",))

    def test_cursor_boundaries_self_mentions_all_dedup_and_two_cutoffs(self) -> None:
        swarm = self.board.create_swarm(
            SwarmSpec(
                title="Cursors",
                lead_session_id="lead-cur",
                lead_conversation_id="conv-cur",
                members=(
                    MemberSpec(name="w-a", role="worker"),
                    MemberSpec(name="w-b", role="worker"),
                ),
            )
        )
        sid = swarm.id
        self._start(sid, "w-a")
        self._post(sid, "w-a", "need answer?")  # seq 1
        # Self-mention and self-@all must never count.
        self._post(sid, "w-a", "@w-a @all self note")  # seq 2
        snap_self = read_snapshot(self.board.db, sid)
        assert snap_self is not None
        self.assertEqual(snap_self.facts["w-a"].unread_mentions, 0)
        self.assertFalse(snap_self.facts["w-a"].mentioned_after_latest_post)
        # w-b receives seq 2 via @all once.
        self.assertEqual(snap_self.facts["w-b"].unread_mentions, 1)

        # Single post with BOTH @all and explicit @w-a must count ONCE, not twice.
        mention_seq = self._post(sid, "w-b", "@all @w-a please check")  # seq 3
        self.assertEqual(mention_seq, 3)

        # Cursor at mention_seq - 1 (seq 2): still unread.
        self.board.read_messages(sid, reader="w-a", query=ReadQuery(limit=2))
        snap_before = read_snapshot(self.board.db, sid)
        assert snap_before is not None
        self.assertEqual(snap_before.facts["w-a"].unread_mentions, 1)
        self.assertEqual(snap_before.facts["w-a"].first_unread_mention_seq, 3)
        self.assertTrue(snap_before.facts["w-a"].mentioned_after_latest_post)

        # Cursor at exact mention_seq (seq 3): unread drops to 0, but mentioned_after_latest_post
        # stays True because latest_post.seq (1) < mention_seq (3) <= cursor (3).
        self.board.read_messages(sid, reader="w-a", query=ReadQuery(limit=10))
        snap_exact = read_snapshot(self.board.db, sid)
        assert snap_exact is not None
        self.assertEqual(snap_exact.facts["w-a"].unread_mentions, 0)
        self.assertIsNone(snap_exact.facts["w-a"].first_unread_mention_seq)
        self.assertTrue(snap_exact.facts["w-a"].mentioned_after_latest_post)

    def test_verdict_same_post_accept_reject_roster_order_and_fenced_blocks(self) -> None:
        swarm = self.board.create_swarm(
            SwarmSpec(
                title="VerdictOrder",
                lead_session_id="lead-vo",
                lead_conversation_id="conv-vo",
                members=(
                    MemberSpec(name="w-a", role="worker"),
                    MemberSpec(name="w-b", role="worker"),
                    MemberSpec(name="v-1", role="verifier"),
                ),
            )
        )
        sid = swarm.id
        for name in ("w-a", "w-b"):
            self._start(sid, name)
            self._post(sid, name, "[done] shipped")
            self._stop(sid, name)

        # Fenced REJECT/ACCEPT must be ignored by both verdict parsing and unread_reject_seq.
        self._post(sid, "v-1", "[done] @w-a\n```\nREJECT @w-a fenced\nACCEPT @w-a\n```")
        snap_fenced = read_snapshot(self.board.db, sid, include_verdicts=True)
        assert snap_fenced is not None
        self.assertEqual(snap_fenced.verdicts, ())
        self.assertIsNone(snap_fenced.facts["w-a"].unread_reject_seq)

        # Verifier self-verdict emits no VerdictEvent and no unread mention.
        self._post(sid, "v-1", "[done]\nACCEPT @v-1\nREJECT @v-1 self")
        snap_self_v = read_snapshot(self.board.db, sid, include_verdicts=True)
        assert snap_self_v is not None
        self.assertEqual(snap_self_v.verdicts, ())
        self.assertEqual(snap_self_v.facts["v-1"].unread_mentions, 0)

        # Single post mentioning w-b BEFORE w-a in text, plus BOTH ACCEPT and REJECT for w-a:
        # verdicts must follow (seq ASC, roster order w-a then w-b, accepted before rejected).
        combo_seq = self._post(
            sid,
            "v-1",
            "[done]\nACCEPT @w-b\nREJECT @w-a spec,edge\nACCEPT @w-a",
        )
        snap = read_snapshot(self.board.db, sid, include_verdicts=True)
        assert snap is not None
        self.assertEqual(
            snap.verdicts,
            (
                VerdictEvent(seq=combo_seq, by="v-1", producer="w-a", kind="accepted", delivery=1),
                VerdictEvent(seq=combo_seq, by="v-1", producer="w-a", kind="rejected", delivery=1),
                VerdictEvent(seq=combo_seq, by="v-1", producer="w-b", kind="accepted", delivery=2),
            ),
        )
        # w-a has both ACCEPT and REJECT in combo_seq -> accepts - rejects is empty -> not decremented.
        # w-a unread posts: seq 3 (fenced @w-a) + seq 5 (combo_seq) = 2.
        self.assertEqual(snap.facts["w-a"].unread_mentions, 2)
        self.assertEqual(snap.facts["w-a"].unread_reject_seq, combo_seq)
        assert snap.facts["w-a"].verdict is not None
        self.assertEqual(snap.facts["w-a"].verdict.kind, "rejected")
        self.assertEqual(snap.facts["w-a"].verdict.seq, combo_seq)
        # w-b has only ACCEPT in combo_seq -> unread_mentions decremented from 1 to 0, while
        # first_unread_mention_seq remains combo_seq.
        self.assertEqual(snap.facts["w-b"].unread_mentions, 0)
        self.assertEqual(snap.facts["w-b"].first_unread_mention_seq, combo_seq)

        # include_verdicts=False omits snapshot.verdicts while preserving MemberFacts.
        snap_no_v = read_snapshot(self.board.db, sid, include_verdicts=False)
        assert snap_no_v is not None
        self.assertEqual(snap_no_v.verdicts, ())
        self.assertEqual(snap_no_v.facts["w-a"], snap.facts["w-a"])
        self.assertEqual(snap_no_v.facts["w-b"], snap.facts["w-b"])

    def test_pre_vs_post_delivery_reject_non_verdict_reject_and_earlier_round_accept(self) -> None:
        swarm = self.board.create_swarm(
            SwarmSpec(
                title="Rounds",
                lead_session_id="lead-rounds",
                lead_conversation_id="conv-rounds",
                members=(
                    MemberSpec(name="w-a", role="worker"),
                    MemberSpec(name="w-b", role="worker"),
                    MemberSpec(name="v-1", role="verifier"),
                    MemberSpec(name="s-1", role="scout"),
                ),
            )
        )
        sid = swarm.id
        # Earlier unread REJECT and unread ACCEPT for w-a BEFORE its latest [done].
        self._start(sid, "w-a")
        self._post(sid, "v-1", "[done]\nREJECT @w-a old-bug")  # seq 1
        self._post(sid, "v-1", "[done]\nACCEPT @w-a")  # seq 2
        # While w-a is NOT done, unread ACCEPT is NOT subtracted (unread = 2: seq 1 and seq 2).
        snap_not_done = read_snapshot(self.board.db, sid)
        assert snap_not_done is not None
        self.assertEqual(snap_not_done.facts["w-a"].unread_mentions, 2)

        # Now w-a posts [done] and stops without reading seq 1 or seq 2.
        self._post(sid, "w-a", "[done] revised")  # seq 3
        self._stop(sid, "w-a")
        snap_post_done = read_snapshot(self.board.db, sid)
        assert snap_post_done is not None
        # Pre-delivery REJECT (seq 1 < done seq 3) does NOT set unread_reject_seq.
        self.assertIsNone(snap_post_done.facts["w-a"].unread_reject_seq)
        # Earlier unread ACCEPT (seq 2 > cursor 0) still subtracts 1 from unread_mentions (2 - 1 = 1).
        self.assertEqual(snap_post_done.facts["w-a"].unread_mentions, 1)

        # Reading up through seq 2 advances cursor past seq 2 -> unread drops to 0 (no double-subtract).
        self.board.read_messages(sid, reader="w-a", query=ReadQuery(limit=2))
        snap_read = read_snapshot(self.board.db, sid)
        assert snap_read is not None
        self.assertEqual(snap_read.facts["w-a"].unread_mentions, 0)

        # Non-verifier scout writing `REJECT @w-b key` after w-b's [done] sets unread_reject_seq
        # (the unread-REJECT rule matches any non-self mention with REJECT @m) without
        # creating a VerdictEvent!
        self._start(sid, "w-b")
        self._post(sid, "w-b", "[done] b done")  # seq 4
        self._stop(sid, "w-b")
        scout_reject_seq = self._post(sid, "s-1", "REJECT @w-b note")  # seq 5
        snap_scout = read_snapshot(self.board.db, sid, include_verdicts=True)
        assert snap_scout is not None
        self.assertEqual(snap_scout.facts["w-b"].unread_reject_seq, scout_reject_seq)
        self.assertFalse(any(ev.producer == "w-b" for ev in snap_scout.verdicts))

    def test_killed_verifier_kept_in_by_and_excluded_from_pending(self) -> None:
        swarm = self.board.create_swarm(
            SwarmSpec(
                title="KilledVerifiers",
                lead_session_id="lead-kv",
                lead_conversation_id="conv-kv",
                members=(
                    MemberSpec(name="w-a", role="worker", brief="Work with @v-1 @v-2"),
                    MemberSpec(name="v-1", role="verifier"),
                    MemberSpec(name="v-2", role="verifier"),
                ),
            )
        )
        sid = swarm.id
        self._start(sid, "w-a")
        self._post(sid, "w-a", "[done] ready")
        self._stop(sid, "w-a")
        accept_seq = self._post(sid, "v-1", "[done]\nACCEPT @w-a")
        # Kill both v-1 (who already accepted) and v-2 (who was pending).
        self.board.kill_member(sid, "v-1")
        self.board.kill_member(sid, "v-2")
        snap = read_snapshot(self.board.db, sid, include_verdicts=True)
        assert snap is not None
        verdict = snap.facts["w-a"].verdict
        assert verdict is not None
        self.assertEqual(verdict.kind, "accepted")
        self.assertEqual(verdict.seq, accept_seq)
        self.assertEqual(verdict.by, ("v-1",))
        self.assertEqual(verdict.pending, ())

    def test_tail_and_preview_hard_limits_at_limit_and_one_over(self) -> None:
        swarm = self.board.create_swarm(
            SwarmSpec(
                title="Limits",
                lead_session_id="lead-lim",
                lead_conversation_id="conv-lim",
                members=(
                    MemberSpec(name="w-exact", role="worker"),
                    MemberSpec(name="w-over", role="worker"),
                    MemberSpec(name="v-1", role="verifier"),
                ),
            )
        )
        sid = swarm.id
        self._start(sid, "w-exact")
        exact_text = "[done] " + ("a" * (LAST_POST_PREVIEW_CHARS - len("[done] ")))
        self.assertEqual(len(exact_text), LAST_POST_PREVIEW_CHARS)
        self._post(sid, "w-exact", exact_text)  # seq 1
        self._stop(sid, "w-exact")

        self._start(sid, "w-over")
        over_text = "[done] " + ("b" * (LAST_POST_PREVIEW_CHARS - len("[done] ") + 1))
        self.assertEqual(len(over_text), LAST_POST_PREVIEW_CHARS + 1)
        self._post(sid, "w-over", over_text)  # seq 2
        self._stop(sid, "w-over")

        verdict_seq = self._post(sid, "v-1", "[done]\nACCEPT @w-exact\nREJECT @w-over style")  # seq 3
        self.assertEqual(verdict_seq, 3)

        # Pad up to exactly MAX_TAIL (200) messages first.
        for idx in range(4, MAX_TAIL + 1):
            self._post(sid, COORDINATOR_NAME, f"filler {idx}")

        ctx = ApiContext(db_path=self.db_path, clock=self.clock)
        at_200 = dispatch(ctx, "GET", f"/swarms/{sid}", {"tail": str(MAX_TAIL)})
        self.assertEqual(at_200.status, 200)
        self.assertEqual(len(at_200.body["messages"]), MAX_TAIL)
        self.assertFalse(at_200.body["has_more"])

        # Add one more message -> 201 total (verdict_seq=3 is now outside the newest 200 window?
        # seq 1 is outside, seq 2..201 are in; add 3 more so seq 3 is strictly outside the 200 window).
        self._post(sid, COORDINATOR_NAME, "msg 201")
        over_200 = dispatch(ctx, "GET", f"/swarms/{sid}", {"tail": str(MAX_TAIL + 1)})
        self.assertEqual(over_200.status, 200)
        self.assertEqual(len(over_200.body["messages"]), MAX_TAIL)
        self.assertTrue(over_200.body["has_more"])

        for idx in range(202, 205):
            self._post(sid, COORDINATOR_NAME, f"msg {idx}")
        tail_zero = dispatch(ctx, "GET", f"/swarms/{sid}", {"tail": "0"})
        self.assertEqual(tail_zero.status, 200)
        self.assertEqual(tail_zero.body["messages"], [])
        self.assertFalse(tail_zero.body["has_more"])
        self.assertEqual(
            tail_zero.body["verdicts"],
            [
                {"seq": 3, "by": "v-1", "producer": "w-exact", "kind": "accepted", "delivery": 1},
                {"seq": 3, "by": "v-1", "producer": "w-over", "kind": "rejected", "delivery": 2},
            ],
        )

        # Verify LAST_POST_PREVIEW_CHARS at-limit (120) vs one-over (121 -> truncated to 120).
        snap = read_snapshot(self.board.db, sid, tail=0, include_verdicts=True)
        assert snap is not None
        by_name = {row.name: row for row in derive_overview(snap, now=int(self.clock()))}
        self.assertEqual(by_name["w-exact"].last_post_preview, exact_text)
        self.assertEqual(by_name["w-over"].last_post_preview, over_text[:LAST_POST_PREVIEW_CHARS])

    def test_multi_swarm_isolation_in_same_database(self) -> None:
        target = self.board.create_swarm(
            SwarmSpec(
                title="Target",
                lead_session_id="lead-target",
                lead_conversation_id="conv-target",
                members=(MemberSpec(name="w-01", role="worker"), MemberSpec(name="v-01", role="verifier")),
            )
        )
        other = self.board.create_swarm(
            SwarmSpec(
                title="Other",
                lead_session_id="lead-other",
                lead_conversation_id="conv-other",
                members=(
                    MemberSpec(name="w-01", role="worker", brief="Other brief @v-01"),
                    MemberSpec(name="v-01", role="verifier"),
                ),
            )
        )
        self._start(target.id, "w-01")
        self._post(target.id, "w-01", "[done] target work")
        self._stop(target.id, "w-01")
        self.board.record_member_dispatches(other.id, (MemberDispatch("w-01"),))
        self._post(other.id, "v-01", "[done]\nREJECT @w-01 cross-swarm")
        self._post(other.id, COORDINATOR_NAME, "@all @w-01 cross-swarm ping")

        snap = read_snapshot(self.board.db, target.id, include_verdicts=True)
        assert snap is not None
        self.assertEqual(snap.verdicts, ())
        self.assertEqual(snap.facts["w-01"].unread_mentions, 0)
        self.assertIsNone(snap.facts["w-01"].unread_reject_seq)
        assert snap.facts["w-01"].verdict is not None
        self.assertEqual(snap.facts["w-01"].verdict.kind, "none")
        self.assertEqual(snap.facts["w-01"].verdict.pending, ())


if __name__ == "__main__":
    unittest.main()
