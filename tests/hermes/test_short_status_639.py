"""A short status by default, with the full one a call away, and the seats of a Swarm."""

from __future__ import annotations

import json
import random
import re
import shutil
import tempfile
import unittest
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any
from unittest import mock

from swarm_board import register
from swarm_board.core import MemberSpec, MessageDraft, ReadQuery, RunBinding, SwarmBoard, SwarmSpec
from swarm_board.core.board import RunModelReport, SettledRoute
from swarm_board.core.decisions import AnswerItem, CheckItem, ContextItem
from tests.hermes.fake_ctx import FakeClock, FakePluginContext, subagent_stop_payload
from tests.hermes.test_decision_tool_552 import fields
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase

NOTE = "Keep the old name for one release, and say so in the notes. "
LIVE = 8
RETIRED = 129
# Every key that the answer of `swarm_admin(action="status")` had before it had two forms.
OLD_KEYS = {"swarm", "roster", "runs_total", "idle_seconds", "stall_minutes", "stalled", "reject_rounds"}
OLD_LEAD_KEYS = OLD_KEYS | {"decisions", "config"}
OLD_ROW_KEYS = {
    "name",
    "role",
    "option_hint",
    "workspace_policy",
    "owned_paths",
    "run_state",
    "subagent_id",
    "runs",
    "run_open",
    "unread_mentions",
    "rule",
}


class _Builder:
    """Plays a Swarm through the core API, one Member at a time."""

    def __init__(self, board: SwarmBoard, clock: FakeClock) -> None:
        self.board = board
        self.clock = clock
        self.sid = board.create_swarm(
            SwarmSpec(
                title="Release train",
                lead_session_id=LEAD,
                lead_conversation_id=LEAD_CONV,
                profile="default",
                goal="Ship every open item of the release train, each one reviewed on its own. " * 6,
            )
        ).id
        self.spawned = 0

    def post(self, author: str, text: str) -> int:
        return self.board.post_message(self.sid, MessageDraft(author=author, text=text)).message.seq

    def enlist(self, name: str, role: Any = "worker", option: str = "code") -> None:
        self.clock.advance(1)
        spec = MemberSpec(name=name, role=role, option_hint=option, brief=f"One slice for {name}.")
        self.board.enlist_members(self.sid, [spec], max_live_members=1000)

    def run(self, name: str) -> str:
        self.spawned += 1
        subagent = f"sa-0-{self.spawned:08x}"
        binding = RunBinding(subagent, f"child-{name}", "deleg_0a1b2c3d")
        member = self.board.get_member(self.sid, name)
        assert member is not None
        route = SettledRoute(member.option_hint)
        self.board.bind_member_run(self.sid, name, binding, settled_route=route)
        self.board.record_run_models(self.sid, [RunModelReport(subagent, "example/model-large-1")])
        self.board.read_messages(self.sid, reader=name, query=ReadQuery(limit=100))
        return subagent

    def stop(self, name: str) -> None:
        self.board.finish_member_run(f"child-{name}")

    def drain(self, name: str = "coordinator") -> None:
        while self.board.read_messages(self.sid, reader=name, query=ReadQuery(limit=100)).has_more:
            pass


def build_active_shape(board: SwarmBoard, clock: FakeClock) -> str:
    """The shape of a long Swarm: 138 slots with the Lead, 129 retired, 20 Decisions with one open."""
    play = _Builder(board, clock)
    names: list[str] = []
    for i in range(1, RETIRED + 1):
        is_reviewer = i % 3 == 0
        name = f"{'reviewer' if is_reviewer else 'coder'}-{i}"
        play.enlist(name, "verifier" if is_reviewer else "worker", "review" if is_reviewer else "code")
        play.run(name)
        # The producer is still there when its verifier posts, as in a real Wave.
        verdict = f"\nREJECT @coder-{i - 1} ac-{i}" if i % 9 == 0 else ""
        play.post(name, f"[done] @coordinator slice {i} is ready.{verdict}")
        play.stop(name)
        play.drain()
        if i > 1:
            board.kill_member(play.sid, names[-1])
        names.append(name)
    board.kill_member(play.sid, names[-1])
    for n in range(1, 21):
        board.ask_decision(
            play.sid, fields(title=f"Which way for item {n} of the release train?", subject="Pane")
        )
        if n < 20:
            board.answer_decisions(play.sid, f"send-{n}", [AnswerItem(n, 1, "A", NOTE * 5)])
    play.drain()
    for i in range(1, LIVE + 1):
        name = f"builder-{i}"
        play.enlist(name)
        play.run(name)
        play.post(name, "[checkpoint] @coordinator half way." if i % 2 else f"[done] @coordinator slice {i}.")
        if i > 4:
            play.stop(name)
    play.post("coordinator", "Noted.")
    return play.sid


class StatusCase(HookTestCase):
    sid: str

    def lead(self, tool: str, **args: Any) -> dict[str, Any]:
        return self.ctx.call_as_lead(tool, args, session_id=LEAD, conversation_id=LEAD_CONV)

    def status(self, **args: Any) -> dict[str, Any]:
        result = self.lead("swarm_admin", action="status", **args)
        self.assertTrue(result["ok"], result)
        return result

    def member_call(self, subagent: str, session: str, **args: Any) -> dict[str, Any]:
        return self.ctx.call_as_child(
            "swarm_read", args, session_id=session, conversation_id=LEAD_CONV, task_id=subagent
        )

    def pages(self, first: Mapping[str, Any], call: Any) -> list[dict[str, Any]]:
        """Follow `next` to its end; `call` takes the arguments of the next page."""
        pages = [dict(first)]
        while "next" in pages[-1]:
            self.assertLess(len(pages), 60, "the pages have no end")
            pages.append(call(**pages[-1]["next"]))
        return pages

    def admin_pages(self) -> list[dict[str, Any]]:
        return self.pages(self.status(detail="full"), lambda **args: self.lead("swarm_admin", **args))

    def row(self, name: str, **args: Any) -> dict[str, Any]:
        return next(row for row in self.status(**args)["roster"] if row["name"] == name)


def joined(pages: Sequence[Mapping[str, Any]], key: str) -> list[Any]:
    return [item for page in pages for item in page[key]]


class TestTheActiveShape(StatusCase):
    template: Path
    clock: FakeClock

    @classmethod
    def setUpClass(cls) -> None:
        cls.template = Path(tempfile.mkdtemp(prefix="swarm-board-shape-", dir="/var/tmp"))
        cls.addClassCleanup(shutil.rmtree, cls.template)
        ctx = FakePluginContext(db_path=cls.template / "swarm.db")
        # This Swarm has no Plan, and to derive the state of one for each of 1,400 writes takes 20 seconds.
        core = "swarm_board.core.board"
        with (
            mock.patch(f"{core}._prepare_plan_states", return_value={}),
            mock.patch(f"{core}._record_plan_events"),
        ):
            cls.sid = build_active_shape(SwarmBoard(ctx.db_path, clock=ctx.clock), ctx.clock)
        cls.clock = ctx.clock

    def setUp(self) -> None:
        super().setUp()
        self.ctx.clock.now = self.clock.now
        self.db_path.parent.mkdir(parents=True)
        for file in self.template.iterdir():
            shutil.copy(file, self.db_path.parent)

    def subagent(self, name: str) -> str:
        member = self.core().get_member(self.sid, name)
        assert member is not None and member.subagent_id is not None
        return member.subagent_id

    def as_member(self, **args: Any) -> dict[str, Any]:
        result = self.member_call(self.subagent("builder-1"), "child-builder-1", **args)
        self.assertTrue(result["ok"], result)
        self.assertLessEqual(len(self.ctx.last_raw), 8_000)
        return result

    def test_the_default_is_small_and_counts_the_history(self) -> None:
        status = self.status()
        self.assertLessEqual(len(self.ctx.last_raw.encode()), 12_000)
        names = [row["name"] for row in status["roster"]]
        self.assertEqual(names, ["coordinator", *(f"builder-{i}" for i in range(1, LIVE + 1))])
        self.assertEqual(status["retired"], RETIRED)
        self.assertEqual([d["id"] for d in status["decisions"]], ["D20"])
        self.assertEqual(status["decisions_settled"], {"count": 19, "subjects": ["Pane"]})
        self.assertEqual((status["reject_rounds"], status["reject_rounds_retired"]), ([], 14))
        self.assertNotIn("next", status)
        self.assertEqual(status["full"], {"action": "status", "detail": "full"})
        for gone in ("config", "stall_minutes", "runs_total"):
            self.assertNotIn(gone, status)

    def test_the_full_pages_together_are_the_answer_of_before(self) -> None:
        from swarm_board.hermes.config import read_settings  # noqa: PLC0415
        from swarm_board.hermes.status import status_view  # noqa: PLC0415

        board = self.core()
        swarm = board.get_swarm(self.sid)
        assert swarm is not None
        before = status_view(board, swarm, read_settings(self.ctx), int(self.ctx.clock()), for_lead=True)
        pages = self.admin_pages()
        self.assertGreater(len(pages), 2)
        first = pages[0]
        self.assertLessEqual(OLD_LEAD_KEYS, set(first))
        for key, value in before.items():
            self.assertEqual(joined(pages, key) if isinstance(value, list) else first[key], value, key)
        self.assertEqual(len(joined(pages, "roster")), 1 + LIVE + RETIRED)
        for row in joined(pages, "roster"):
            self.assertLessEqual(OLD_ROW_KEYS, set(row))
        decisions = joined(pages, "decisions")
        self.assertEqual([d["id"] for d in decisions], [f"D{n}" for n in range(1, 21)])
        self.assertEqual({d["note"] for d in decisions[:-1]}, {(NOTE * 5).strip()})
        self.assertEqual(first["config"]["max_live_members"], 20)
        for page in pages:
            self.assertLessEqual(len(json.dumps(page, ensure_ascii=False).encode()), 12_000)

    def test_a_page_does_not_move_when_a_member_stops_or_is_retired(self) -> None:
        def shape(pages: Sequence[Mapping[str, Any]]) -> list[tuple[list[str], Any]]:
            return [([row["name"] for row in page["roster"]], page.get("next")) for page in pages]

        def read() -> tuple[Any, Any]:
            member = self.pages(
                self.as_member(action="status", detail="full")["status"],
                lambda **a: self.as_member(**a)["status"],
            )
            return shape(self.admin_pages()), shape(member)

        before = read()
        self.ctx.fire(
            "subagent_stop",
            **subagent_stop_payload(
                parent_session_id=LEAD, child_session_id="child-builder-2", child_status="failed"
            ),
        )
        self.lead("swarm_post", text="@builder-2 @builder-5 look at this")
        self.assertEqual(self.row("builder-2")["run_state"], "stopped")
        self.assertEqual(read(), before)
        self.core().kill_member(self.sid, "builder-3")
        self.assertEqual(read(), before)

    def test_the_rows_of_the_roster_do_not_move_when_a_verdict_is_posted(self) -> None:
        def rows() -> list[list[str]]:
            pages = [[row["name"] for row in page["roster"]] for page in self.admin_pages()]
            return [names for names in pages if names]

        self.core().enlist_members(
            self.sid, [MemberSpec(name="reviewer-999", role="verifier")], max_live_members=1000
        )
        before = rows()
        rejects = "\n".join(f"REJECT @builder-{i} ac-{i}" for i in range(1, 9))
        self.core().post_message(self.sid, MessageDraft(author="reviewer-999", text=f"[done]\n{rejects}"))
        self.assertEqual(rows(), before)

    def test_a_new_member_between_two_pages_is_neither_lost_nor_repeated(self) -> None:
        first = self.status(detail="full")
        self.ctx.set_setting("max_live_members", 20)
        self.lead("swarm_admin", action="enlist", members=[{"name": "late-1", "role": "scout"}])
        pages = self.pages(first, lambda **args: self.lead("swarm_admin", **args))
        names = [row["name"] for row in joined(pages, "roster")]
        self.assertEqual((len(names), len(set(names)), names[-1]), (139, 139, "late-1"))

    def test_a_member_pages_through_every_row_and_sees_nothing_of_the_lead(self) -> None:
        first = self.as_member(action="status", detail="full")["status"]
        pages = self.pages(first, lambda **args: self.as_member(**args)["status"])
        self.assertEqual(len(joined(pages, "roster")), 1 + LIVE + RETIRED)
        self.assertLessEqual(OLD_KEYS - {"stall_minutes"}, set(first))
        self.assertNotIn("stall_minutes", first, "a Member gets no setting")
        text = json.dumps(pages)
        for private in ("decision", "config", "failed_members", "Keep the old name", "release train?"):
            self.assertNotIn(private, text)

    def test_the_short_status_of_a_member_has_no_posts_and_moves_no_cursor(self) -> None:
        dump = self.dump()
        answer = self.as_member(action="status")
        self.assertEqual(self.dump(), dump)
        self.assertEqual(set(answer), {"ok", "swarm_id", "member", "status"})
        status = answer["status"]
        self.assertEqual(status["retired"], RETIRED)
        self.assertEqual(len(status["roster"]), 1 + LIVE)
        self.assertNotRegex(self.ctx.last_raw, r"decision|Keep the old name|failed_members|continue|sa-0-")

    def test_the_lead_gets_the_same_status_from_swarm_read(self) -> None:
        read = self.lead("swarm_read", action="status")
        admin = self.status()
        self.assertEqual({"ok": True, **read["status"]}, admin)


class SmallCase(StatusCase):
    """A Swarm that a test plays by itself."""

    def setUp(self) -> None:
        super().setUp()
        self.play = _Builder(self.core(), self.ctx.clock)
        self.sid = self.play.sid


class TestTheRows(SmallCase):
    def test_a_running_member_says_what_it_does_and_what_it_read(self) -> None:
        self.play.enlist("coder-1")
        subagent = self.play.run("coder-1")
        said = self.play.post("coder-1", "[checkpoint] half way.")
        self.play.post("coordinator", "@coder-1 also the tests")
        self.assertEqual(
            self.row("coder-1"),
            {
                "name": "coder-1",
                "job": "Coder",
                "role": "worker",
                "state": "working",
                "run_state": "running",
                "read_to": 1,
                "unread_mentions": 1,
                "last_post_seq": said,
                "last_post_at": int(self.ctx.clock()),
                "route": "code",
                "models": {"reported_by_host": "example/model-large-1"},
                "subagent_id": subagent,
            },
        )
        self.assertEqual(self.status()["now"], int(self.ctx.clock()))

    def test_a_stopped_member_says_what_it_waits_for_and_how_to_continue_it(self) -> None:
        self.play.enlist("coder-1")
        self.play.enlist("reviewer-1", "verifier", "review")
        subagent = self.play.run("coder-1")
        done = self.play.post("coder-1", "[done] ready for @reviewer-1")
        self.play.stop("coder-1")
        asked = self.play.post("reviewer-1", "@coder-1 I start now")
        row = self.row("coder-1")
        self.assertEqual(
            (row["state"], row["waiting_on"], row["evidence_seq"]), ("awaiting_verdict", ["reviewer-1"], done)
        )
        self.assertEqual(row["open_requests"], [asked])
        self.assertEqual(
            row["continue"],
            f'delegate_task(action="continue", subagent_id="{subagent}", message="'
            f'swarm_read(seqs=[{asked}]); do what it asks and cite #{asked} in your next [done].")',
        )
        self.assertNotIn("subagent_id", row)

        verdict = self.play.post("reviewer-1", "[done] @coordinator\nREJECT @coder-1 ac-1")
        expected = ("must_act", verdict, "coordinator")
        row = self.row("coder-1")
        self.assertEqual((row["state"], row["evidence_seq"], row["next_actor"]), expected)
        self.assertEqual(row["reason"], "ended_with_unread")
        self.play.drain("coder-1")
        row = self.row("coder-1")
        self.assertEqual((row["state"], row["evidence_seq"], row["next_actor"]), expected)
        self.assertEqual(row["reason"], "rejected")

    def test_a_member_that_is_silent_for_long_says_so(self) -> None:
        self.play.enlist("coder-1")
        subagent = self.play.run("coder-1")
        self.ctx.clock.advance(3 * 10 * 60)
        row = self.row("coder-1")
        self.assertEqual((row["state"], row["reason"]), ("must_act", "run_unconfirmed"))
        self.assertEqual((row["run_state"], row["subagent_id"]), ("running", subagent))
        self.assertEqual(self.row("coder-1", detail="full")["rule"], "run_unconfirmed")

    def test_a_member_that_stopped_without_done_says_so(self) -> None:
        self.play.enlist("coder-1")
        self.play.run("coder-1")
        self.play.stop("coder-1")
        row = self.row("coder-1")
        self.assertEqual(
            (row["state"], row["reason"], row["next_actor"]),
            ("must_act", "stopped_without_done", "coordinator"),
        )

    def test_a_failed_member_has_its_call_in_the_row_and_the_cause_beside_it(self) -> None:
        self.play.enlist("coder-1")
        self.play.run("coder-1")
        self.core().finish_member_run("child-coder-1", end_status="stale")
        status = self.status()
        (failed,) = status["failed_members"]
        self.assertEqual((failed["members"], failed["kind"]), (["coder-1"], "timeout"))
        self.assertIn("another_route", failed)
        self.assertNotIn("continue", failed)
        call = self.row("coder-1")["continue"]
        self.assertIn("swarm_read(seqs=[1]); check your partial work, then finish.", call)
        (full,) = self.status(detail="full")["failed_members"]
        self.assertEqual(full["continue"], {"coder-1": call})

    def test_a_retired_member_keeps_its_row_while_something_is_open(self) -> None:
        for name in ("coder-1", "coder-2", "coder-3"):
            self.play.enlist(name)
            self.play.run(name)
        open_run = self.core().get_member(self.sid, "coder-1")
        assert open_run is not None
        self.play.stop("coder-2")
        self.play.stop("coder-3")
        self.play.drain()
        unread = self.play.post("coder-3", "@coordinator which name do you want?")
        for name in ("coder-1", "coder-2", "coder-3"):
            self.core().kill_member(self.sid, name)
        status = self.status()
        rows = {row["name"]: row for row in status["roster"]}
        self.assertEqual((set(rows), status["retired"]), ({"coordinator", "coder-1", "coder-3"}, 3))
        self.assertEqual(
            (rows["coder-1"]["state"], rows["coder-1"]["reason"], rows["coder-1"]["stop"]),
            ("retired", "run_open", f'delegate_task(action="stop", subagent_id="{open_run.subagent_id}")'),
        )
        self.assertEqual(
            (rows["coder-3"]["reason"], rows["coder-3"]["evidence_seq"]), ("unread_by_lead", unread)
        )
        self.play.stop("coder-1")
        self.play.drain()
        self.assertEqual([row["name"] for row in self.status()["roster"]], ["coordinator"])

    def test_a_later_post_does_not_hide_an_unread_question_of_a_retired_member(self) -> None:
        self.play.enlist("coder-1")
        self.play.run("coder-1")
        self.play.drain()
        self.play.post("coder-1", "[checkpoint] half way.")
        question = self.play.post("coder-1", "@coordinator roll back, or wait?")
        second = self.play.post("coder-1", "@all the tests need a decision too")
        self.play.post("coder-1", "[checkpoint] Tests passed.")
        self.play.stop("coder-1")
        self.core().kill_member(self.sid, "coder-1")
        row = self.row("coder-1")
        self.assertEqual(
            (row["reason"], row["evidence_seq"], row["next_actor"]),
            ("unread_by_lead", question, "coordinator"),
        )
        self.lead("swarm_read", seqs=[question])
        self.assertEqual(self.row("coder-1")["evidence_seq"], second, "one that was read is not the oldest")
        self.lead("swarm_read", seqs=[second])
        self.assertEqual([row["name"] for row in self.status()["roster"]], ["coordinator"])

    def test_an_open_run_names_the_unread_question_too(self) -> None:
        self.play.enlist("coder-1")
        self.play.run("coder-1")
        question = self.play.post("coder-1", "@coordinator roll back, or wait?")
        self.play.post("coder-1", "[checkpoint] Tests passed.")
        self.core().kill_member(self.sid, "coder-1")
        row = self.row("coder-1")
        self.assertEqual((row["reason"], row["evidence_seq"]), ("run_open", question))

    def test_a_stall_is_there(self) -> None:
        self.play.enlist("coder-1")
        self.ctx.clock.advance(3600)
        status = self.status()
        self.assertTrue(status["stalled"])
        self.assertEqual(status["stall"]["next_actor"], "coordinator")

    def test_reject_rounds_of_live_producers_are_there(self) -> None:
        for name, role in (("coder-1", "worker"), ("coder-2", "worker"), ("reviewer-1", "verifier")):
            self.play.enlist(name, role)
        seq = self.play.post("reviewer-1", "[done]\nREJECT @coder-1 ac-1\nREJECT @coder-2 ac-2")
        self.core().kill_member(self.sid, "coder-2")
        status = self.status()
        self.assertEqual(
            status["reject_rounds"],
            [{"producer": "coder-1", "key": "ac-1", "count": 1, "seqs": [seq], "capped": False}],
        )
        self.assertEqual(status["reject_rounds_retired"], 1)
        self.assertEqual(len(self.status(detail="full")["reject_rounds"]), 2)


class TestTheDecisions(SmallCase):
    def shown(self) -> list[str]:
        return [d["id"] for d in self.status()["decisions"]]

    def answer(self, note: str = "only for one release") -> None:
        board = self.core()
        for _ in range(3):
            board.ask_decision(self.sid, fields())
        board.answer_decisions(self.sid, "send-1", [AnswerItem(1, 1, "B", note)])

    def full(self) -> dict[str, dict[str, Any]]:
        return {d["id"]: d for d in self.status(detail="full")["decisions"]}

    def test_an_answer_that_was_read_stays_with_its_note_while_nothing_is_written(self) -> None:
        self.answer()
        self.lead("swarm_admin", action="withdraw", decision={"id": "D2", "reason": "settled"})
        self.assertEqual(self.shown(), ["D1", "D3"])
        self.assertFalse(self.status()["decisions"][0]["lead_read"])
        for _ in range(2):
            self.lead("swarm_read")
            answered = self.status()["decisions"][0]
            self.assertEqual((answered["note"], answered["lead_read"]), ("only for one release", True))

    def test_a_post_or_a_brief_after_the_read_settles_the_answer(self) -> None:
        def post() -> None:
            self.lead("swarm_post", text="D1 goes in as answered.")

        def enlist() -> None:
            wave = [{"name": "coder-1", "brief": "Carry out D1."}]
            self.assertTrue(self.lead("swarm_admin", action="enlist", members=wave)["ok"])

        for write in (post, enlist):
            with self.subTest(write=write.__name__):
                self.lead("swarm_admin", action="close")
                self.sid = self.lead("swarm_admin", action="start", title="Again")["swarm_id"]
                self.answer()
                self.lead("swarm_read")
                write()
                self.assertEqual(self.shown(), ["D2", "D3"])
                self.assertEqual(self.status()["decisions_settled"], {"count": 1, "subjects": []})
                self.assertEqual(self.full()["D1"]["note"], "only for one release")
                self.lead("swarm_read")
                self.assertEqual(self.shown(), ["D2", "D3"], "a later read does not bring it back")

    def test_a_post_from_before_the_read_does_not_settle_the_answer(self) -> None:
        self.answer()
        self.lead("swarm_post", text="Written before I saw the answer.")
        self.assertEqual(self.shown(), ["D1", "D2", "D3"])
        self.lead("swarm_read")
        self.assertEqual(self.status()["decisions"][0]["note"], "only for one release")
        self.lead("swarm_post", text="Now I know.")
        self.assertEqual(self.shown(), ["D2", "D3"])

    def test_only_a_read_of_the_lead_that_reaches_an_answer_is_in_the_history(self) -> None:
        self.play.enlist("reader-1", "scout")
        self.answer()
        self.play.drain("reader-1")
        self.lead("swarm_read", limit=1)
        reads = [e for e in self.core().list_audit_events(swarm_id=self.sid) if e.action == "answers_read"]
        self.assertEqual(reads, [])
        self.lead("swarm_read")
        self.lead("swarm_read")
        head = self.status()["swarm"]["head_seq"]
        reads = [e for e in self.core().list_audit_events(swarm_id=self.sid) if e.action == "answers_read"]
        self.assertEqual(
            [(e.actor, e.detail) for e in reads], [("coordinator", {"decisions": [1], "head": head})]
        )

    def test_a_request_for_context_and_a_check_are_there(self) -> None:
        board = self.core()
        for _ in range(2):
            board.ask_decision(self.sid, fields())
        board.request_context(self.sid, "req-1", ContextItem(1, 1, ("today",), "I do not follow."))
        board.request_checks(self.sid, "chk-1", [CheckItem(2, 1)])
        first, second = self.status()["decisions"]
        self.assertEqual(first["context"], {"wants": ["today"], "note": "I do not follow."})
        self.assertEqual(second["check"], "waiting")
        self.play.enlist("reader-1", "scout")
        task = self.play.run("reader-1")
        for detail in ("short", "full"):
            self.member_call(task, "child-reader-1", action="status", detail=detail)
            self.assertNotRegex(self.ctx.last_raw, "I do not follow|decision|waiting")


class TestAWalkWhileTheSwarmGoesOn(SmallCase):
    """The place of a page is a name, and what is new always comes after everything that was there."""

    def walk(self, rng: random.Random, detail: str) -> None:
        board, sid = self.core(), self.sid
        fresh = iter(rng.sample([f"{a}{b}-x" for a in "abcdefghijklmnopqrstuvwxyz" for b in "abcdefgh"], 200))

        def names(*, live: bool) -> set[str]:
            return {m.name for m in board.list_members(sid) if (m.run_state != "killed") or not live}

        def enlist() -> None:  # often in the second of the one before it
            wave = [
                MemberSpec(name=name, role=rng.choice(["worker", "verifier"]))
                for name in (next(fresh) for _ in range(rng.randint(1, 3)))
            ]
            board.enlist_members(sid, wave, max_live_members=1000)

        def retire() -> None:
            board.kill_member(sid, rng.choice(sorted(names(live=True) - {"checker-1", "coordinator"})))

        def post() -> None:
            author = rng.choice(sorted(names(live=True) - {"coordinator"}))
            self.play.post(author, f"[checkpoint] @coordinator {'x' * rng.randint(1, 400)}")

        def reject() -> None:
            producers = rng.sample(sorted(names(live=True) - {"checker-1", "coordinator"}), 6)
            lines = [f"REJECT @{name} ac-{rng.randint(1, 4)}" for name in producers]
            self.play.post("checker-1", "\n".join(["[done] @coordinator", *lines]))

        def decide() -> None:
            record = board.ask_decision(sid, fields(title="t" * rng.randint(1, 100)))
            if rng.random() < 0.7:
                board.answer_decisions(
                    sid, f"send-{record.n}", [AnswerItem(record.n, 1, "A", "n" * rng.randint(0, 300))]
                )

        steps = [enlist, retire, post, reject, decide]

        def some_steps(count: int) -> None:
            for _ in range(count):
                rng.choice(steps)()
                self.ctx.clock.advance(rng.choice([0, 0, 0, 1]))

        some_steps(60)
        decisions = [d for d in board.list_decisions(sid) if d.status == "open" or detail == "full"]
        start: dict[str, set[Any]] = {
            "roster": names(live=detail == "short"),
            "decisions": {f"D{d.n}" for d in decisions},
            "reject_rounds": {(r.producer, r.key) for r in board.reject_rounds(sid)},
        }
        page = self.status(detail=detail)
        pages = [page]
        joined_in_time: set[str] = set()
        while "next" in page:
            known = names(live=False)
            some_steps(6)
            if page["next"]["after"] in known:
                joined_in_time |= names(live=False) - known
            rejected = {(r.producer, r.key) for r in board.reject_rounds(sid)}
            page = self.lead("swarm_admin", **page["next"])
            pages.append(page)
        self.assertGreater(len(pages), 2)
        seen: dict[str, list[Any]] = {
            "roster": [row["name"] for row in joined(pages, "roster")],
            "decisions": [row["id"] for row in joined(pages, "decisions")],
            "reject_rounds": [(row["producer"], row["key"]) for row in joined(pages, "reject_rounds")],
        }
        for key, rows in seen.items():
            self.assertEqual(len(rows), len(set(rows)), f"{key}: a row came twice")
        if detail == "short":  # it leaves out who was retired on the way, with its reject rounds
            live = names(live=True)
            rejected = {pair for pair in rejected if pair[0] in live}
            start = {
                "roster": start["roster"] & live,
                "decisions": start["decisions"],
                "reject_rounds": {pair for pair in start["reject_rounds"] if pair[0] in live},
            }
            joined_in_time &= live
        self.assertEqual(rejected - set(seen["reject_rounds"]), set(), "the reject rounds end the walk")
        for key, wanted in start.items():
            self.assertEqual(wanted - set(seen[key]), set(), f"{key}: a row of the start is lost")
        self.assertEqual(joined_in_time - set(seen["roster"]), set(), "who came while the roster was read")

    def test_every_row_of_the_start_comes_exactly_once(self) -> None:
        for detail in ("full", "short"):
            for seed in range(3):
                with self.subTest(detail=detail, seed=seed):
                    self.lead("swarm_admin", action="close")
                    self.play = _Builder(self.core(), self.ctx.clock)
                    self.sid = self.play.sid
                    self.play.enlist("checker-1", "verifier")
                    size = 40 if detail == "full" else 90
                    wave = [MemberSpec(name=f"m-{i}", role="worker") for i in range(1, size + 1)]
                    self.core().enlist_members(self.sid, wave, max_live_members=1000)
                    self.walk(random.Random(seed), detail)

    def test_a_name_from_the_same_second_that_sorts_first_is_not_lost(self) -> None:
        def enlist(names: Sequence[str]) -> None:
            wave = [MemberSpec(name=name, role="scout") for name in names]
            self.core().enlist_members(self.sid, wave, max_live_members=1000)

        for detail in ("full", "short"):
            with self.subTest(detail=detail):
                enlist([f"{detail}-{i:02d}" for i in range(60)])
                first = self.status(detail=detail)
                enlist([f"alpha-{detail}"])
                pages = self.pages(first, lambda **args: self.lead("swarm_admin", **args))
                self.assertEqual(joined(pages, "roster")[-1]["name"], f"alpha-{detail}")


class TestThePagesOfTheShortForm(SmallCase):
    def fill(self, count: int) -> None:
        for i in range(1, count + 1):
            self.play.enlist(f"coder-{i}")
            self.play.run(f"coder-{i}")
            self.play.stop(f"coder-{i}")

    def test_many_live_members_come_in_pages_that_fit_each_reader(self) -> None:
        self.fill(70)
        self.play.enlist("reader-1", "scout")
        task = self.play.run("reader-1")

        def read(**args: Any) -> dict[str, Any]:
            result = self.member_call(task, "child-reader-1", **args)
            self.assertLessEqual(len(self.ctx.last_raw), 8_000)
            status: dict[str, Any] = result["status"]
            return status

        def admin(**args: Any) -> dict[str, Any]:
            result = self.lead("swarm_admin", **args)
            self.assertLessEqual(len(self.ctx.last_raw.encode()), 12_000)
            return result

        for call in (read, admin):
            pages = self.pages(call(action="status"), call)
            self.assertGreater(len(pages), 1)
            names = [row["name"] for row in joined(pages, "roster")]
            self.assertEqual(names, ["coordinator", *(f"coder-{i}" for i in range(1, 71)), "reader-1"])

    def test_a_status_that_gives_way_names_the_call_that_works_for_that_reader(self) -> None:
        self.fill(12)
        self.play.enlist("reader-1", "scout")
        task = self.play.run("reader-1")
        self.play.post("coordinator", "x" * 4_000)
        for reader in ("Member", "Lead"):
            with self.subTest(reader=reader):

                def read(**args: Any) -> dict[str, Any]:
                    if reader == "Lead":  # noqa: B023 - used inside this round only
                        return self.lead("swarm_read", **args)
                    return self.member_call(task, "child-reader-1", **args)

                args: dict[str, Any] = {"since": 13, "limit": 1, "status": True}
                cut = read(**args)
                self.assertNotIn("status", cut)
                self.assertIn('swarm_read(action="status")', cut["status_error"])
                self.assertEqual(len(cut["messages"]), 1)
                self.assertIn("coder-1", [row["name"] for row in read(action="status")["status"]["roster"]])

    def test_a_failure_of_the_status_says_no_detail(self) -> None:
        self.play.enlist("coder-1")
        with mock.patch(
            "swarm_board.hermes.status.derive_overview", side_effect=RuntimeError("/private/path")
        ):
            read = self.lead("swarm_read", status=True)
        self.assertEqual(len(read["messages"]), 1)
        self.assertIn('swarm_read(action="status")', read["status_error"])
        self.assertNotIn("/private/path", self.ctx.last_raw)

    def test_a_long_goal_does_not_close_the_full_form_for_a_reader(self) -> None:
        self.play.enlist("reader-1", "scout")
        task = self.play.run("reader-1")
        goal = "\u0001 long " * 3_000
        self.core().update_plan(self.sid, {"goal": goal})
        status = self.member_call(task, "child-reader-1", action="status", detail="full")["status"]
        self.assertLessEqual(len(self.ctx.last_raw), 8_000)
        self.assertTrue(goal.startswith(status["swarm"]["goal"]))
        self.assertEqual(status["swarm"]["goal_chars"], len(goal))
        self.assertEqual(self.status(detail="full")["swarm"]["goal"], goal)

    def test_wrong_arguments_are_refused_with_the_form(self) -> None:
        for args in ({"detail": "long"}, {"detail": 1}, {"after": "nobody"}, {"after": 3}):
            with self.subTest(args=args):
                for tool in ("swarm_admin", "swarm_read"):
                    result = self.lead(tool, action="status", **args)
                    self.assertEqual((result["ok"], result.get("error")), (False, "validation_error"), tool)
        mixed = self.lead("swarm_read", status=True, detail="full")
        self.assertEqual(mixed["error"], "validation_error")
        self.assertIn('action="status"', mixed["message"])

    def test_the_place_of_a_decision_is_unknown_to_a_member(self) -> None:
        self.core().ask_decision(self.sid, fields())
        self.play.enlist("reader-1", "scout")
        task = self.play.run("reader-1")
        real, made_up = (
            self.member_call(task, "child-reader-1", action="status", after=after) for after in ("D1", "D2")
        )
        self.assertEqual(real, made_up)
        self.assertEqual(real["error"], "validation_error")


class TestTheSeats(SmallCase):
    def setUp(self) -> None:
        super().setUp()
        self.ctx.set_setting("max_live_members", 6)

    def enlist(self, count: int) -> dict[str, Any]:
        wave = [{"name": f"wave-{i}", "role": "scout"} for i in range(1, count + 1)]
        return self.lead("swarm_admin", action="enlist", members=wave)

    def finish(self, name: str, text: str = "[done] @coordinator ready.") -> None:
        self.ctx.clock.advance(1)
        self.play.run(name)
        self.play.post(name, text)
        self.play.stop(name)

    def test_the_status_has_the_limit_the_used_and_the_free_seats(self) -> None:
        self.assertEqual(self.status()["seats"], {"limit": 6, "used": 0, "free": 6})
        self.play.enlist("coder-1")
        self.play.enlist("coder-2")
        self.core().kill_member(self.sid, "coder-1")
        self.assertEqual(self.status()["seats"], {"limit": 6, "used": 1, "free": 5})
        self.ctx.set_setting("max_live_members", 1)
        self.play.enlist("coder-3")
        self.assertEqual(self.status()["seats"], {"limit": 1, "used": 2, "free": 0})

    def test_a_wave_that_does_not_fit_names_the_seats_and_who_can_be_retired(self) -> None:
        for name, role in (
            ("accepted-1", "worker"),
            ("waiting-1", "worker"),
            ("running-1", "worker"),
            ("checker-1", "verifier"),
            ("finder-1", "scout"),
        ):
            self.play.enlist(name, role)
        self.play.run("running-1")
        self.finish("accepted-1")
        self.finish("waiting-1")
        self.finish("checker-1", "[done] @coordinator\nACCEPT @accepted-1")
        self.finish("finder-1")
        self.play.drain()
        dump = self.dump()
        refused = self.enlist(3)
        self.assertEqual(self.dump(), dump, "nobody is enlisted or retired")
        self.assertEqual((refused["ok"], refused["error"]), (False, "conflict"))
        self.assertEqual(refused["seats"], {"limit": 6, "used": 5, "free": 1})
        self.assertEqual(refused["missing"], 2)
        self.assertEqual(refused["can_retire"], ["accepted-1", "checker-1", "finder-1"])
        message = refused["message"]
        for part in (
            "max_live_members",
            "All of it fits when you free 2 seats.",
            "Split",
            "at most 1",
            'swarm_admin(action="kill"',
        ):
            self.assertIn(part, message)
        self.assertIn("accepted-1, checker-1, finder-1", message)
        self.assertNotRegex(message, r"waiting-1|running-1")
        self.assertTrue(self.enlist(1)["ok"])

    def test_who_still_owes_or_expects_something_is_not_named(self) -> None:
        for name, role in (
            ("coder-1", "worker"),
            ("coder-2", "worker"),
            ("checker-1", "verifier"),
            ("finder-1", "scout"),
        ):
            self.play.enlist(name, role)
        self.finish("coder-1")
        self.finish("coder-2")
        self.play.drain()
        self.finish("checker-1", "[done] @coordinator\nREJECT @coder-1 ac-1")
        self.play.drain()
        self.finish("finder-1")
        # The producer works on the REJECT, so its verifier is needed. The Lead has not read the scout.
        self.play.run("coder-1")
        refused = self.enlist(3)
        self.assertEqual(refused["can_retire"], [])
        self.assertIn("No Member", refused["message"])

    def test_a_first_wave_that_does_not_fit_says_how_many_can_start(self) -> None:
        self.lead("swarm_admin", action="close")
        wave = [{"name": f"wave-{i}", "role": "scout"} for i in range(1, 9)]
        refused = self.lead("swarm_admin", action="start", title="Again", members=wave)
        self.assertEqual((refused["error"], refused["missing"]), ("conflict", 2))
        self.assertEqual(refused["seats"], {"limit": 6, "used": 0, "free": 6})
        self.assertIn("at most 6", refused["message"])
        self.assertIn("max_live_members", refused["message"])

    def test_a_full_swarm_with_nobody_finished_says_both(self) -> None:
        for i in range(6):
            self.play.enlist(f"coder-{i}")
        refused = self.enlist(1)
        self.assertEqual((refused["missing"], refused["can_retire"]), (1, []))
        for part in (
            "It fits when you free 1 seat.",
            "No Member can be retired yet",
        ):
            self.assertIn(part, refused["message"])

    def test_the_number_is_right_when_more_seats_are_used_than_the_limit(self) -> None:
        for i in (1, 2, 3):
            self.play.enlist(f"finder-{i}", "scout")
            self.finish(f"finder-{i}")
        self.play.drain()
        self.ctx.set_setting("max_live_members", 1)
        refused = self.enlist(2)
        self.assertEqual((refused["seats"]["free"], refused["missing"]), (0, 4))
        for part in (
            "One Member of it fits when you free 3 seats, all of it when you free 4 seats.",
            "finder-1, finder-2, finder-3. That frees 3.",
        ):
            self.assertIn(part, refused["message"])
        for left in (3, 2, 1):
            refused = self.enlist(1)
            self.assertEqual(refused["missing"], left)
            self.core().kill_member(self.sid, refused["can_retire"][0])
        self.assertTrue(self.enlist(1)["ok"], "as many seats were freed as the refusal said")

    def test_a_wave_receipt_has_the_seats(self) -> None:
        self.assertEqual(self.enlist(2)["seats"], {"limit": 6, "used": 2, "free": 4})
        self.lead("swarm_admin", action="close")
        started = self.lead("swarm_admin", action="start", title="Again", members=[{"name": "wave-1"}])
        self.assertEqual(started["seats"], {"limit": 6, "used": 1, "free": 5})


class TestTheSchemas(unittest.TestCase):
    def test_both_tools_describe_the_two_forms(self) -> None:
        ctx = FakePluginContext(db_path=Path("/var/tmp/swarm-board-639-never-opened/swarm.db"))
        register(ctx)
        for tool in ("swarm_admin", "swarm_read"):
            schema = ctx.tools[tool].schema
            properties = schema["parameters"]["properties"]
            action = properties["action"]
            named = action["enum"] if tool == "swarm_admin" else re.split(r"\W+", action["description"])
            self.assertIn("status", named)
            self.assertEqual(properties["detail"]["enum"], ["short", "full"])
            self.assertIn("next", properties["after"]["description"])
            self.assertTrue(re.search(r"detail.{0,3}full", schema["description"]), tool)


if __name__ == "__main__":
    unittest.main()
