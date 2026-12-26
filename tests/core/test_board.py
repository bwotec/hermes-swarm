"""Tests for SwarmBoard Swarms, Members, Plan/History, Posts, Mentions, and Cursors."""

from __future__ import annotations

import json
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

from swarm_board.core.board import MemberDispatch, SwarmBoard
from swarm_board.core.models import (
    COORDINATOR_NAME,
    MAX_POST_BYTES,
    AuthorizationError,
    CheckinRequest,
    ConflictError,
    MemberSpec,
    MessageDraft,
    NotFoundError,
    ReadQuery,
    SwarmSpec,
    ValidationError,
)


class _FakeClock:
    def __init__(self, start: float = 1_700_000_000.0) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


class TestSwarmBoardCore(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-core-", dir="/var/tmp")
        self.db_path = Path(self._tmpdir.name) / "profile" / "swarm.db"
        self.clock = _FakeClock()
        self.board = SwarmBoard(self.db_path, clock=self.clock)

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def test_instantiating_board_is_strictly_lazy(self) -> None:
        self.assertFalse(self.db_path.parent.exists())
        self.assertFalse(self.db_path.exists())

    def test_one_active_swarm_per_lead_and_concurrent_active_across_leads(self) -> None:
        s1 = self.board.create_swarm(
            SwarmSpec(
                title="Swarm A",
                lead_session_id="lead-1",
                lead_conversation_id="conv-1",
                members=(MemberSpec(name="impl-1", role="worker"),),
            )
        )
        self.assertTrue(s1.id.startswith("sw_"))
        self.assertEqual(len(s1.id), 15)
        self.assertEqual(s1.state, "active")
        self.assertEqual(s1.rev, 1)
        self.assertEqual(s1.head_seq, 0)

        # Coordinator auto-inserted with cursor 0
        members = {m.name: m for m in self.board.list_members(s1.id)}
        self.assertIn(COORDINATOR_NAME, members)
        self.assertEqual(members[COORDINATOR_NAME].role, "coordinator")
        self.assertEqual(members[COORDINATOR_NAME].run_state, "running")
        coord_cursor = self.board.get_cursor(s1.id, COORDINATOR_NAME)
        assert coord_cursor is not None
        self.assertEqual(coord_cursor.last_read_seq, 0)

        # Second active swarm for same lead fails
        with self.assertRaises(ConflictError):
            self.board.create_swarm(
                SwarmSpec(
                    title="Swarm A duplicate",
                    lead_session_id="lead-1",
                    lead_conversation_id="conv-1",
                )
            )

        # Concurrent active swarm for a DIFFERENT lead succeeds
        s2 = self.board.create_swarm(
            SwarmSpec(
                title="Swarm B",
                lead_session_id="lead-2",
                lead_conversation_id="conv-2",
            )
        )
        self.assertEqual(s2.state, "active")
        self.assertEqual(self.board.get_active_swarm_for_lead("lead-1"), s1)
        self.assertEqual(self.board.get_active_swarm_for_lead("lead-2"), s2)
        self.assertEqual(self.board.get_active_swarm_for_conversation("conv-2"), s2)

        # Closing s1 allows lead-1 to start a fresh active swarm
        closed = self.board.close_swarm(s1.id)
        self.assertEqual(closed.state, "closed")
        self.assertEqual(closed.head_seq, 1)
        self.assertIsNotNone(closed.closed_at)
        self.assertIsNone(self.board.get_active_swarm_for_lead("lead-1"))

        s3 = self.board.create_swarm(
            SwarmSpec(
                title="Swarm A2",
                lead_session_id="lead-1",
                lead_conversation_id="conv-1",
            )
        )
        self.assertEqual(s3.state, "active")

    def test_enlist_validation_max_live_members_and_non_recyclable_killed_names(self) -> None:
        board = SwarmBoard(self.db_path, clock=self.clock, max_live_members=2)
        swarm = board.create_swarm(
            SwarmSpec(
                title="Cap Test",
                lead_session_id="lead-1",
                lead_conversation_id="conv-1",
                members=(MemberSpec(name="impl-1", role="worker"),),
            )
        )

        # Reject reserved and coordinator names
        for bad_name in ("all", "here", "main", "system", "coordinator", "BadCaps", "impl-1\n", ""):
            with self.subTest(bad_name=bad_name), self.assertRaises(ValidationError):
                board.enlist_members(swarm.id, (MemberSpec(name=bad_name),))

        # Enlist second live member (coordinator does not count against max_live_members=2)
        added = board.enlist_members(swarm.id, (MemberSpec(name="verifier-1", role="verifier"),))
        self.assertEqual(len(added), 1)
        self.assertEqual(added[0].name, "verifier-1")

        # Third live member exceeds max_live_members=2
        with self.assertRaises(ConflictError):
            board.enlist_members(swarm.id, (MemberSpec(name="scout-1", role="scout"),))

        # Kill impl-1: frees one live slot, but name 'impl-1' must NEVER be recycled
        killed = board.kill_member(swarm.id, "impl-1", reason="superseded")
        self.assertEqual(killed.run_state, "killed")
        self.assertIsNotNone(killed.killed_at)

        with self.assertRaises(ConflictError):
            board.enlist_members(swarm.id, (MemberSpec(name="impl-1"),))

        # New distinct name fits into the freed slot
        replacement = board.enlist_members(swarm.id, (MemberSpec(name="impl-2", role="worker"),))
        self.assertEqual(replacement[0].name, "impl-2")

    def test_update_plan_writes_plan_json_and_structural_plan_revision_audit_event(self) -> None:
        swarm = self.board.create_swarm(
            SwarmSpec(
                title="Plan Test",
                lead_session_id="lead-1",
                lead_conversation_id="conv-1",
            )
        )

        with self.assertRaises(ValidationError):
            self.board.update_plan(swarm.id, {"goal": "x", "status": "in_progress"})

        secret_token = "sk-live-secret-token-value-123456"
        oversized_note = "raw prompt " * 200
        plan = {
            "goal": f"Auth fix with {secret_token}",
            "tasks": {"impl-1": oversized_note},
            "threads": ["db"],
        }
        updated = self.board.update_plan(swarm.id, plan)
        self.assertEqual(updated.rev, swarm.rev + 1)
        self.assertEqual(updated.plan["threads"], ["db"])

        events = self.board.list_audit_events(swarm_id=swarm.id)
        plan_events = [e for e in events if e.action == "plan_revision"]
        self.assertEqual(len(plan_events), 1)
        detail = plan_events[0].detail
        self.assertEqual(
            set(detail.keys()),
            {"plan_sha256", "key_count", "task_count", "thread_count", "byte_size"},
        )
        self.assertEqual(detail["key_count"], 3)
        self.assertEqual(detail["task_count"], 1)
        self.assertEqual(detail["thread_count"], 1)
        detail_str = json.dumps(detail)
        self.assertNotIn(secret_token, detail_str)
        self.assertNotIn(oversized_note, detail_str)

    def test_audit_events_persist_only_structural_allowlist_metadata_across_lifecycle(
        self,
    ) -> None:
        secrets_in_inputs = (
            "TITLE_SECRET_999",
            "GOAL_SECRET_888",
            "PLAN_KEY_SECRET_777",
            "dXNlcjpzZWNyZXQ=",
            "YWJjOjEyMw==",
            "KILL_REASON_SECRET_666",
            "CLOSE_SUMMARY_SECRET_555",
        )
        swarm = self.board.create_swarm(
            SwarmSpec(
                title="Swarm TITLE_SECRET_999",
                goal="Goal GOAL_SECRET_888",
                surface="cli",
                lead_session_id="lead-redact",
                lead_conversation_id="conv-redact",
                plan={"PLAN_KEY_SECRET_777": "Basic dXNlcjpzZWNyZXQ=", "tasks": {"impl-1": "go"}},
                members=(MemberSpec(name="impl-1", role="worker"),),
            )
        )
        self.board.enlist_members(swarm.id, (MemberSpec(name="verifier", role="verifier"),))
        self.board.update_plan(
            swarm.id,
            {
                "PLAN_KEY_SECRET_777": "Basic YWJjOjEyMw==",
                "tasks": {"impl-1": "ship", "verifier": "test"},
                "threads": ["storage"],
            },
        )
        self.board.kill_member(swarm.id, "verifier", reason="KILL_REASON_SECRET_666")
        self.board.close_swarm(swarm.id, summary="CLOSE_SUMMARY_SECRET_555")

        with closing(sqlite3.connect(self.db_path)) as conn:
            rows = conn.execute(
                "SELECT action, detail_redacted_json FROM audit_events WHERE swarm_id = ? ORDER BY id ASC",
                (swarm.id,),
            ).fetchall()

        by_action = {str(action): json.loads(str(raw)) for action, raw in rows}
        all_raw = "\n".join(str(raw) for _, raw in rows)
        for secret in secrets_in_inputs:
            with self.subTest(secret=secret):
                self.assertNotIn(secret, all_raw)

        self.assertEqual(by_action["swarm_start"]["member_count"], 1)
        self.assertEqual(by_action["swarm_start"]["surface"], "cli")
        self.assertEqual(by_action["swarm_start"]["key_count"], 2)
        self.assertEqual(by_action["swarm_start"]["task_count"], 1)
        self.assertNotIn("title", by_action["swarm_start"])
        self.assertNotIn("goal", by_action["swarm_start"])
        self.assertNotIn("plan", by_action["swarm_start"])

        self.assertEqual(by_action["enlist"], {"members": ["verifier"], "count": 1})
        self.assertEqual(
            set(by_action["plan_revision"].keys()),
            {"plan_sha256", "key_count", "task_count", "thread_count", "byte_size"},
        )
        self.assertEqual(by_action["plan_revision"]["task_count"], 2)
        self.assertEqual(by_action["plan_revision"]["thread_count"], 1)
        self.assertEqual(by_action["kill"], {"member": "verifier", "previous_state": "planned"})
        self.assertEqual(by_action["close"], {"head_seq": 1, "has_summary": True})

    def test_post_message_mentions_warnings_and_4096_byte_bound(self) -> None:
        swarm = self.board.create_swarm(
            SwarmSpec(
                title="Board Test",
                lead_session_id="lead-1",
                lead_conversation_id="conv-1",
                members=(
                    MemberSpec(name="impl-1", role="worker"),
                    MemberSpec(name="impl-2", role="worker"),
                    MemberSpec(name="verifier", role="verifier"),
                ),
            )
        )
        self.board.kill_member(swarm.id, "impl-2")
        for text in ("first", "second"):
            self.board.post_message(swarm.id, MessageDraft(author=COORDINATOR_NAME, text=text))

        with self.assertRaisesRegex(ValidationError, "@ghost$"):
            self.board.post_message(
                swarm.id, MessageDraft(author=COORDINATOR_NAME, text="@impl check #1, cc @ghost")
            )
        res = self.board.post_message(
            swarm.id,
            MessageDraft(
                author=COORDINATOR_NAME,
                text="Wave 1: @impl check #1, cc @verifier and `@ghost`",
                refs=(2,),
            ),
        )
        self.assertEqual(res.message.seq, 3)
        self.assertEqual(res.message.mentions, ("impl-1", "verifier"))
        self.assertFalse(res.message.mention_all)
        self.assertEqual(res.message.refs, (1, 2))
        self.assertEqual(res.unknown_mentions, ())
        self.assertEqual(res.killed_mentions, ("impl-2",))
        self.assertFalse(any("ghost" in w for w in res.warnings))
        self.assertTrue(any("impl-2" in w for w in res.warnings))

        # Killed member cannot post
        with self.assertRaises(AuthorizationError):
            self.board.post_message(swarm.id, MessageDraft(author="impl-2", text="still here"))

        # Oversized UTF-8 post rejected
        with self.assertRaises(ValidationError):
            self.board.post_message(
                swarm.id,
                MessageDraft(author="impl-1", text="a" * (MAX_POST_BYTES + 1)),
            )

        # Unknown author rejected
        with self.assertRaises(NotFoundError):
            self.board.post_message(swarm.id, MessageDraft(author="nobody", text="hi"))

    def test_read_messages_fit_mark_seen_limit_seqs_and_backward_pagination(self) -> None:
        swarm = self.board.create_swarm(
            SwarmSpec(
                title="Cursor Test",
                lead_session_id="lead-1",
                lead_conversation_id="conv-1",
                members=(MemberSpec(name="impl-1", role="worker"),),
            )
        )
        for i in range(1, 8):
            self.board.post_message(
                swarm.id,
                MessageDraft(author=COORDINATOR_NAME, text=f"Post #{i} @impl-1"),
            )

        # Read with limit=3 advances cursor strictly to 3, never skipping 4..7
        page1 = self.board.read_messages(swarm.id, reader="impl-1", query=ReadQuery(limit=3))
        self.assertEqual([m.seq for m in page1.messages], [1, 2, 3])
        self.assertEqual(page1.cursor_before, 0)
        self.assertEqual(page1.cursor_after, 3)
        self.assertTrue(page1.has_more)

        # Peek with advance_cursor=False does not move cursor
        peek = self.board.read_messages(
            swarm.id,
            reader="impl-1",
            query=ReadQuery(since=3, limit=10, advance_cursor=False),
        )
        self.assertEqual([m.seq for m in peek.messages], [4, 5, 6, 7])
        self.assertEqual(peek.cursor_after, 3)

        # Explicit seqs lookup returns exact subset and does NOT jump cursor past unread #4
        by_seqs = self.board.read_messages(
            swarm.id,
            reader="impl-1",
            query=ReadQuery(seqs=(2, 6)),
        )
        self.assertEqual([m.seq for m in by_seqs.messages], [2, 6])
        self.assertEqual(by_seqs.cursor_after, 3)

        # Backward pagination returns chronological slice before seq 6 without jumping cursor past #4
        back = self.board.read_messages(
            swarm.id,
            reader="impl-1",
            query=ReadQuery(before_seq=6, limit=2),
        )
        self.assertEqual([m.seq for m in back.messages], [4, 5])
        self.assertTrue(back.has_more)
        # Note: 4 and 5 are contiguous with cursor 3 -> cursor safely advances to 5 without skipping!
        self.assertEqual(back.cursor_after, 5)

        # Backward pagination with a gap (cursor=5, before_seq=4 -> seq 2,3) keeps cursor monotonic at 5
        older = self.board.read_messages(
            swarm.id,
            reader="impl-1",
            query=ReadQuery(before_seq=4, limit=2),
        )
        self.assertEqual([m.seq for m in older.messages], [2, 3])
        self.assertEqual(older.cursor_after, 5)

        # Final forward read drains 6, 7 and reaches head_seq=7
        page_last = self.board.read_messages(swarm.id, reader="impl-1", query=ReadQuery(limit=10))
        self.assertEqual([m.seq for m in page_last.messages], [6, 7])
        self.assertEqual(page_last.cursor_after, 7)
        self.assertFalse(page_last.has_more)

    def test_read_limit_caps_at_100_and_mention_all_counts_for_recipients_only(self) -> None:
        swarm = self.board.create_swarm(
            SwarmSpec(
                title="Cap 100 Test",
                lead_session_id="lead-cap100",
                lead_conversation_id="conv-cap100",
                members=(MemberSpec(name="impl-1", role="worker"),),
            )
        )
        self.board.post_message(
            swarm.id,
            MessageDraft(author=COORDINATOR_NAME, text="@all wave kickoff"),
        )
        for i in range(2, 106):
            self.board.post_message(
                swarm.id,
                MessageDraft(author="impl-1", text=f"update {i}"),
            )

        self.assertEqual(self.board.count_unread_mentions(swarm.id, "impl-1"), 1)
        self.assertEqual(self.board.count_unread_mentions(swarm.id, COORDINATOR_NAME), 0)

        page = self.board.read_messages(swarm.id, reader="impl-1", query=ReadQuery(limit=500))
        self.assertEqual(len(page.messages), 100)
        self.assertEqual(page.cursor_after, 100)
        self.assertTrue(page.has_more)

    def test_cursor_advancement_increments_swarm_rev_only_when_cursor_moves(self) -> None:
        swarm = self.board.create_swarm(
            SwarmSpec(
                title="Rev Cursor Test",
                lead_session_id="lead-rev-cursor",
                lead_conversation_id="conv-rev-cursor",
                members=(MemberSpec(name="impl-1", role="worker"),),
            )
        )
        self.board.post_message(
            swarm.id,
            MessageDraft(author=COORDINATOR_NAME, text="Post #1 @impl-1"),
        )
        post2 = self.board.post_message(
            swarm.id,
            MessageDraft(author=COORDINATOR_NAME, text="Post #2"),
        )
        rev_before = post2.rev
        before_swarm = self.board.get_swarm(swarm.id)
        assert before_swarm is not None
        self.assertEqual(before_swarm.rev, rev_before)

        # Peek with advance_cursor=False leaves rev unchanged
        self.clock.advance(5)
        peek = self.board.read_messages(
            swarm.id,
            reader="impl-1",
            query=ReadQuery(limit=10, advance_cursor=False),
        )
        self.assertEqual(peek.cursor_after, 0)
        self.assertEqual(peek.rev, rev_before)
        after_peek = self.board.get_swarm(swarm.id)
        assert after_peek is not None
        self.assertEqual(after_peek.rev, rev_before)

        # Reading a non-contiguous seq leaves cursor and rev unchanged
        self.clock.advance(5)
        gap_read = self.board.read_messages(
            swarm.id,
            reader="impl-1",
            query=ReadQuery(seqs=(2,)),
        )
        self.assertEqual(gap_read.cursor_after, 0)
        self.assertEqual(gap_read.rev, rev_before)
        after_gap = self.board.get_swarm(swarm.id)
        assert after_gap is not None
        self.assertEqual(after_gap.rev, rev_before)

        # Contiguous read advances cursor and increments swarms.rev in both ReadResult and DB
        self.clock.advance(5)
        advanced = self.board.read_messages(
            swarm.id,
            reader="impl-1",
            query=ReadQuery(limit=10),
        )
        self.assertEqual(advanced.cursor_before, 0)
        self.assertEqual(advanced.cursor_after, 2)
        self.assertEqual(advanced.rev, rev_before + 1)
        after_advance = self.board.get_swarm(swarm.id)
        assert after_advance is not None
        self.assertEqual(after_advance.rev, rev_before + 1)
        self.assertEqual(after_advance.updated_at, int(self.clock.now))

        # Reading again with no new messages leaves rev unchanged
        self.clock.advance(5)
        empty = self.board.read_messages(
            swarm.id,
            reader="impl-1",
            query=ReadQuery(limit=10),
        )
        self.assertEqual(empty.messages, ())
        self.assertEqual(empty.cursor_after, 2)
        self.assertEqual(empty.rev, rev_before + 1)
        after_empty = self.board.get_swarm(swarm.id)
        assert after_empty is not None
        self.assertEqual(after_empty.rev, rev_before + 1)

    def test_exact_seqs_lookup_applies_limit_after_matching_existing_rows(self) -> None:
        swarm = self.board.create_swarm(
            SwarmSpec(
                title="Seqs Limit Test",
                lead_session_id="lead-seqs",
                lead_conversation_id="conv-seqs",
                members=(MemberSpec(name="impl-1", role="worker"),),
            )
        )
        for i in range(1, 8):
            self.board.post_message(
                swarm.id,
                MessageDraft(author=COORDINATOR_NAME, text=f"Post #{i}"),
            )

        # (a) non-existent seq before an existing seq must not consume limit
        res_a = self.board.read_messages(
            swarm.id,
            reader="impl-1",
            query=ReadQuery(seqs=(100, 1), limit=1, advance_cursor=False),
        )
        self.assertEqual([m.seq for m in res_a.messages], [1])
        self.assertFalse(res_a.has_more)

        # (b) all non-existent seqs return empty with has_more=False
        res_b = self.board.read_messages(
            swarm.id,
            reader="impl-1",
            query=ReadQuery(seqs=(100, 101), limit=1, advance_cursor=False),
        )
        self.assertEqual(res_b.messages, ())
        self.assertFalse(res_b.has_more)

        # (c) multiple existing seqs beyond limit set has_more=True
        res_c = self.board.read_messages(
            swarm.id,
            reader="impl-1",
            query=ReadQuery(seqs=(100, 1, 2), limit=1, advance_cursor=False),
        )
        self.assertEqual([m.seq for m in res_c.messages], [1])
        self.assertTrue(res_c.has_more)

        # (d) distinct seqs above MAX_READ_LIMIT are rejected cleanly
        with self.assertRaises(ValidationError):
            self.board.read_messages(
                swarm.id,
                reader="impl-1",
                query=ReadQuery(seqs=tuple(range(1, 102)), advance_cursor=False),
            )

    def _continue_after(self, swarm_id: str, head_seq: int) -> None:
        """The next post comes after `head_seq`, so it can cite any number up to that one."""
        with closing(sqlite3.connect(self.db_path)) as conn, conn:
            conn.execute("UPDATE swarms SET head_seq = ? WHERE id = ?", (head_seq, swarm_id))

    def test_post_message_seq_ref_boundaries_digits_and_fences(self) -> None:
        swarm = self.board.create_swarm(
            SwarmSpec(
                title="Seq Ref Parsing Test",
                lead_session_id="lead-seq-refs",
                lead_conversation_id="conv-seq-refs",
                members=(MemberSpec(name="impl-1", role="worker"),),
            )
        )
        self._continue_after(swarm.id, 123_456_789)
        cases: tuple[tuple[str, tuple[int, ...]], ...] = (
            ("Don&#39;t", ()),
            ("a/#7", ()),
            ("x-#7", ()),
            ("#7-x", ()),
            ("#1234567890", ()),
            ("#123456789", (123456789,)),
            ("#7", (7,)),
            ("(#7)", (7,)),
            ("#7,", (7,)),
            ("see #7.", (7,)),
            ("```\n#7\n```", ()),
            ("```\n#7", ()),
            ("```\n#7\n```\n#7", (7,)),
        )
        for text, expected in cases:
            with self.subTest(text=text):
                res = self.board.post_message(
                    swarm.id,
                    MessageDraft(author=COORDINATOR_NAME, text=text),
                )
                self.assertEqual(res.message.refs, expected)
                loaded = self.board.read_messages(
                    swarm.id,
                    query=ReadQuery(seqs=(res.message.seq,), advance_cursor=False),
                )
                self.assertEqual(len(loaded.messages), 1)
                self.assertEqual(loaded.messages[0].refs, expected)

    def test_post_message_preserves_explicit_refs_with_rejected_entity_text(self) -> None:
        swarm = self.board.create_swarm(
            SwarmSpec(
                title="Explicit Refs Test",
                lead_session_id="lead-explicit-refs",
                lead_conversation_id="conv-explicit-refs",
                members=(MemberSpec(name="impl-1", role="worker"),),
            )
        )
        self._continue_after(swarm.id, 39)
        res = self.board.post_message(
            swarm.id,
            MessageDraft(author=COORDINATOR_NAME, text="Don&#39;t", refs=(39,)),
        )
        self.assertEqual(res.message.refs, (39,))
        loaded = self.board.read_messages(
            swarm.id,
            query=ReadQuery(seqs=(res.message.seq,), advance_cursor=False),
        )
        self.assertEqual(len(loaded.messages), 1)
        self.assertEqual(loaded.messages[0].refs, (39,))

    def test_read_messages_keeps_already_stored_refs_unchanged(self) -> None:
        swarm = self.board.create_swarm(
            SwarmSpec(
                title="Stored Refs Test",
                lead_session_id="lead-stored-refs",
                lead_conversation_id="conv-stored-refs",
                members=(MemberSpec(name="impl-1", role="worker"),),
            )
        )
        with closing(sqlite3.connect(self.db_path)) as conn, conn:
            conn.execute(
                "INSERT INTO messages "
                "(swarm_id, seq, author, kind, text, mentions_json, mention_all, refs_json, created_at) "
                "VALUES (?, ?, ?, 'post', ?, '[]', 0, ?, ?)",
                (swarm.id, 1, COORDINATOR_NAME, "Don&#39;t", "[39]", int(self.clock.now)),
            )
            conn.execute(
                "UPDATE swarms SET head_seq = 1, rev = rev + 1, updated_at = ? WHERE id = ?",
                (int(self.clock.now), swarm.id),
            )

        reopened = SwarmBoard(self.db_path, clock=self.clock)
        loaded = reopened.read_messages(
            swarm.id,
            reader=COORDINATOR_NAME,
            query=ReadQuery(advance_cursor=False),
        )
        self.assertEqual(len(loaded.messages), 1)
        self.assertEqual(loaded.messages[0].text, "Don&#39;t")
        self.assertEqual(loaded.messages[0].refs, (39,))

    def test_post_message_mention_routing_and_unread_counts_preserve_paired_fences(self) -> None:
        swarm = self.board.create_swarm(
            SwarmSpec(
                title="Mention Routing Test",
                lead_session_id="lead-mention-routing",
                lead_conversation_id="conv-mention-routing",
                members=(MemberSpec(name="impl-1", role="worker"),),
            )
        )
        cases: tuple[tuple[str, tuple[str, ...], bool, int], ...] = (
            ("```ok```\n@coordinator please review", (COORDINATOR_NAME,), False, 1),
            ("Example: ```js\n@all\n```", (), False, 0),
            ("@coordinator please review", (COORDINATOR_NAME,), False, 1),
        )
        for text, expected_mentions, expected_mention_all, expected_unread_delta in cases:
            with self.subTest(text=text):
                before = self.board.count_unread_mentions(swarm.id, COORDINATOR_NAME)
                res = self.board.post_message(
                    swarm.id,
                    MessageDraft(author="impl-1", text=text),
                )
                after = self.board.count_unread_mentions(swarm.id, COORDINATOR_NAME)
                self.assertEqual(
                    {
                        "mentions": res.message.mentions,
                        "mention_all": res.message.mention_all,
                        "unread_delta": after - before,
                    },
                    {
                        "mentions": expected_mentions,
                        "mention_all": expected_mention_all,
                        "unread_delta": expected_unread_delta,
                    },
                )
                self.assertIs(res.message.mention_all, expected_mention_all)

    def test_post_message_leading_routed_mention_before_fence_stores_outer_seq_ref(self) -> None:
        swarm = self.board.create_swarm(
            SwarmSpec(
                title="Leading Mention Fence Ref Test",
                lead_session_id="lead-leading-mention-fence",
                lead_conversation_id="conv-leading-mention-fence",
                members=(MemberSpec(name="impl-1", role="worker"),),
            )
        )
        self._continue_after(swarm.id, 8)
        res = self.board.post_message(
            swarm.id,
            MessageDraft(
                author=COORDINATOR_NAME,
                text="@impl-1 ```js\n#7\n```\nsee #8",
            ),
        )
        self.assertEqual(res.message.mentions, ("impl-1",))
        self.assertEqual(res.message.refs, (8,))

        loaded = self.board.read_messages(
            swarm.id,
            query=ReadQuery(seqs=(res.message.seq,), advance_cursor=False),
        )
        self.assertEqual(len(loaded.messages), 1)
        self.assertEqual(loaded.messages[0].refs, (8,))

        with closing(sqlite3.connect(self.db_path)) as conn:
            row = conn.execute(
                "SELECT refs_json FROM messages WHERE swarm_id = ? AND seq = ?",
                (swarm.id, res.message.seq),
            ).fetchone()
        self.assertIsNotNone(row)
        assert row is not None
        self.assertEqual(row[0], "[8]")

    def test_post_message_leading_retired_mention_opens_the_same_fence_as_a_live_one(self) -> None:
        swarm = self.board.create_swarm(
            SwarmSpec(
                title="Retired Mention Fence Ref Test",
                lead_session_id="lead-retired-mention-fence",
                lead_conversation_id="conv-retired-mention-fence",
                members=(
                    MemberSpec(name="impl-1", role="worker"),
                    MemberSpec(name="killed-member", role="worker"),
                ),
            )
        )
        self.board.kill_member(swarm.id, "killed-member")
        self._continue_after(swarm.id, 8)

        cases: tuple[tuple[str, str, tuple[str, ...], tuple[str, ...], tuple[int, ...], str], ...] = (
            (
                "retired_plain_fence",
                "@killed-member ```js\n#7\n```\nsee #8",
                (),
                ("killed-member",),
                (8,),
                "[8]",
            ),
            (
                "retired_same_line_snippet_then_fence",
                "@killed-member ```ok```\n```\n#7\n```",
                (),
                ("killed-member",),
                (),
                "[]",
            ),
            (
                "retired_same_line_snippet_then_fence_and_outer_ref",
                "@killed-member ```ok```\n```js\n#7\n```\nsee #8",
                (),
                ("killed-member",),
                (8,),
                "[8]",
            ),
            (
                "retired_prefix_plain_fence",
                "@killed ```js\n#7\n```\nsee #8",
                (),
                ("killed-member",),
                (8,),
                "[8]",
            ),
            (
                "live_recipient_control",
                "@impl-1 ```js\n#7\n```\nsee #8",
                ("impl-1",),
                (),
                (8,),
                "[8]",
            ),
        )

        for label, text, expected_mentions, expected_killed, expected_refs, expected_json in cases:
            with self.subTest(case=label):
                res = self.board.post_message(
                    swarm.id,
                    MessageDraft(author=COORDINATOR_NAME, text=text),
                )
                self.assertEqual(res.message.mentions, expected_mentions)
                self.assertEqual(res.killed_mentions, expected_killed)

                loaded = self.board.read_messages(
                    swarm.id,
                    query=ReadQuery(seqs=(res.message.seq,), advance_cursor=False),
                )
                self.assertEqual(len(loaded.messages), 1)

                with closing(sqlite3.connect(self.db_path)) as conn:
                    row = conn.execute(
                        "SELECT refs_json FROM messages WHERE swarm_id = ? AND seq = ?",
                        (swarm.id, res.message.seq),
                    ).fetchone()
                self.assertIsNotNone(row)
                assert row is not None

                self.assertEqual(
                    {
                        "refs": res.message.refs,
                        "read_refs": loaded.messages[0].refs,
                        "refs_json": row[0],
                    },
                    {
                        "refs": expected_refs,
                        "read_refs": expected_refs,
                        "refs_json": expected_json,
                    },
                )


class TestCheckinRestrictedToLeadChildren(unittest.TestCase):
    """Check-in admits only subagents recorded as started directly by the Swarm's Lead."""

    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-core-", dir="/var/tmp")
        self.db_path = Path(self._tmpdir.name) / "swarm.db"
        self.clock = _FakeClock()
        self.board = SwarmBoard(self.db_path, clock=self.clock)
        self.swarm = self.board.create_swarm(
            SwarmSpec(
                title="Check-in",
                lead_session_id="lead-1",
                lead_conversation_id="conv-1",
                members=(MemberSpec(name="impl-1"), MemberSpec(name="rev-1", role="verifier")),
            )
        )

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def checkin(self, member: str, task: str, session: str | None = None) -> str | None:
        record = self.board.checkin_member(
            self.swarm.id,
            member,
            CheckinRequest(conversation_id="conv-1", subagent_id=task, child_session_id=session),
        )
        return record.subagent_id

    def test_recorded_direct_child_checks_in_to_a_planned_slot(self) -> None:
        recorded = self.board.record_lead_child(
            parent_session_id="lead-1", subagent_id="sa-0-a", child_session_id="child-a"
        )
        self.board.record_member_dispatches(self.swarm.id, (MemberDispatch("impl-1", "sa-0-a"),))
        self.assertEqual(recorded, self.swarm.id)
        self.assertEqual(self.checkin("impl-1", "sa-0-a", "child-a"), "sa-0-a")

    def test_task_never_recorded_is_refused_with_an_actionable_message(self) -> None:
        with self.assertRaises(AuthorizationError) as caught:
            self.checkin("impl-1", "sa-9-unknown")
        self.assertIn("direct", str(caught.exception))
        self.assertIn("Lead", str(caught.exception))
        member = self.board.get_member(self.swarm.id, "impl-1")
        assert member is not None
        self.assertEqual((member.run_state, member.subagent_id), ("planned", None))

    def test_child_of_a_member_is_never_recorded(self) -> None:
        self.board.record_lead_child(
            parent_session_id="lead-1", subagent_id="sa-0-a", child_session_id="child-a"
        )
        self.board.record_member_dispatches(self.swarm.id, (MemberDispatch("impl-1", "sa-0-a"),))
        self.checkin("impl-1", "sa-0-a", "child-a")
        self.assertIsNone(
            self.board.record_lead_child(
                parent_session_id="child-a", subagent_id="sa-0-grandchild", child_session_id="gc"
            )
        )
        with self.assertRaises(AuthorizationError):
            self.checkin("rev-1", "sa-0-grandchild", "gc")

    def test_stopped_slot_can_be_reclaimed_only_by_its_owner(self) -> None:
        for task, session in (("sa-0-a", "child-a"), ("sa-1-b", "child-b")):
            self.board.record_lead_child(
                parent_session_id="lead-1",
                subagent_id=task,
                child_session_id=session,
                marker=(self.swarm.id, "impl-1"),
            )
        self.checkin("impl-1", "sa-0-a", "child-a")
        self.board.finish_member_run("child-a")
        with self.assertRaises(ConflictError) as caught:
            self.checkin("impl-1", "sa-1-b", "child-b")
        self.assertIn("continue", str(caught.exception))
        self.assertEqual(self.checkin("impl-1", "sa-0-a", "child-a"), "sa-0-a")

    def test_record_is_idempotent_and_kept_in_the_existing_tables(self) -> None:
        for _ in range(2):
            self.board.record_lead_child(
                parent_session_id="lead-1", subagent_id="sa-0-a", child_session_id="child-a"
            )
        self.board.record_member_dispatches(self.swarm.id, (MemberDispatch("impl-1", "sa-0-a"),))
        reopened = SwarmBoard(self.db_path, clock=self.clock)
        self.assertEqual(
            reopened.checkin_member(
                self.swarm.id, "impl-1", CheckinRequest(conversation_id="conv-1", subagent_id="sa-0-a")
            ).subagent_id,
            "sa-0-a",
        )
        with closing(sqlite3.connect(self.db_path)) as conn:
            tables = {
                str(r[0])
                for r in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
                )
            }
        self.assertEqual(
            tables,
            {
                "swarms",
                "members",
                "member_runs",
                "messages",
                "cursors",
                "audit_events",
                "thread_events",
                "plan_keys",
                "decisions",
                "decision_images",
                "read_receipts",
                "post_keys",
                "post_pictures",
            },
        )
        records = [
            e for e in self.board.list_audit_events(swarm_id=self.swarm.id) if e.action == "lead_child"
        ]
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0].detail, {"subagent_id": "sa-0-a", "child_session_id": "child-a"})

    def dump(self) -> list[str]:
        with closing(sqlite3.connect(self.db_path)) as conn:
            return list(conn.iterdump())

    def test_first_parent_decides_a_member_child_never_becomes_a_lead_child(self) -> None:
        self.board.record_lead_child(
            parent_session_id="lead-1", subagent_id="sa-0-a", child_session_id="child-a"
        )
        self.assertEqual(
            self.board.record_member_child(
                parent_session_id="child-a",
                subagent_id="sa-0-g",
                parent_subagent_id="sa-0-a",
                child_session_id="g",
            ),
            (self.swarm.id,),
        )
        self.assertIsNone(
            self.board.record_lead_child(
                parent_session_id="lead-1", subagent_id="sa-0-g", child_session_id="g"
            )
        )
        with self.assertRaises(AuthorizationError):
            self.checkin("impl-1", "sa-0-g", "g")
        # A subagent of that subagent is matched by its parent's task id alone.
        self.assertEqual(
            self.board.record_member_child(
                parent_session_id="", subagent_id="sa-0-h", parent_subagent_id="sa-0-g"
            ),
            (self.swarm.id,),
        )
        actions = [
            (e.action, e.detail["subagent_id"])
            for e in self.board.list_audit_events(swarm_id=self.swarm.id, order="asc")
            if e.action in ("lead_child", "member_child")
        ]
        self.assertEqual(
            actions, [("lead_child", "sa-0-a"), ("member_child", "sa-0-g"), ("member_child", "sa-0-h")]
        )

    def test_a_lead_child_is_never_given_a_member_child_row(self) -> None:
        self.board.record_lead_child(
            parent_session_id="lead-1", subagent_id="sa-0-a", child_session_id="child-a"
        )
        self.board.record_lead_child(
            parent_session_id="lead-1", subagent_id="sa-1-b", child_session_id="child-b"
        )
        self.board.record_member_dispatches(self.swarm.id, (MemberDispatch("impl-1", "sa-1-b"),))
        before = self.dump()
        self.board.record_member_child(
            parent_session_id="child-a",
            subagent_id="sa-1-b",
            parent_subagent_id="sa-0-a",
            child_session_id="child-b",
        )
        self.assertEqual(self.dump(), before)
        self.assertEqual(self.checkin("impl-1", "sa-1-b", "child-b"), "sa-1-b")

    def test_a_parent_outside_every_swarm_tree_writes_nothing(self) -> None:
        self.board.record_lead_child(
            parent_session_id="lead-1", subagent_id="sa-0-a", child_session_id="child-a"
        )
        before = self.dump()
        for parent, parent_task in (("elsewhere", "sa-9-x"), ("elsewhere", None), ("lead-1", None)):
            self.assertEqual(
                self.board.record_member_child(
                    parent_session_id=parent, subagent_id="sa-0-z", parent_subagent_id=parent_task
                ),
                (),
            )
        self.assertEqual(self.dump(), before)
        self.board.close_swarm(self.swarm.id)
        before = self.dump()
        self.assertEqual(
            self.board.record_member_child(
                parent_session_id="child-a", subagent_id="sa-0-z", parent_subagent_id="sa-0-a"
            ),
            (),
        )
        self.assertEqual(self.dump(), before)

    def test_record_is_scoped_to_the_swarm_active_when_the_child_started(self) -> None:
        self.board.record_lead_child(
            parent_session_id="lead-1", subagent_id="sa-0-a", child_session_id="child-a"
        )
        self.board.close_swarm(self.swarm.id)
        second = self.board.create_swarm(
            SwarmSpec(
                title="Next",
                lead_session_id="lead-1",
                lead_conversation_id="conv-1",
                members=(MemberSpec(name="impl-1"),),
            )
        )
        with self.assertRaises(AuthorizationError):
            self.board.checkin_member(
                second.id, "impl-1", CheckinRequest(conversation_id="conv-1", subagent_id="sa-0-a")
            )
        self.assertIsNone(
            self.board.record_lead_child(
                parent_session_id="lead-9", subagent_id="sa-0-z", child_session_id="z"
            )
        )


if __name__ == "__main__":
    unittest.main()
