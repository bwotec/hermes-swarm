"""Behavior tests for engine maintenance: brief, Stall-text, and dispatch helpers."""

from __future__ import annotations

import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from typing import Any, cast
from unittest import mock

from swarm_board import register
from swarm_board.core import MEMBER_DISPATCH_ACTION, MemberDispatch, projection
from swarm_board.core.board import (
    SwarmBoard,
    _latest_member_dispatches,
    _latest_member_dispatches_from_events,
)
from swarm_board.core.models import (
    AuditEventRecord,
    AuthorizationError,
    CheckinRequest,
    ConflictError,
    MemberRecord,
    MemberSpec,
    MessageDraft,
    RunBinding,
    SwarmSpec,
    ValidationError,
)
from swarm_board.core.projection import StallInfo, derive_overview, detect_stall, read_snapshot
from swarm_board.hermes.hooks import _continue_hint, _stall_step
from tests.hermes.fake_ctx import FakePluginContext, pre_llm_call_payload, subagent_stop_payload
from tests.hermes.test_cli import CliCase
from tests.hermes.test_decision_tool_552 import fields as decision_fields
from tests.hermes.test_hooks import HookTestCase
from tests.hermes.test_tools import LEAD, LEAD_CONV, AdminTestCase


class TestSlice1BriefStorageAndRoster(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="swarm-board-144-", dir="/var/tmp")
        self._now = 1_700_000_000.0
        self.board = SwarmBoard(Path(self._tmp.name) / "swarm.db", clock=lambda: self._now)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_start_mixed_briefs_sets_seq_mention_first_head_and_rev(self) -> None:
        b1 = "Coordinate with @rev-1 and @impl-1 on parser."
        b2 = "Verify @impl-1 output."
        swarm = self.board.create_swarm(
            SwarmSpec(
                "Mixed Start",
                "l1",
                "c1",
                members=(
                    MemberSpec("impl-1", "worker", brief=b1),
                    MemberSpec("scout-1", "scout", brief=None),
                    MemberSpec("rev-1", "verifier", brief=b2),
                    MemberSpec("docs-1", "worker"),
                ),
            )
        )
        self.assertEqual((swarm.head_seq, swarm.rev), (2, 1))
        by_name = {m.name: m.brief_seq for m in self.board.list_members(swarm.id)}
        self.assertEqual(
            by_name,
            {"coordinator": None, "impl-1": 1, "scout-1": None, "rev-1": 2, "docs-1": None},
        )
        msgs = self.board.read_messages(swarm.id).messages
        self.assertEqual(
            [(m.seq, m.kind, m.author, m.text, m.mentions) for m in msgs],
            [
                (1, "brief", "coordinator", b1, ("impl-1", "rev-1")),
                (2, "brief", "coordinator", b2, ("rev-1", "impl-1")),
            ],
        )

    def test_start_and_enlist_no_brief_fast_path(self) -> None:
        swarm = self.board.create_swarm(
            SwarmSpec(
                "No Briefs",
                "l1",
                "c1",
                members=(MemberSpec("impl-1", "worker", brief=None), MemberSpec("scout-1", "scout")),
            )
        )
        self.assertEqual((swarm.head_seq, swarm.rev), (0, 1))
        self.assertEqual(self.board.read_messages(swarm.id).messages, ())
        self.assertEqual(
            {m.name: m.brief_seq for m in self.board.list_members(swarm.id)},
            {"coordinator": None, "impl-1": None, "scout-1": None},
        )

        self._now += 15.0
        created = self.board.enlist_members(
            swarm.id,
            (MemberSpec("rev-1", "verifier", brief=None), MemberSpec("docs-1", "worker")),
        )
        self.assertEqual([(m.name, m.brief_seq) for m in created], [("rev-1", None), ("docs-1", None)])
        after = self.board.get_swarm(swarm.id)
        assert after is not None
        self.assertEqual((after.head_seq, after.rev, after.updated_at), (0, 2, self._now))
        self.assertEqual(self.board.read_messages(swarm.id).messages, ())

    def test_enlist_from_zero_head_and_existing_head_continuation(self) -> None:
        swarm = self.board.create_swarm(
            SwarmSpec("Continue", "l1", "c1", members=(MemberSpec("impl-1", "worker"),))
        )
        self.assertEqual((swarm.head_seq, swarm.rev), (0, 1))

        self._now += 10.0
        wave2 = self.board.enlist_members(
            swarm.id,
            (
                MemberSpec("impl-2", "worker", brief="Ask @impl-1 about edge cases."),
                MemberSpec("scout-1", "scout", brief=None),
                MemberSpec("rev-1", "verifier", brief="Check @impl-2 and @rev-1."),
            ),
        )
        self.assertEqual(
            [(m.name, m.brief_seq) for m in wave2],
            [("impl-2", 1), ("scout-1", None), ("rev-1", 2)],
        )
        after_w2 = self.board.get_swarm(swarm.id)
        assert after_w2 is not None
        self.assertEqual((after_w2.head_seq, after_w2.rev), (2, 2))

        self._now += 10.0
        posted = self.board.post_message(
            swarm.id, MessageDraft(author="coordinator", text="Mid-swarm note for @impl-2.")
        )
        self.assertEqual(posted.message.seq, 3)

        self._now += 10.0
        wave3 = self.board.enlist_members(
            swarm.id,
            (
                MemberSpec("docs-1", "worker"),
                MemberSpec("qa-1", "verifier", brief="Smoke test @impl-2 and @rev-1."),
            ),
        )
        self.assertEqual([(m.name, m.brief_seq) for m in wave3], [("docs-1", None), ("qa-1", 4)])
        after_w3 = self.board.get_swarm(swarm.id)
        assert after_w3 is not None
        self.assertEqual((after_w3.head_seq, after_w3.rev), (4, 4))

        msgs = self.board.read_messages(swarm.id).messages
        self.assertEqual(
            [(m.seq, m.kind, m.mentions) for m in msgs],
            [
                (1, "brief", ("impl-2", "impl-1")),
                (2, "brief", ("rev-1", "impl-2")),
                (3, "post", ("impl-2",)),
                (4, "brief", ("qa-1", "impl-2", "rev-1")),
            ],
        )

    def test_failed_writes_and_invalid_briefs_roll_back_cleanly(self) -> None:
        with self.assertRaises(ValidationError):
            self.board.create_swarm(
                SwarmSpec(
                    "Bad Start",
                    "l1",
                    "c1",
                    members=(
                        MemberSpec("impl-1", "worker", brief="Valid brief."),
                        MemberSpec("impl-2", "worker", brief="   "),
                    ),
                )
            )
        self.assertEqual(self.board.list_swarms(), ())

        plan: dict[str, Any] = {
            "goal": "Ship",
            "threads": [{"title": "Build", "tasks": [{"title": "Parser", "owner": "impl-1"}]}],
        }
        swarm = self.board.create_swarm(
            SwarmSpec("Atomic", "l1", "c1", plan=plan, members=(MemberSpec("impl-1", "worker"),))
        )
        before_members = self.board.list_members(swarm.id)
        before_msgs = self.board.read_messages(swarm.id).messages

        with self.assertRaises(ValidationError):
            self.board.enlist_members(
                swarm.id,
                (
                    MemberSpec("impl-2", "worker", brief="Valid brief.", thread="Build"),
                    MemberSpec("impl-3", "worker", brief="x" * 4097, thread="Build"),
                ),
            )
        after_invalid = self.board.get_swarm(swarm.id)
        assert after_invalid is not None
        self.assertEqual((after_invalid.head_seq, after_invalid.rev), (0, 1))
        self.assertEqual(self.board.list_members(swarm.id), before_members)
        self.assertEqual(self.board.read_messages(swarm.id).messages, before_msgs)

        # Post-brief transaction failure: brief inserts happen before thread task placement conflicts.
        with self.assertRaises(ValidationError):
            self.board.enlist_members(
                swarm.id,
                (MemberSpec("impl-2", "worker", brief="Own parser.", thread="Build", task="Parser"),),
            )
        after_conflict = self.board.get_swarm(swarm.id)
        assert after_conflict is not None
        self.assertEqual((after_conflict.head_seq, after_conflict.rev), (0, 1))
        self.assertEqual(self.board.list_members(swarm.id), before_members)
        self.assertEqual(self.board.read_messages(swarm.id).messages, before_msgs)


class TestSlice1AdminWarnings(AdminTestCase):
    def test_start_warning_order_places_delegation_before_ownerless(self) -> None:
        self.ctx.set_delegation(independent_completions=False)
        plan: dict[str, Any] = {
            "goal": "Ship",
            "threads": [
                {"title": "Build", "tasks": [{"title": "Parser", "owner": "impl-1"}]},
                {"title": "Docs", "tasks": [{"title": "README"}]},
            ],
        }
        started = self.start(
            [
                {"name": "scout-1", "role": "scout", "brief": None},
                {"name": "rev-1", "role": "verifier", "brief": "Review @impl-1."},
                {"name": "impl-1", "role": "worker"},
            ],
            plan=plan,
        )
        self.assertTrue(started.get("ok"), started)
        warnings = started["warnings"]
        self.assertEqual(len(warnings), 2, warnings)
        self.assertIn("independent_completions", warnings[0])
        self.assertEqual(warnings[1], "Plan tasks without an owner: Docs/README")
        envs = {e["member"]: e for e in started["brief_envelopes"]}
        self.assertEqual(
            (envs["scout-1"]["brief_seq"], envs["rev-1"]["brief_seq"], envs["impl-1"]["brief_seq"]),
            (None, 1, None),
        )

    def test_start_resolves_named_wave_for_brief_envelopes(self) -> None:
        self.ctx.set_delegation(independent_completions=True)
        started = self.start(
            [
                {"option": "code", "brief": "Own parser.py."},
                {"name": "coder-1"},
                {"role": "verifier", "option": "review"},
            ]
        )
        self.assertTrue(started.get("ok"), started)
        self.assertEqual([m["name"] for m in started["members"]], ["coder-2", "coder-1", "reviewer-1"])
        self.assertEqual(
            [(e["member"], e["brief_seq"]) for e in started["brief_envelopes"]],
            [("coder-2", 1), ("coder-1", None), ("reviewer-1", None)],
        )

    def test_enlist_warning_order_places_writers_before_ownerless_on_threaded_plan(self) -> None:
        self.ctx.set_delegation(independent_completions=True)
        plan: dict[str, Any] = {
            "goal": "Ship",
            "threads": [
                {"title": "Build", "tasks": [{"title": "Parser", "owner": "impl-1"}]},
                {"title": "Docs", "tasks": [{"title": "README"}]},
            ],
        }
        started = self.start([{"name": "impl-1", "role": "worker", "brief": "Own parser."}], plan=plan)
        self.assertTrue(started.get("ok"), started)

        enlisted = self.admin(
            {
                "action": "enlist",
                "members": [
                    {"name": "impl-2", "role": "worker", "thread": "Build"},
                    {"name": "rev-1", "role": "verifier", "brief": "Review @impl-1.", "thread": "Build"},
                    {"name": "scout-1", "role": "scout", "brief": None},
                ],
            }
        )
        self.assertTrue(enlisted.get("ok"), enlisted)
        warnings = enlisted["warnings"]
        self.assertEqual(len(warnings), 2, warnings)
        self.assertIn("worktree_isolation", warnings[0])
        self.assertEqual(warnings[1], "Plan tasks without an owner: Docs/README")

    def test_enlist_warning_order_places_writers_before_no_thread_on_legacy_plan(self) -> None:
        self.ctx.set_delegation(independent_completions=True)
        started = self.start(
            [{"name": "impl-1", "role": "worker", "brief": "Own parser."}],
            plan={"goal": "G"},
        )
        self.assertTrue(started.get("ok"), started)

        enlisted = self.admin(
            {
                "action": "enlist",
                "members": [
                    {"name": "impl-2", "role": "worker"},
                    {"name": "rev-1", "role": "verifier", "brief": "Review @impl-1."},
                    {"name": "scout-1", "role": "scout", "brief": None},
                ],
            }
        )
        self.assertTrue(enlisted.get("ok"), enlisted)
        warnings = enlisted["warnings"]
        self.assertEqual(len(warnings), 2, warnings)
        self.assertIn("worktree_isolation", warnings[0])
        self.assertTrue(warnings[1].startswith("In no Plan thread: @impl-2, @rev-1, @scout-1."), warnings[1])

    def test_admin_enlist_invalid_brief_rolls_back_without_changing_board(self) -> None:
        self.ctx.set_delegation(independent_completions=True)
        started = self.start([{"name": "impl-1", "role": "worker", "brief": "Own parser."}])
        self.assertTrue(started.get("ok"), started)
        res = self.admin(
            {
                "action": "enlist",
                "members": [
                    {"name": "impl-2", "role": "worker", "brief": "Valid brief."},
                    {"name": "rev-1", "role": "verifier", "brief": "   "},
                ],
            }
        )
        self.assertEqual(res.get("error"), "validation_error", res)
        status = self.admin({"action": "status"})
        self.assertEqual(
            {m["name"] for m in status["roster"]},
            {"coordinator", "impl-1"},
        )
        read = self.ctx.call_as_lead("swarm_read", {}, session_id=LEAD, conversation_id=LEAD_CONV)
        self.assertEqual([(m["seq"], m["text"]) for m in read["messages"]], [(1, "Own parser.")])


class TestSlice2ContinueHintSignature(unittest.TestCase):
    @staticmethod
    def _member(subagent_id: str | None) -> MemberRecord:
        return MemberRecord(
            swarm_id="sw_144",
            name="impl-1",
            role="worker",
            option_hint=None,
            workspace_policy="inherit",
            owned_paths=(),
            brief_seq=None,
            run_state="stopped",
            subagent_id=subagent_id,
            child_session_id="cs-impl-1" if subagent_id else None,
            killed_at=None,
            created_at=1_700_000_000,
            updated_at=1_700_000_000,
        )

    def test_continue_hint_requires_handoff_seq_argument(self) -> None:
        bound = self._member("sa-0-impl")
        unbound = self._member(None)
        with self.assertRaises(TypeError):
            cast(Any, _continue_hint)(bound)
        self.assertEqual(
            _continue_hint(bound, None),
            '@impl-1: delegate_task(action="continue", subagent_id="sa-0-impl", '
            'message="<next instruction>")',
        )
        self.assertEqual(
            _continue_hint(bound, 5),
            '@impl-1 #5: delegate_task(action="continue", subagent_id="sa-0-impl", '
            'message="<next instruction>")',
        )
        self.assertEqual(_continue_hint(unbound, None), "@impl-1")
        self.assertEqual(_continue_hint(unbound, 5), "@impl-1 #5")


class TestSlice2StallSurfaces(CliCase):
    def _slash_both(self, title: str) -> tuple[str, str]:
        session_id = f"lead-{title}"
        primary = str(self.ctx.run_command("swarm-board", "status", session_id=session_id))
        fallback_ctx = FakePluginContext(
            db_path=self.db_path,
            config={"timezone": "UTC"},
            builtin_commands=frozenset({"swarm-board"}),
        )
        fallback_ctx.clock.now = self.ctx.clock.now
        register(fallback_ctx)
        self.assertEqual(set(fallback_ctx.commands), {"swarmboard"})
        fallback = str(fallback_ctx.run_command("swarmboard", "status", session_id=session_id))
        self.assertEqual(fallback, primary)
        return primary, fallback

    def test_stall_surfaces_healthy(self) -> None:
        sid = self.seed_swarm("Healthy144", ("impl-1",))
        self.start(sid, "impl-1")
        show_out = self.cli("show", sid).out
        self.assertIn("Stall: not stalled (idle 0s, threshold 600s)", show_out.splitlines())
        self.assertNotIn("needs you:", show_out)
        self.assertNotIn("Attention:", show_out)
        for status_out in self._slash_both("Healthy144"):
            self.assertIn("Stall: no (idle 0s, threshold 10 min)", status_out.splitlines())
            self.assertNotIn("reason ", status_out)
            self.assertNotIn("needs you ", status_out)

    def test_stall_surfaces_stalled_with_evidence_and_needs_you(self) -> None:
        sid = self.seed_swarm("Handoff144", ("impl-1", "impl-2"))
        self.start(sid, "impl-1")
        self.board().finish_member_run("cs-impl-1")
        handoff = self.post(sid, "coordinator", "@impl-1 finish the route")
        self.start(sid, "impl-2")
        question = self.post(sid, "impl-2", "@impl-1 which status code?")
        self.board().finish_member_run("cs-impl-2")
        self.ctx.clock.advance(10 * 60)

        show_lines = self.cli("show", sid).out.splitlines()
        self.assertIn("Stall: STALLED (stopped_with_handoff): idle 600s, threshold 600s", show_lines)
        self.assertIn(f"  next: coordinator  evidence: #{handoff}  needs you: yes", show_lines)
        self.assertIn(f"  @impl-1  stopped_with_handoff  #{handoff}  next: coordinator", show_lines)
        self.assertIn(f"  @impl-2  unanswered_question  #{question}  next: impl-1", show_lines)

        for status_out in self._slash_both("Handoff144"):
            lines = status_out.splitlines()
            self.assertIn(
                "Stall: STALLED (idle 600s, threshold 10 min)"
                f"  reason stopped_with_handoff  evidence #{handoff}  next coordinator  needs you yes",
                lines,
            )
            self.assertIn(
                "  @impl-1  worker  stopped  stopped_with_unread_mentions  unread 2"
                f"  reason stopped_with_handoff  evidence #{handoff}  next coordinator",
                lines,
            )
            self.assertIn(
                "  @impl-2  worker  stopped  unanswered_question  unread 0"
                f"  reason unanswered_question  evidence #{question}  next impl-1",
                lines,
            )

    def test_stall_surfaces_run_unconfirmed_without_evidence_and_needs_you_false(self) -> None:
        sid = self.seed_swarm("Unconf144", ("impl-1",))
        self.start(sid, "impl-1")
        self.ctx.clock.advance(30 * 60)

        show_lines = self.cli("show", sid).out.splitlines()
        self.assertIn("Stall: STALLED (run_unconfirmed): idle 1800s, threshold 600s", show_lines)
        self.assertIn("  next: coordinator  evidence: -  needs you: no", show_lines)
        self.assertIn("  @impl-1  run_unconfirmed  -  next: coordinator", show_lines)

        for status_out in self._slash_both("Unconf144"):
            lines = status_out.splitlines()
            self.assertIn(
                "Stall: STALLED (idle 1800s, threshold 10 min)"
                "  reason run_unconfirmed  evidence -  next coordinator  needs you no",
                lines,
            )
            self.assertIn(
                "  @impl-1  worker  running  run_unconfirmed  unread 0"
                "  reason run_unconfirmed  evidence -  next coordinator",
                lines,
            )

    def test_stall_surfaces_idle_without_evidence_and_needs_you_true(self) -> None:
        sid = self.seed_swarm("Idle144", ("impl-1",))
        self.ctx.clock.advance(10 * 60)

        show_out = self.cli("show", sid).out
        show_lines = show_out.splitlines()
        self.assertIn("Stall: STALLED (no_activity): idle 600s, threshold 600s", show_lines)
        self.assertIn("  next: coordinator  evidence: -  needs you: yes", show_lines)
        self.assertNotIn("Attention:", show_out)

        for status_out in self._slash_both("Idle144"):
            self.assertIn(
                "Stall: STALLED (idle 600s, threshold 10 min)"
                "  reason no_activity  evidence -  next coordinator  needs you yes",
                status_out.splitlines(),
            )

    def test_stall_surfaces_awaiting_decision_operator(self) -> None:
        sid = self.seed_swarm("Decision144", ("impl-1",))
        self.board().ask_decision(sid, decision_fields())
        self.ctx.clock.advance(10 * 60)

        show_out = self.cli("show", sid).out
        show_lines = show_out.splitlines()
        self.assertIn("Stall: STALLED (awaiting_decision): idle 600s, threshold 600s", show_lines)
        self.assertIn("  next: operator  evidence: -  needs you: no", show_lines)
        self.assertNotIn("Attention:", show_out)

        for status_out in self._slash_both("Decision144"):
            self.assertIn(
                "Stall: STALLED (idle 600s, threshold 10 min)"
                "  reason awaiting_decision  evidence -  next operator  needs you no",
                status_out.splitlines(),
            )


class TestSlice2DetectStall(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="swarm-board-144-", dir="/var/tmp")
        self._now = 1_700_000_000.0
        self.board = SwarmBoard(Path(self._tmp.name) / "swarm.db", clock=lambda: self._now)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _snapshot(self, swarm_id: str) -> Any:
        snap = read_snapshot(self.board.db, swarm_id)
        assert snap is not None
        return snap

    def test_healthy_defaults_and_skips_stall_cause(self) -> None:
        swarm = self.board.create_swarm(
            SwarmSpec("HealthyCore", "l1", "c1", members=(MemberSpec("impl-1", "worker"),))
        )
        self._now += 600.0
        self.board.record_lead_turn(
            swarm.id,
            lead_session_id="l1",
            observed_activity_at=int(swarm.created_at),
            threshold_seconds=600,
            cause=("no_activity", None, "coordinator"),
        )
        self._now += 5.0
        self.board.bind_member_run(
            swarm.id, "impl-1", RunBinding(subagent_id="sa-1", child_session_id="cs-1")
        )
        snap = self._snapshot(swarm.id)
        with mock.patch.object(
            projection, "_stall_cause", side_effect=AssertionError("cause evaluated while healthy")
        ):
            info = detect_stall(snap, now=int(self._now))

        self.assertEqual(
            info,
            StallInfo(
                stalled=False,
                reason=None,
                idle_seconds=605,
                threshold_seconds=600,
                last_activity_at=snap.last_activity_at,
                evidence_seq=None,
                next_actor=None,
                needs_you=False,
                lead_told=False,
                lead_turn_at=snap.lead_turn_at,
            ),
        )
        self.assertIsNotNone(info.lead_turn_at)

    def test_an_open_run_of_a_killed_member_leaves_needs_you_true(self) -> None:
        swarm = self.board.create_swarm(
            SwarmSpec(
                "OpenRun",
                "l1",
                "c1",
                members=(MemberSpec("impl-1", "worker"), MemberSpec("impl-2", "worker")),
            )
        )
        self.board.bind_member_run(
            swarm.id, "impl-1", RunBinding(subagent_id="sa-1", child_session_id="cs-1")
        )
        self.board.finish_member_run("cs-1")
        handoff = self.board.post_message(
            swarm.id, MessageDraft(author="coordinator", text="@impl-1 continue")
        ).message.seq
        self.board.bind_member_run(
            swarm.id, "impl-2", RunBinding(subagent_id="sa-2", child_session_id="cs-2")
        )
        self.board.kill_member(swarm.id, "impl-2")
        self._now += 600.0

        info = detect_stall(self._snapshot(swarm.id), now=int(self._now))
        self.assertTrue(info.stalled)
        self.assertEqual(
            (info.reason, info.evidence_seq, info.next_actor),
            ("stopped_with_handoff", handoff, "coordinator"),
        )
        self.assertTrue(info.needs_you)
        self.assertFalse(info.lead_told)

    def test_stalled_awaiting_decision_fallback(self) -> None:
        swarm = self.board.create_swarm(
            SwarmSpec("DecisionCore", "l1", "c1", members=(MemberSpec("impl-1", "worker"),))
        )
        self.board.ask_decision(swarm.id, decision_fields())
        self._now += 600.0
        snap = self._snapshot(swarm.id)
        info = detect_stall(snap, now=int(self._now))
        self.assertEqual(
            info,
            StallInfo(
                stalled=True,
                reason="awaiting_decision",
                idle_seconds=600,
                threshold_seconds=600,
                last_activity_at=snap.last_activity_at,
                evidence_seq=None,
                next_actor="operator",
                needs_you=False,
                lead_told=False,
                lead_turn_at=None,
            ),
        )


class TestSlice3UnreachableHasToAnswer(HookTestCase):
    def _start_named(self, *names: str) -> str:
        res = self.ctx.call_as_lead(
            "swarm_admin",
            {"action": "start", "title": "Slice3", "members": [{"name": n, "role": "scout"} for n in names]},
            session_id=LEAD,
            conversation_id=LEAD_CONV,
        )
        self.assertTrue(res["ok"], res)
        return str(res["swarm_id"])

    def _start_member(self, sid: str, member: str, task: str, session: str) -> None:
        self.spawn(task, session, goal=f"[swarm:{sid} member:{member}] Do the slice.")

    def _stop(self, session: str) -> None:
        self.ctx.fire(
            "subagent_stop", **subagent_stop_payload(parent_session_id=LEAD, child_session_id=session)
        )

    def _summary(self) -> str | None:
        (res,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
        if res is None:
            return None
        self.assertIsInstance(res, dict, res)
        return str(res["context"])

    def test_real_transitions_never_produce_has_to_answer_question_step(self) -> None:
        sid = self._start_named("impl-1", "rev-1")
        self._start_member(sid, "impl-1", "sa-0-impl", "cs-impl")
        q_seq = int(self.post("@rev-1 ready to review?", "sa-0-impl", "cs-impl")["seq"])
        self._stop("cs-impl")

        # 1. Running target suppresses Stall completely.
        self._start_member(sid, "rev-1", "sa-1-rev", "cs-rev")
        snap = read_snapshot(self.core().db, sid)
        assert snap is not None
        self.assertFalse(detect_stall(snap, now=int(self.ctx.clock())).stalled)
        self.assertIsNone(self._summary())

        # 2. Unconfirmed open target (30 min silent) outranks unanswered_question.
        self.ctx.clock.advance(30 * 60)
        snap = read_snapshot(self.core().db, sid)
        assert snap is not None
        unconf_stall = detect_stall(snap, now=int(self.ctx.clock()))
        self.assertTrue(unconf_stall.stalled)
        self.assertEqual(unconf_stall.reason, "run_unconfirmed")
        unconf_summary = self._summary()
        assert unconf_summary is not None
        self.assertIn("- Why: run_unconfirmed;", unconf_summary)
        self.assertNotIn("has to answer", unconf_summary)

        # 3. Killed target is filtered out of waiting_on, falling back to coordinator.
        self._stop("cs-rev")
        killed = self.ctx.call_as_lead(
            "swarm_admin", {"action": "kill", "member": "rev-1"}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertTrue(killed["ok"], killed)
        self.ctx.clock.advance(10 * 60)
        snap = read_snapshot(self.core().db, sid)
        assert snap is not None
        killed_stall = detect_stall(snap, now=int(self.ctx.clock()))
        self.assertEqual(
            (killed_stall.stalled, killed_stall.reason, killed_stall.evidence_seq, killed_stall.next_actor),
            (True, "unanswered_question", q_seq, "coordinator"),
        )
        killed_summary = self._summary()
        assert killed_summary is not None
        self.assertIn(f"- Why: unanswered_question #{q_seq}; next: answer it on the Board.", killed_summary)
        self.assertNotIn("has to answer", killed_summary)

        # 4. Direct @coordinator unanswered question yields "answer it on the Board".
        self._start_member(sid, "impl-1", "sa-2-impl", "cs-impl-2")
        coord_q = int(self.post("@coordinator should we ship?", "sa-2-impl", "cs-impl-2")["seq"])
        self._stop("cs-impl-2")
        self.ctx.clock.advance(10 * 60)
        coord_summary = self._summary()
        assert coord_summary is not None
        self.assertIn(
            f"- Why: unanswered_question #{coord_q}; next: answer it on the Board.",
            coord_summary,
        )

    def test_stall_step_drops_open_run_has_to_answer_arm(self) -> None:
        sid = self._start_named("impl-1", "rev-1")
        self._start_member(sid, "rev-1", "sa-1-rev", "cs-rev")
        snap = read_snapshot(self.core().db, sid)
        assert snap is not None
        overview = derive_overview(snap, now=int(self.ctx.clock()), stall_minutes=10)
        synthetic_stall = StallInfo(
            stalled=True,
            reason="unanswered_question",
            idle_seconds=600,
            threshold_seconds=600,
            last_activity_at=snap.last_activity_at,
            evidence_seq=1,
            next_actor="rev-1",
            needs_you=False,
        )
        self.assertEqual(
            _stall_step(snap, overview, synthetic_stall, None),
            "dispatch or resume @rev-1 first so it can answer",
        )
        coord_stall = StallInfo(
            stalled=True,
            reason="unanswered_question",
            idle_seconds=600,
            threshold_seconds=600,
            last_activity_at=snap.last_activity_at,
            evidence_seq=1,
            next_actor="coordinator",
            needs_you=True,
        )
        self.assertEqual(_stall_step(snap, overview, coord_stall, None), "answer it on the Board")
        none_actor_stall = StallInfo(
            stalled=True,
            reason="unanswered_question",
            idle_seconds=600,
            threshold_seconds=600,
            last_activity_at=snap.last_activity_at,
            evidence_seq=1,
            next_actor=None,
            needs_you=False,
        )
        self.assertEqual(_stall_step(snap, overview, none_actor_stall, None), "answer it on the Board")


class TestSlice4DispatchAndBindCheckin(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="swarm-board-144-", dir="/var/tmp")
        self._now = 1_700_000_000.0
        self.db_path = Path(self._tmp.name) / "swarm.db"
        self.board = SwarmBoard(self.db_path, clock=lambda: self._now)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_both_dispatch_sources_fold_ascending_skip_invalid_and_match(self) -> None:
        swarm_a = self.board.create_swarm(
            SwarmSpec(
                "DispatchA",
                "lead-a",
                "conv-a",
                members=(
                    MemberSpec("impl-1", "worker"),
                    MemberSpec("impl-2", "worker"),
                    MemberSpec("impl-3", "worker"),
                ),
            )
        )
        swarm_b = self.board.create_swarm(
            SwarmSpec("DispatchB", "lead-b", "conv-b", members=(MemberSpec("impl-1", "worker"),))
        )
        self.board.record_member_dispatches(
            swarm_a.id,
            (
                MemberDispatch("impl-1", "sa-old", "del-1", "code"),
                MemberDispatch("impl-2", "sa-2", "del-2a", "code"),
                MemberDispatch("impl-3", "sa-3", "del-3", "qa"),
            ),
        )
        self.board.record_member_dispatches(
            swarm_a.id,
            (
                MemberDispatch("impl-1", "sa-new", "del-2", "review"),
                MemberDispatch("impl-2", None),
            ),
        )
        self.board.record_member_dispatches(
            swarm_b.id,
            (MemberDispatch("impl-1", "sa-other-swarm", "del-b", "code"),),
        )

        # Inject non-dispatch action, malformed dict details, and non-dict JSON details into swarm_a.
        with closing(sqlite3.connect(self.db_path)) as conn:
            conn.row_factory = sqlite3.Row
            raw_rows = (
                (
                    swarm_a.id,
                    int(self._now),
                    "coordinator",
                    "other_action",
                    '{"member":"impl-1","subagent_id":"sa-wrong-action"}',
                ),
                (swarm_a.id, int(self._now), "coordinator", MEMBER_DISPATCH_ACTION, "{}"),
                (swarm_a.id, int(self._now), "coordinator", MEMBER_DISPATCH_ACTION, '{"member":""}'),
                (swarm_a.id, int(self._now), "coordinator", MEMBER_DISPATCH_ACTION, '{"member":123}'),
                (swarm_a.id, int(self._now), "coordinator", MEMBER_DISPATCH_ACTION, "[]"),
                (swarm_a.id, int(self._now), "coordinator", MEMBER_DISPATCH_ACTION, "null"),
                (swarm_a.id, int(self._now), "coordinator", MEMBER_DISPATCH_ACTION, '"bad"'),
            )
            conn.executemany(
                "INSERT INTO audit_events (swarm_id, at, actor, action, detail_redacted_json) "
                "VALUES (?, ?, ?, ?, ?)",
                raw_rows,
            )
            conn.commit()
            from_db = _latest_member_dispatches(conn, swarm_a.id)

        want = {
            "impl-1": MemberDispatch("impl-1", "sa-new", "del-2", "review"),
            "impl-2": MemberDispatch("impl-2", None, None, None),
            "impl-3": MemberDispatch("impl-3", "sa-3", "del-3", "qa"),
        }
        self.assertEqual(from_db, want)

        events = [
            AuditEventRecord(
                1,
                swarm_a.id,
                int(self._now),
                "coordinator",
                MEMBER_DISPATCH_ACTION,
                {"member": "impl-1", "subagent_id": "sa-old", "delegation_id": "del-1", "option": "code"},
            ),
            AuditEventRecord(
                2,
                swarm_a.id,
                int(self._now),
                "coordinator",
                MEMBER_DISPATCH_ACTION,
                {"member": "impl-2", "subagent_id": "sa-2", "delegation_id": "del-2a", "option": "code"},
            ),
            AuditEventRecord(
                3,
                swarm_a.id,
                int(self._now),
                "coordinator",
                MEMBER_DISPATCH_ACTION,
                {"member": "impl-3", "subagent_id": "sa-3", "delegation_id": "del-3", "option": "qa"},
            ),
            AuditEventRecord(
                4,
                swarm_a.id,
                int(self._now),
                "coordinator",
                MEMBER_DISPATCH_ACTION,
                {"member": "impl-1", "subagent_id": "sa-new", "delegation_id": "del-2", "option": "review"},
            ),
            AuditEventRecord(
                5,
                swarm_a.id,
                int(self._now),
                "coordinator",
                MEMBER_DISPATCH_ACTION,
                {"member": "impl-2", "subagent_id": None},
            ),
            AuditEventRecord(
                6,
                swarm_a.id,
                int(self._now),
                "coordinator",
                "other_action",
                {"member": "impl-1", "subagent_id": "sa-wrong-action"},
            ),
            AuditEventRecord(7, swarm_a.id, int(self._now), "coordinator", MEMBER_DISPATCH_ACTION, {}),
            AuditEventRecord(
                8, swarm_a.id, int(self._now), "coordinator", MEMBER_DISPATCH_ACTION, {"member": ""}
            ),
            AuditEventRecord(
                9, swarm_a.id, int(self._now), "coordinator", MEMBER_DISPATCH_ACTION, {"member": 123}
            ),
        ]
        from_events = _latest_member_dispatches_from_events(events)
        self.assertEqual(from_events, want)
        self.assertEqual(from_events, from_db)

        snap_db = read_snapshot(self.board.db, swarm_a.id, include_audit=False)
        snap_audit = read_snapshot(self.board.db, swarm_a.id, include_audit=True)
        assert snap_db is not None and snap_audit is not None
        expected_states = {"coordinator": None, "impl-1": "sent", "impl-2": "missing", "impl-3": "sent"}
        self.assertEqual({k: v.dispatch for k, v in snap_db.facts.items()}, expected_states)
        self.assertEqual({k: v.dispatch for k, v in snap_audit.facts.items()}, expected_states)

    def test_bind_member_run_first_bind_vs_rebind_and_rival_subagent(self) -> None:
        swarm = self.board.create_swarm(
            SwarmSpec(
                "BindRules",
                "lead-1",
                "conv-1",
                members=(MemberSpec("impl-1", "worker"), MemberSpec("impl-2", "worker")),
            )
        )
        self.board.record_member_dispatches(swarm.id, (MemberDispatch("impl-1", "sa-1", "del-1"),))

        # Unbound slot rejects foreign subagent.
        with self.assertRaises(AuthorizationError) as foreign_err:
            self.board.bind_member_run(swarm.id, "impl-1", RunBinding("sa-other", "cs-other"))
        self.assertIn("dispatched to another subagent", str(foreign_err.exception))
        still_planned = self.board.get_member(swarm.id, "impl-1")
        assert still_planned is not None
        self.assertEqual((still_planned.run_state, still_planned.subagent_id), ("planned", None))

        # Matching subagent binds cleanly and inherits delegation_id.
        first_run = self.board.bind_member_run(swarm.id, "impl-1", RunBinding("sa-1", "cs-1"))
        self.assertEqual((first_run.subagent_id, first_run.delegation_id), ("sa-1", "del-1"))

        # Live slot refuses rival subagent binding.
        with self.assertRaises(ConflictError) as rival_err:
            self.board.bind_member_run(swarm.id, "impl-1", RunBinding("sa-rival", "cs-rival"))
        self.assertIn("already running under subagent 'sa-1'", str(rival_err.exception))

        # Stopped slot with prior subagent_id rebinds cleanly even though latest dispatch still names sa-1.
        self.board.finish_member_run("cs-1")
        rebound = self.board.bind_member_run(swarm.id, "impl-1", RunBinding("sa-rebind", "cs-rebind"))
        self.assertEqual((rebound.subagent_id, rebound.child_session_id), ("sa-rebind", "cs-rebind"))
        after = self.board.get_member(swarm.id, "impl-1")
        assert after is not None
        self.assertEqual((after.run_state, after.subagent_id), ("running", "sa-rebind"))

    def test_checkin_member_foreign_dispatch_refusals_stopped_slot_and_valid_bind(self) -> None:
        swarm = self.board.create_swarm(
            SwarmSpec(
                "CheckinRules",
                "lead-1",
                "conv-1",
                members=(MemberSpec("impl-1", "worker"), MemberSpec("impl-2", "worker")),
            )
        )
        self.board.record_member_dispatches(
            swarm.id,
            (MemberDispatch("impl-1", "sa-1"), MemberDispatch("impl-2", "sa-2")),
        )
        for sa_id, cs_id in (("sa-1", "cs-1"), ("sa-2", "cs-2"), ("sa-free", "cs-free")):
            self.board.record_lead_child(
                parent_session_id="lead-1",
                subagent_id=sa_id,
                child_session_id=cs_id,
            )

        # Direct child dispatched to another Member gets assigned-slot refusal hint.
        with self.assertRaises(AuthorizationError) as assigned_err:
            self.board.checkin_member(swarm.id, "impl-1", CheckinRequest("conv-1", "sa-2", "cs-2"))
        self.assertIn(
            f'swarm_read(action="checkin", swarm_id="{swarm.id}", member="impl-2")',
            str(assigned_err.exception),
        )

        # Direct child with no assigned slot gets fallback refusal.
        with self.assertRaises(AuthorizationError) as fallback_err:
            self.board.checkin_member(swarm.id, "impl-1", CheckinRequest("conv-1", "sa-free", "cs-free"))
        self.assertEqual(
            str(fallback_err.exception),
            "Member 'impl-1' was dispatched to another subagent; report this refusal in your final answer.",
        )

        # Valid dispatched child checks in and binds cleanly.
        bound = self.board.checkin_member(swarm.id, "impl-1", CheckinRequest("conv-1", "sa-1", "cs-1"))
        self.assertEqual(
            (bound.run_state, bound.subagent_id, bound.child_session_id),
            ("running", "sa-1", "cs-1"),
        )

        # Stopped slot with recorded dispatch still refuses Check-in by a different direct child.
        self.board.finish_member_run("cs-1")
        with self.assertRaises(AuthorizationError) as stopped_free_err:
            self.board.checkin_member(swarm.id, "impl-1", CheckinRequest("conv-1", "sa-free", "cs-free"))
        self.assertIn("report this refusal in your final answer.", str(stopped_free_err.exception))
        with self.assertRaises(AuthorizationError) as stopped_assigned_err:
            self.board.checkin_member(swarm.id, "impl-1", CheckinRequest("conv-1", "sa-2", "cs-2"))
        self.assertIn('member="impl-2"', str(stopped_assigned_err.exception))


if __name__ == "__main__":
    unittest.main()
