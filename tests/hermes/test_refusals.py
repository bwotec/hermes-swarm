"""Every refusal of the three tools: its code, one next step that the caller can take, and nothing private."""

from __future__ import annotations

import json
import sqlite3
import unittest
from collections.abc import Callable
from contextlib import closing
from typing import Any
from unittest import mock

from swarm_board.core import SwarmBoard
from swarm_board.core.db import SwarmDB
from swarm_board.core.decisions import MAX_DETAILS_BYTES
from swarm_board.core.models import (
    AuthorizationError,
    BusyTimeoutError,
    ConflictError,
    MemberSpec,
    NotFoundError,
    SwarmBoardError,
    ValidationError,
)
from swarm_board.hermes.refusals import MAX_REFUSAL_CHARS, refusal_answer
from swarm_board.hermes.tools import ADMIN_FIELDS, READ_FIELDS
from tests.core.test_decision_images_556 import png
from tests.hermes.test_tools import LEAD, LEAD_CONV, SwarmTestCase

TOOLS = ("swarm_admin", "swarm_read")

SECRET = "SELECT note FROM decisions -- /srv/private/swarm.db hunter2"
LOGGER = "swarm_board.hermes.refusals"
CORRECT = "Nothing was changed: correct it and call again."
LOOK = 'Nothing was changed. Look at action="status" before you try again.'
IDENTITY = (
    "Try no other name or id. End your turn and report this in your final answer; the Lead assigns the slots."
)
LIVE_NAMES = 'swarm_admin(action="status") lists the live names.'
LOOK_UP = 'Look it up with swarm_admin(action="status", detail="full").'
PLAIN = (
    "Plain delegate_task needs none. Start one only when the user or a loaded skill asks for a Swarm. "
    "If you led one, it is closed or another chat leads it."
)
OPTIONS = [
    {"key": "A", "label": "Yes", "consequence": "It ships."},
    {"key": "B", "label": "No", "consequence": "It waits."},
]
DECISION: dict[str, Any] = {
    "title": "Ship it?",
    "summary": "The build is ready.",
    "options": OPTIONS,
    "recommendation": {"option": "A", "why": "It passes."},
}
# label, action, other arguments, error, part of the problem, next step
Row = tuple[str, str, dict[str, Any], str, str, str]


def member(name: str = "new-1", **extra: Any) -> dict[str, Any]:
    return {"name": name, "role": "scout", "brief": "Look around.", **extra}


class LostCommit:
    """A connection whose COMMIT of a change reaches the disk and then fails, as after a power problem."""

    def __init__(self, conn: sqlite3.Connection) -> None:
        self.conn = conn

    def __getattr__(self, name: str) -> Any:
        return getattr(self.conn, name)

    def execute(self, sql: str, *args: Any) -> Any:
        done = self.conn.execute(sql, *args)
        if sql == "COMMIT" and self.conn.total_changes:
            raise sqlite3.OperationalError(f"disk I/O error {SECRET}")
        return done


class RefusalCase(SwarmTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.ctx.briefs_required = True

    def lead(self, tool: str, args: Any, **ids: Any) -> dict[str, Any]:
        return self.ctx.call_as_lead(tool, args, **{"session_id": LEAD, "conversation_id": LEAD_CONV, **ids})

    def post(self, args: Any, **kw: Any) -> dict[str, Any]:
        return self.child("swarm_post", args, **kw)

    def core(self) -> SwarmBoard:
        return SwarmBoard(self.ctx.db_path, clock=self.ctx.clock)

    def head_seq(self) -> int:
        swarm = self.core().get_swarm(self.sid)
        assert swarm is not None
        return swarm.head_seq

    def assert_refused(self, answer: dict[str, Any], error: str, problem: str, step: str) -> None:
        self.assertEqual((answer["ok"], answer["error"]), (False, error), answer)
        message = answer["message"]
        self.assertIn(problem, message)
        self.assertTrue(message.endswith(step), f"{message!r} does not end with {step!r}")
        self.assertLessEqual(len(message), MAX_REFUSAL_CHARS)
        for private in (SECRET, "hunter2", "/srv/", str(self.root), "Error:", "Traceback", "SELECT"):
            self.assertNotIn(private, json.dumps(answer))

    def assert_table(self, call: Callable[[str, dict[str, Any]], dict[str, Any]], rows: list[Row]) -> None:
        head = self.core().get_swarm(self.sid)
        for label, action, extra, error, problem, step in rows:
            with self.subTest(label):
                self.assert_refused(call(action, extra), error, problem, step)
        self.assertEqual(self.core().get_swarm(self.sid), head, "a refusal wrote something")


class TestLeadRefusals(RefusalCase):
    def setUp(self) -> None:
        super().setUp()
        self.ctx.attachment_host(self, self.root)

    def test_every_refusal_of_swarm_admin(self) -> None:
        asked = self.admin({"action": "ask", "decision": DECISION})
        self.assertEqual(asked["decision"], "D1", asked)
        self.assertTrue(
            self.admin({"action": "withdraw", "decision": {"id": "D1", "reason": "Settled."}})["ok"]
        )
        self.assertEqual(self.admin({"action": "ask", "decision": DECISION})["decision"], "D2")
        self.admin({"action": "enlist", "members": [member("gone-1")]})
        self.admin({"action": "kill", "member": "gone-1"})
        plan = {"threads": [{"title": "Core", "tasks": [{"title": "Parser", "owner": "impl-1"}]}]}
        self.admin({"action": "plan", "plan": plan})
        posts = f"The posts of this Board are #1 to #{self.head_seq()}. "

        def enlist(*members: Any) -> dict[str, Any]:
            return {"members": list(members)}

        def ask(**fields: Any) -> dict[str, Any]:
            return {"decision": {**DECISION, **fields}}

        file_form = (
            "Give the absolute path of a regular file that you can read now, or put the text into details."
        )
        image_form = "Give the absolute path of a regular PNG, JPEG or WebP file that you can read now."
        missing = str(self.root / "missing")
        self.assert_table(
            lambda action, extra: self.admin({"action": action, **extra}),
            [
                ("no action", "", {}, "validation_error", "action must be one of: start, enlist", CORRECT),
                ("missing title", "start", {}, "validation_error", "title is required", CORRECT),
                (
                    "second Swarm",
                    "start",
                    {"title": "Two"},
                    "conflict",
                    self.sid,
                    'Go on with it, or close it with swarm_admin(action="close") before you start another.',
                ),
                ("no Members", "enlist", {}, "validation_error", "at least one Member", CORRECT),
                ("Member is text", "enlist", enlist("x"), "validation_error", "must be an object", CORRECT),
                (
                    "role",
                    "enlist",
                    enlist(member(role="boss")),
                    "validation_error",
                    "role 'boss'",
                    "Use worker, verifier or scout.",
                ),
                (
                    "policy",
                    "enlist",
                    enlist(member(workspace_policy="mine")),
                    "validation_error",
                    "workspace_policy 'mine'",
                    "Use inherit, paths or worktree.",
                ),
                (
                    "no write set",
                    "enlist",
                    enlist(member(workspace_policy="paths")),
                    "validation_error",
                    "empty write set",
                    "every path that it may create, change or delete, generated outputs included.",
                ),
                (
                    "absolute path",
                    "enlist",
                    enlist(member(workspace_policy="paths", owned_paths=["/etc"])),
                    "validation_error",
                    "is absolute",
                    "Write it from the root of the checkout, for example src/parser.py.",
                ),
                (
                    "task without a thread",
                    "enlist",
                    enlist(member(task="Lexer")),
                    "validation_error",
                    "task for member 'new-1' needs a thread",
                    "Give thread too, with the id or title of a Plan thread, or leave task out.",
                ),
                (
                    "task of another",
                    "enlist",
                    enlist(member(thread="Core", task="Parser")),
                    "validation_error",
                    "is already owned by 'impl-1'",
                    "Name another task, or first give this one another owner with "
                    'swarm_admin(action="plan").',
                ),
                ("no Plan", "plan", {}, "validation_error", "plan is required", CORRECT),
                (
                    "status in the Plan",
                    "plan",
                    {"plan": {"status": "done"}},
                    "validation_error",
                    "status-tracking key 'status'",
                    "Remove it: the Board derives progress from posts and Runs.",
                ),
                (
                    "stage after the last",
                    "plan",
                    {"plan": {"stage": {"name": "Review", "position": 4, "total": 3}}},
                    "validation_error",
                    "Plan stage has position 4 outside 1 to 3",
                    'Send "stage": {"name": "Review", "position": 3, "total": 3} inside the plan, '
                    "or leave stage out to show none.",
                ),
                (
                    "NaN in the Plan",
                    "plan",
                    {"plan": {"n": float("nan")}},
                    "validation_error",
                    "Plan must be plain JSON",
                    "Leave out NaN and Infinity.",
                ),
                (
                    "title of two lines",
                    "title",
                    {"title": "a\nb"},
                    "validation_error",
                    "must be one line",
                    CORRECT,
                ),
                (
                    "route of nobody",
                    "routes",
                    {"member": "ghost"},
                    "not_found",
                    "Member 'ghost' is not in",
                    LIVE_NAMES,
                ),
                (
                    "route of a retired one",
                    "routes",
                    {"member": "gone-1"},
                    "conflict",
                    "gets no route",
                    f"Name a live Member, or leave member out. {LIVE_NAMES}",
                ),
                ("kill nobody", "kill", {"member": "ghost"}, "not_found", "Member 'ghost'", LIVE_NAMES),
                (
                    "kill the Lead",
                    "kill",
                    {"member": "coordinator"},
                    "validation_error",
                    "Cannot kill the coordinator",
                    "Name a Member that you enlisted.",
                ),
                ("detail", "status", {"detail": "all"}, "validation_error", '"short" or "full"', CORRECT),
                (
                    "after",
                    "status",
                    {"after": "nobody"},
                    "validation_error",
                    "the value that next has",
                    "Leave it out to start again.",
                ),
                ("no Decision", "ask", {}, "validation_error", "decision is required", CORRECT),
                (
                    "Decision id",
                    "withdraw",
                    {"decision": {"id": "3"}},
                    "validation_error",
                    "such as D3",
                    LOOK_UP,
                ),
                (
                    "Decision that is missing",
                    "ask",
                    {"decision": {"id": "D9", "title": "New"}},
                    "not_found",
                    "Decision D9 not found",
                    LOOK_UP,
                ),
                (
                    "Decision that is closed",
                    "ask",
                    {"decision": {"id": "D1", "title": "New"}},
                    "conflict",
                    "Decision D1 is withdrawn, not open",
                    LOOK_UP,
                ),
                (
                    "Decision that is closed, withdrawn again",
                    "withdraw",
                    {"decision": {"id": "D1", "reason": "No."}},
                    "conflict",
                    "Decision D1 is withdrawn, not open",
                    LOOK_UP,
                ),
                (
                    "check that nobody asked for",
                    "ask",
                    {"decision": {"id": "D2", "check": "It holds."}},
                    "conflict",
                    "No check waits on D2: it takes no result, so leave check out.",
                    LOOK_UP,
                ),
                (
                    "evidence post",
                    "ask",
                    ask(evidence=[{"kind": "post", "ref": 99}]),
                    "validation_error",
                    "#99 is not a post on this Board",
                    f"{posts}Name one of them, or use a link.",
                ),
                (
                    "evidence link",
                    "ask",
                    ask(evidence=[{"kind": "link", "ref": "ftp://x"}]),
                    "validation_error",
                    "must be an https:// link",
                    CORRECT,
                ),
                (
                    "details file",
                    "ask",
                    ask(details_path=missing),
                    "validation_error",
                    "details_path cannot be read",
                    file_form,
                ),
                (
                    "details folder",
                    "ask",
                    ask(details_path=str(self.root)),
                    "validation_error",
                    "details_path must name a regular file",
                    file_form,
                ),
                (
                    "image file",
                    "ask",
                    ask(images=[{"path": missing, "caption": "x"}]),
                    "validation_error",
                    "images[0].path cannot be read",
                    image_form,
                ),
                (
                    "close summary",
                    "close",
                    {"summary": "x" * 5000},
                    "validation_error",
                    "makes a post of 5021 bytes, and a post takes 4096",
                    "Make the summary at least 925 bytes shorter, or put the rest into posts "
                    "before you close.",
                ),
            ],
        )

    def test_the_form_of_each_field(self) -> None:
        """Rows whose problem says what is wrong; the step is the one of every wrong field."""
        self.admin({"action": "ask", "decision": DECISION})
        (big := self.root / "big.md").write_bytes(b"x" * (MAX_DETAILS_BYTES + 1))
        (latin := self.root / "latin.md").write_bytes(b"\xff\xfe\x00")
        good = {"path": str(latin), "caption": "x"}

        def ask(**fields: Any) -> dict[str, Any]:
            return {"decision": {**DECISION, **fields}}

        def one(**fields: Any) -> dict[str, Any]:
            return {"members": [member(**fields)]}

        same_task = {"threads": [{"title": "Core", "tasks": [{"title": "Lex"}, {"title": "Lex"}]}]}
        rows: list[tuple[str, dict[str, Any], str]] = [
            ("title", {"title": 7}, "title must be a string"),
            ("enlist", {"members": "x"}, "members must be a list of objects"),
            ("enlist", one(brief=7), "brief for member 'new-1' must be a string"),
            ("enlist", one(thread=7), "thread for member 'new-1' must be a string"),
            ("enlist", one(thread=" "), "thread for member 'new-1' must be a non-empty string"),
            ("enlist", one(owned_paths="src"), "owned_paths must be a list of strings"),
            ("plan", {"plan": {1: "x"}}, "Plan keys must be strings"),
            ("plan", {"plan": same_task}, "give each task in that thread a unique id or title"),
            ("ask", ask(title=""), "title must be a non-empty string"),
            ("ask", ask(title="x" * 121), "title exceeds 120 characters (121)"),
            ("ask", ask(title="a\nb"), "title must be one line"),
            ("ask", ask(title="\ud800"), "title is not valid UTF-8 text"),
            ("ask", ask(options=[]), "options must be a list of 2 to 5 items"),
            ("ask", ask(options=["x", "y"]), "options[0] must be an object"),
            ("ask", ask(options=OPTIONS[::-1]), "options[0].key must be 'A'"),
            ("ask", ask(recommendation={"option": "E", "why": "x"}), "must name one of the options: A, B"),
            ("ask", ask(evidence=[{"kind": "file"}]), "evidence[0].kind must be 'link' or 'post'"),
            ("ask", ask(guard={"kind": "mine"}), "guard.kind must be one of: "),
            ("ask", ask(details=7), "details must be a string"),
            ("ask", ask(details="x" * (MAX_DETAILS_BYTES + 1)), "details exceeds 65536 UTF-8 bytes (65537)"),
            ("ask", ask(details="x", details_path="/x"), "details and details_path cannot be given together"),
            ("ask", ask(details_path=str(big)), "details_path names a file over 65536 bytes"),
            ("ask", ask(details_path=str(latin)), "details_path must name a UTF-8 text file"),
            ("ask", ask(images=good), "images must be a list of at most 4 items"),
            ("ask", ask(images=["x"]), "images[0] must be an object with path and caption"),
            ("ask", ask(images=[{**good, "alt": "x"}]), "Unknown key images[0].alt; allowed: path, caption"),
            ("ask", ask(images=[good]), "images[0] must be a PNG, JPEG or WebP image"),
            ("ask", ask(choice="A"), "Unknown key choice; allowed: title, "),
            ("ask", ask(check="It holds."), "check needs the id of the Decision that was checked"),
            ("ask", {"decision": {"id": "D1"}}, "a revision must name at least one field"),
            (
                "withdraw",
                {"decision": {"id": "D1", "title": "x"}},
                "withdraw takes only id and reason or check",
            ),
            ("withdraw", {"decision": {"id": "D1", "reason": "x", "check": "y"}}, "cannot be given together"),
        ]
        self.assert_table(
            lambda action, extra: self.admin({"action": action, **extra}),
            [(what, action, extra, "validation_error", what, CORRECT) for action, extra, what in rows],
        )
        self.assert_refused(
            self.lead("swarm_admin", "start"), "validation_error", "must be a JSON object", CORRECT
        )
        self.assert_refused(
            self.admin({"action": "status", "as": "impl-1"}),
            "validation_error",
            "identity comes from the runtime, never from arguments; remove as",
            CORRECT,
        )

    def test_a_wave_that_does_not_fit_or_has_no_place(self) -> None:
        def start(members: list[dict[str, Any]], **extra: Any) -> dict[str, Any]:
            args = {"action": "start", "title": "Two", "members": members, **extra}
            return self.lead("swarm_admin", args, session_id="l2", conversation_id="c2")

        self.ctx.set_setting("max_live_members", 3)
        two = [member("aa-1"), member("bb-1")]
        self.assert_refused(
            self.admin({"action": "enlist", "members": two}),
            "conflict",
            "This Wave needs 2 seats and 1 of 3 are free",
            "No Member can be retired yet: none is finished with its work accepted and nobody waiting.",
        )
        self.assert_refused(
            start([*two, member("cc-1"), member("dd-1")]),
            "conflict",
            "This Wave needs 4 seats and 3 of 3 are free",
            "Split the Wave: enlist at most 3 now, and the rest when seats are free.",
        )
        self.assert_refused(
            start([member("aa-1", thread="Core")]),
            "validation_error",
            "members[0] of start does not take: thread.",
            "To give a Member a task at start, name it as owner in the plan.",
        )
        plan = {"threads": [{"title": "Core", "tasks": [{"title": "Lexer"}]}]}
        self.assert_refused(
            start([member("aa-1", role="worker")], plan=plan),
            "validation_error",
            "Workers without a task: @aa-1.",
            "Threads: Core. Plan tasks without an owner: Core/Lexer.",
        )
        shared = {"workspace_policy": "paths", "owned_paths": ["src"]}
        self.assert_refused(
            start([member("aa-1", **shared), member("bb-1", **shared)]),
            "conflict",
            "Write sets overlap: @aa-1 'src' and @bb-1 'src'.",
            "Give each Member disjoint paths, or dispatch them one writer per Wave or in separate worktrees.",
        )
        many = {"workspace_policy": "paths", "owned_paths": [f"src/{'x' * 90}/{i}" for i in range(50)]}
        self.assert_refused(
            start([member("aa-1", **many)]),
            "validation_error",
            "The envelope header of @aa-1 would pass the 4096-byte post limit",
            "List fewer, broader paths.",
        )
        self.assert_refused(
            start([member("a1")]), "validation_error", "needs two consecutive ASCII letters", "Try scout-1."
        )
        none = self.lead("swarm_admin", {"action": "status"}, session_id="l2", conversation_id="c2")
        self.assertEqual(none["error"], "not_found", "a refused start left a Swarm")

    def test_what_a_swarm_can_hold_no_more_of(self) -> None:
        with mock.patch("swarm_board.core.board.MAX_OPEN_DECISIONS", 1):
            self.assertTrue(self.admin({"action": "ask", "decision": DECISION})["ok"])
            answer = self.admin({"action": "ask", "decision": DECISION})
        self.assert_refused(
            answer, "conflict", "already has 1 open Decisions.", "Withdraw one before asking."
        )
        (picture := self.root / "a.png").write_bytes(png())
        images = [{"path": str(picture), "caption": "The list."}]
        with mock.patch("swarm_board.core.decisions.MAX_SWARM_IMAGE_BYTES", 50):
            answer = self.admin({"action": "ask", "decision": {**DECISION, "images": images}})
        self.assert_refused(
            answer, "conflict", "The images of this Swarm would", "Give smaller images, or leave images out."
        )

    def test_no_active_swarm_never_pushes_to_start_one(self) -> None:
        for tool, args in (
            ("swarm_admin", {"action": "status"}),
            ("swarm_admin", {"action": "enlist", "members": [member()]}),
            ("swarm_post", {"text": "hello"}),
            ("swarm_read", {}),
        ):
            with self.subTest(tool=tool, args=args):
                answer = self.lead(tool, args, session_id="other-lead", conversation_id="other-conv")
                self.assert_refused(answer, "not_found", "No active Swarm for this Lead session.", PLAIN)
                self.assertNotIn('action="start"', answer["message"])

    def test_the_description_says_when_a_plain_delegation_is_enough(self) -> None:
        text = self.ctx.tools["swarm_admin"].schema["description"]
        self.assertTrue(
            text.startswith(
                "Lead-only. Plain delegate_task is enough for ordinary work: start a Swarm only when the "
                "user or a loaded skill asks for one."
            ),
            text[:200],
        )

    def test_an_evidence_post_on_an_empty_board(self) -> None:
        self.lead("swarm_admin", {"action": "start", "title": "Empty"}, session_id="l2", conversation_id="c2")
        fields = {**DECISION, "evidence": [{"kind": "post", "ref": 1}]}
        answer = self.lead(
            "swarm_admin", {"action": "ask", "decision": fields}, session_id="l2", conversation_id="c2"
        )
        self.assert_refused(
            answer,
            "validation_error",
            "#1 is not a post on this Board",
            "This Board has no post yet: use a link, or leave evidence out.",
        )


class TestTooLong(RefusalCase):
    PARTS = (
        "Put the whole text into a file and post a short summary with its path, or post numbered parts such "
        "as 1/2 and cite them in the last one with refs."
    )

    def counted(self) -> list[tuple[str, dict[str, Any]]]:
        events = self.core().list_audit_events(swarm_id=self.sid, order="asc")
        return [(event.actor, dict(event.detail)) for event in events if event.action == "post_too_long"]

    def test_a_post_says_its_size_the_limit_and_the_two_ways_out(self) -> None:
        self.checkin("impl-1")
        before = self.core().get_swarm(self.sid)
        answer = self.post({"text": "é" * 2048 + "a", "key": "k"})
        problem = "Your post has 4097 bytes, and a post takes 4096. Nothing was stored."
        self.assert_refused(answer, "validation_error", problem, self.PARTS)
        self.assertEqual(self.core().get_swarm(self.sid), before)
        self.assertTrue(self.post({"text": "é" * 2048, "key": "k"})["ok"], "the key is still free")

    def test_the_refusals_for_size_are_counted_without_text(self) -> None:
        self.checkin("impl-1")
        for size in (5000, 6000, 4500):
            self.post({"text": f"{SECRET} " + "x" * (size - len(SECRET) - 1)})
        self.lead("swarm_post", {"text": "y" * 4097})
        want = [
            ("impl-1", {"count": 3, "largest_bytes": 6000}),
            ("coordinator", {"count": 1, "largest_bytes": 4097}),
        ]
        self.assertEqual(self.counted(), want)

    def test_a_caller_without_a_slot_is_not_counted(self) -> None:
        self.assertEqual(self.post({"text": "x" * 5000})["error"], "not_bound")
        self.assertEqual(self.counted(), [])

    def test_a_count_that_cannot_be_stored_does_not_change_the_refusal(self) -> None:
        self.checkin("impl-1")
        failing = mock.patch.object(SwarmBoard, "count_oversized_post", side_effect=RuntimeError(SECRET))
        with failing, self.assertLogs(LOGGER.replace("refusals", "tools"), "DEBUG"):
            answer = self.post({"text": "x" * 5000})
        self.assert_refused(answer, "validation_error", "Your post has 5000 bytes", self.PARTS)

    def test_a_brief_has_a_way_out_of_its_own(self) -> None:
        answer = self.admin({"action": "enlist", "members": [member(), member("new-2", brief="x" * 4100)]})
        self.assert_refused(
            answer,
            "validation_error",
            "The brief of @new-2 has 4100 bytes, and a brief takes 4096",
            "Shorten it, and put the rest into the goal of its delegate_task or into posts.",
        )
        self.assertIsNone(self.core().get_member(self.sid, "new-1"))


class TestFieldsThatACallDoesNotTake(RefusalCase):
    def test_they_are_refused_by_name_with_the_accepted_ones(self) -> None:
        rows: list[tuple[str, str, dict[str, Any], str, str]] = [
            ("typo", "enlist", {"members": [member()], "memebers": []}, "memebers", "action, members"),
            ("another action", "plan", {"plan": {}, "title": "x"}, "title", "action, plan"),
            ("another action", "title", {"title": "x", "goal": "y"}, "goal", "action, title"),
            ("another action", "status", {"member": "impl-1"}, "member", "action, detail, after"),
            ("two", "kill", {"member": "impl-1", "reason": "r", "x": 1}, "reason, x", "action, member"),
            ("null", "routes", {"optoin": None}, "optoin", "action, member"),
            ("group", "close", {"n": 2, "tasks": []}, "n, tasks", "action, summary"),
        ]
        for label, action, extra, names, accepted in rows:
            with self.subTest(label, action=action):
                self.assert_refused(
                    self.admin({"action": action, **extra}),
                    "validation_error",
                    f'swarm_admin(action="{action}") does not take: {names}.',
                    f"Nothing was changed. Leave it out, or use one of: {accepted}.",
                )
        self.assertIsNone(self.core().get_member(self.sid, "new-1"))

    def test_a_field_of_a_member_too(self) -> None:
        for spec, names in ((member(breif="x"), "breif"), (member(kind="a", model="b"), "kind, model")):
            with self.subTest(names):
                self.assert_refused(
                    self.admin({"action": "enlist", "members": [member("fine-1"), spec]}),
                    "validation_error",
                    f"members[1] does not take: {names}.",
                    "Leave it out, or use one of: name, role, option, workspace_policy, owned_paths, brief, "
                    "thread, task, tasks, n.",
                )
        self.assertIsNone(self.core().get_member(self.sid, "fine-1"))

    def test_the_tools_of_a_member(self) -> None:
        self.checkin("impl-1")
        for tool, args, call, names, accepted in (
            (
                "swarm_post",
                {"text": "x", "channel": "c"},
                "swarm_post",
                "channel",
                "text, refs, key, count, swarm_id, picture",
            ),
            (
                "swarm_read",
                {"member": "rev-1"},
                'swarm_read(action="read")',
                "member",
                "action, since, limit, tail, before_seq, seqs, offset, status, swarm_id",
            ),
            (
                "swarm_read",
                {"action": "status", "since": 1},
                'swarm_read(action="status")',
                "since",
                "action, detail, after, swarm_id",
            ),
            (
                "swarm_read",
                {"action": "checkin", "swarm_id": self.sid, "member": "impl-1", "limit": 5},
                'swarm_read(action="checkin")',
                "limit",
                "action, swarm_id, member",
            ),
        ):
            with self.subTest(call):
                self.assert_refused(
                    self.child(tool, args),
                    "validation_error",
                    f"{call} does not take: {names}.",
                    f"Leave it out, or use one of: {accepted}.",
                )

    def test_a_declared_field_that_is_null_is_a_field_left_out(self) -> None:
        self.assertTrue(self.admin({"action": "status", "title": None, "members": None})["ok"])

    def test_what_the_host_adds_beside_the_arguments_is_not_judged(self) -> None:
        ids = {"session_id": LEAD, "conversation_id": LEAD_CONV, "task_id": "turn-uuid"}
        answer = self.ctx.invoke("swarm_admin", {"action": "status"}, **ids, user_task="x", tool_call_id="c")
        self.assertTrue(answer["ok"], answer)

    def test_every_declared_field_belongs_to_an_action(self) -> None:
        for tool, actions in (("swarm_admin", ADMIN_FIELDS), ("swarm_read", READ_FIELDS)):
            schema = self.ctx.tools[tool].schema["parameters"]["properties"]
            self.assertEqual(set(schema), {"action"}.union(*actions.values()), tool)
        admin, read = (self.ctx.tools[tool].schema["parameters"]["properties"]["action"] for tool in TOOLS)
        self.assertEqual(sorted(admin["enum"]), sorted(ADMIN_FIELDS))
        # Words and no list: a provider that enforces a list would refuse `advice`, which stands only in the
        # brief of a worker, and only where the operator has an advisor.
        self.assertEqual(read, {"type": "string", "description": "read (default), status or checkin"})
        self.assertEqual(set(READ_FIELDS), {"read", "status", "checkin", "advice"})

    def test_long_names_are_cut(self) -> None:
        extra = {f"{'y' * 300}{i}": 1 for i in range(50)}
        answer = self.admin({"action": "status", **extra})
        self.assertIn(f"does not take: {'y' * 40}…, ", answer["message"])
        self.assertIn(" and 45 more.", answer["message"])


class TestNames(RefusalCase):
    def test_each_wrong_name_gets_one_that_can_be_used(self) -> None:
        self.admin({"action": "enlist", "members": [member("gone-2"), member("solo")]})
        self.admin({"action": "kill", "member": "gone-2"})
        for name, error, problem, free, extra in (
            ("impl-1", "conflict", "Member 'impl-1' already exists", "impl-2", {}),
            ("solo", "conflict", "Member 'solo' already exists", "solo-1", {}),
            ("gone-2", "conflict", "'gone-2' was killed and cannot be recycled", "gone-1", {}),
            ("Dr. Foo!", "validation_error", "Invalid member name 'Dr. Foo!'", "dr-foo", {}),
            ("a" * 30, "validation_error", "Invalid member name", "a" * 24, {}),
            ("all", "validation_error", "'all' is reserved", "scout-1", {}),
            ("system", "validation_error", "'system' is reserved", "coder-1", {"option": "code"}),
            ("coordinator", "validation_error", "reserved for the Lead", "scout-2", {}),
            (
                "coordinator-2",
                "validation_error",
                "reserved for the Lead",
                "verifier-1",
                {"role": "verifier"},
            ),
        ):
            wave = [member("other-9"), member(name, **extra)]
            with self.subTest(name=name):
                answer = self.admin({"action": "enlist", "members": wave})
                self.assert_refused(answer, error, problem, f"Use {free}, which is free.")
                self.assertIsNone(self.core().get_member(self.sid, "other-9"))
                added = self.admin({"action": "enlist", "members": [member(free, **extra)]})
                self.assertTrue(added["ok"], added)

    def test_a_name_twice_in_one_call(self) -> None:
        answer = self.admin(
            {"action": "enlist", "members": [member("twin"), member("twin"), member("twin-1")]}
        )
        self.assert_refused(
            answer, "validation_error", "Duplicate member name 'twin'", "Use twin-2, which is free."
        )

    def test_a_route_called_coordinator_gives_no_reserved_name(self) -> None:
        added = self.admin(
            {"action": "enlist", "members": [{"role": "scout", "option": "coordinator", "brief": "Look."}]}
        )
        self.assertEqual([m["name"] for m in added["members"]], ["scout-1"], added)

    def test_an_old_member_with_such_a_name_still_works(self) -> None:
        with closing(sqlite3.connect(self.ctx.db_path)) as conn, conn:
            conn.execute("PRAGMA foreign_keys = OFF")
            for table, column in (("members", "name"), ("cursors", "member")):
                conn.execute(f"UPDATE {table} SET {column} = 'coordinator-2' WHERE {column} = 'impl-1'")
        self.assertTrue(self.checkin("coordinator-2")["ok"])
        self.assertEqual(self.post({"text": "Here."})["author"], "coordinator-2")
        called = self.lead("swarm_post", {"text": "@coordinator-2 go on"})
        self.assertEqual(called["mentions"], ["coordinator-2"])
        self.assertTrue(self.admin({"action": "kill", "member": "coordinator-2"})["ok"])


class TestBriefs(RefusalCase):
    STEP = (
        "Nobody was added. Give each new Member a brief that the whole Board may read: its goal, and when it "
        "is done."
    )

    def test_a_wave_with_a_member_without_one_is_refused_as_a_whole(self) -> None:
        wave = [member("aa-1"), {"name": "bb-1"}, {"role": "scout"}, member("cc-1", brief=" ")]
        before = self.core().get_swarm(self.sid)
        answer = self.admin({"action": "enlist", "members": wave})
        self.assert_refused(
            answer, "validation_error", "No public brief: @bb-1, members[2], @cc-1.", self.STEP
        )
        self.assertEqual(self.core().get_swarm(self.sid), before)
        first = {"action": "start", "title": "Two", "members": [{"name": "aa-1"}]}
        answer = self.lead("swarm_admin", first, session_id="l2", conversation_id="c2")
        self.assert_refused(answer, "validation_error", "No public brief: @aa-1.", self.STEP)
        del first["members"]
        self.assertTrue(self.lead("swarm_admin", first, session_id="l2", conversation_id="c2")["ok"])

    def test_the_schema_asks_for_it(self) -> None:
        item = self.ctx.tools["swarm_admin"].schema["parameters"]["properties"]["members"]["items"]
        self.assertEqual(item["required"], ["brief"])
        self.assertNotIn("ptional", item["properties"]["brief"]["description"])

    def test_a_slot_from_before_the_rule_works_as_it_did(self) -> None:
        self.core().enlist_members(self.sid, [MemberSpec(name="old-1", role="scout")])
        self.assertTrue(self.checkin("old-1", task_id="sa-7-o", session_id="child-o")["ok"])
        self.assertTrue(self.admin({"action": "status", "detail": "full"})["ok"])

    def test_the_ready_enlist_of_a_refused_dispatch_has_room_for_one(self) -> None:
        blocked = self.ctx.fire(
            "pre_tool_call",
            tool_name="delegate_task",
            args={"tasks": [{"goal": f"Secret plan {SECRET}", "group": "g", "option": "code"}]},
            session_id=LEAD,
            task_id="turn",
            conversation_id=LEAD_CONV,
        )
        message = next(answer for answer in blocked if answer)["message"]
        call = json.loads(message.split("members=", 1)[1].splitlines()[0][:-1])
        self.assertEqual(call[0]["brief"], "<placeholder: write its goal, and when it is done>")
        self.assertNotIn(SECRET, message)
        unwritten = self.admin({"action": "enlist", "members": call})
        self.assert_refused(unwritten, "validation_error", "No public brief: @coder-1.", self.STEP)
        call[0]["brief"] = "Write the parser."
        self.assertTrue(self.admin({"action": "enlist", "members": call})["ok"])


class TestMemberRefusals(RefusalCase):
    def test_every_refusal_of_a_read(self) -> None:
        self.checkin("impl-1")
        self.lead("swarm_post", {"text": "0123456789"})
        seqs = 'Use up to 100 post numbers, for example {"seqs": [12, 15]}.'
        offset = 'Use the arguments in next, or read the post from its start with {"seqs": [12]}.'
        since = 'Use the last number you read, for example {"since": 12}.'
        tail = 'Use the number of posts, up to 100, for example {"tail": 10}.'
        before = 'Use the first number you read, for example {"before_seq": 12}.'
        rows: list[tuple[dict[str, Any], str, str]] = [
            ({"action": "poll"}, 'action must be "read", "status" or "checkin"', CORRECT),
            ({"since": -1}, "since must be an integer >= 0", since),
            ({"seqs": "1"}, "seqs must be a list of positive integers", seqs),
            ({"seqs": [2**70]}, "seqs has a number that no post can have", seqs),
            ({"seqs": list(range(1, 102))}, "seqs has 101 different numbers", seqs),
            ({"offset": -1}, "offset must be an integer >= 0", offset),
            ({"offset": 4}, "offset needs since, seqs or before_seq", offset),
            ({"offset": 4, "seqs": [9]}, "offset needs a post that exists", offset),
            (
                {"offset": 10, "seqs": [1]},
                "outside post 1, which has 10 characters",
                offset.replace("12", "1"),
            ),
            ({"tail": 0}, "tail must be an integer >= 1", tail),
            ({"tail": 3, "limit": 3}, "tail is a limit already, so leave limit out", tail),
            ({"before_seq": 0}, "before_seq must be an integer >= 1", before),
            ({"since": 1, "tail": 1}, "are mutually exclusive", "Give one of them."),
            ({"limit": 0}, "limit must be an integer >= 1 and <= 100", CORRECT),
            ({"status": "yes"}, "status must be true or false", CORRECT),
            ({"action": "checkin", "swarm_id": self.sid}, "member is required", CORRECT),
        ]
        self.assert_table(
            lambda _, extra: self.child("swarm_read", extra),
            [(problem, "", args, "validation_error", problem, step) for args, problem, step in rows],
        )

    def test_every_refusal_of_a_post(self) -> None:
        self.checkin("impl-1")
        self.assertTrue(self.post({"text": "First.", "key": "used"})["ok"])
        self.assert_table(
            lambda _, extra: self.post(extra),
            [
                ("no text", "", {"text": " "}, "validation_error", "text is required", CORRECT),
                (
                    "many refs",
                    "",
                    {"text": "x", "refs": list(range(1, 66))},
                    "validation_error",
                    "at most 64 seqs",
                    CORRECT,
                ),
                (
                    "a later post",
                    "",
                    {"text": "x", "refs": [900]},
                    "validation_error",
                    "refs has #900, but this post would be #2 and can only cite an earlier one",
                    "Leave the number out of refs; for an issue or a pull request write "
                    "issue 900 in the text.",
                ),
                (
                    "long key",
                    "",
                    {"text": "x", "key": "k" * 101},
                    "validation_error",
                    "key must have 1 to 100 characters",
                    "Leave it out to post without one.",
                ),
                (
                    "key of another post",
                    "",
                    {"text": "Second.", "key": "used"},
                    "conflict",
                    "This key belongs to your post #1",
                    "Give each new post a new key.",
                ),
                (
                    "unknown name",
                    "",
                    {"text": "@ghost look"},
                    "unknown_name",
                    "Nothing was posted.",
                    "swarm_read(status=true) lists them.",
                ),
            ],
        )

    def test_too_many_posts(self) -> None:
        self.checkin("impl-1")
        for limit, whose in (("AUTHOR_POSTS", "one author can write"), ("BOARD_POSTS", "a Board takes")):
            self.assertTrue(self.post({"text": f"One for {limit}."})["ok"])
            with mock.patch(f"swarm_board.core.post_limit.{limit}", 1):
                answer = self.post({"text": "One more."})
            self.assert_refused(answer, "rate_limited", f"Nothing was stored: {whose}", "after 60 seconds.")
            self.assertEqual(answer["retry_after_seconds"], 60)

    def test_a_page_of_the_status_that_does_not_fit(self) -> None:
        self.checkin("impl-1")
        with mock.patch("swarm_board.hermes.tools.READ_RESULT_BUDGET_CHARS", 50):
            member_answer = self.child("swarm_read", {"action": "status"})
            lead_answer = self.lead("swarm_read", {"action": "status"})
        problem = "This page of the status does not fit in one swarm_read result."
        self.assert_refused(
            member_answer, "too_large", problem, "Ask @coordinator for the part that you need."
        )
        self.assert_refused(
            lead_answer,
            "too_large",
            problem,
            'Call swarm_admin(action="status") with the same detail and after.',
        )


class TestFixRound(RefusalCase):
    """Cases that reviews of the refusals found."""

    POSTS = "Name one of them, or use a link."

    def test_a_check_in_whose_commit_was_lost_may_be_stored(self) -> None:
        self.spawn(session_id="", goal=f"[swarm:{self.sid} member:impl-1] Go.")
        checkin = {"action": "checkin", "swarm_id": self.sid, "member": "impl-1"}
        real = SwarmDB._connect
        with (
            self.assertLogs(LOGGER, "WARNING"),
            mock.patch.object(SwarmDB, "_connect", lambda db: LostCommit(real(db))),
        ):
            answer = self.child("swarm_read", checkin)
        self.assert_refused(
            answer,
            "internal_error",
            "This call failed after its write, which is stored or may be.",
            "Repeat the same Check-in once: it is safe for your own slot. If it fails again, end your turn "
            "and report it in your final answer.",
        )
        bound = self.core().get_member(self.sid, "impl-1")
        self.assertEqual(bound and bound.subagent_id, "sa-0-impl", "the write is in the store")
        again = self.child("swarm_read", checkin)
        self.assertEqual((again["ok"], again["member"]), (True, "impl-1"), again)

    def test_a_large_plan_keeps_the_problem_and_the_limit(self) -> None:
        threads = [
            {"title": f"Thread {i} {'x' * 80}", "tasks": [{"title": f"Task {i}-{j}"} for j in range(5)]}
            for i in range(20)
        ]
        for language, problem, more in (
            ("en", "Workers without a task: @aa-1", " and 90 more."),
            ("pt-BR", "Workers sem tarefa: @aa-1", " e mais 90."),
        ):
            with self.subTest(language):
                self.ctx.set_setting("language", language)
                args = {
                    "action": "start",
                    "title": "Big",
                    "plan": {"threads": threads},
                    "members": [member("aa-1", role="worker")],
                }
                answer = self.lead("swarm_admin", args, session_id="l2", conversation_id="c2")
                self.assert_refused(answer, "validation_error", problem, more)
                self.assertIn("Thread 0 xxx", answer["message"])

    def test_a_long_reference_or_a_long_step_breaks_no_limit(self) -> None:
        self.checkin("impl-1")
        answer = self.post({"text": "x", "refs": [10**2500]})
        self.assert_refused(
            answer,
            "validation_error",
            "refs has a number too large for a post",
            "Leave the number out of refs.",
        )
        answer = self.post({"text": "x", "refs": list(range(900, 960))})
        self.assert_refused(
            answer, "validation_error", "#904 and 55 more, but this post would be #1", "in the text."
        )
        for problem in ("Short problem", "P" * 9000):
            answer = refusal_answer(ValidationError(problem, step="S" * 9000))
            self.assertLessEqual(len(answer["message"]), MAX_REFUSAL_CHARS)
            self.assertTrue(answer["message"].startswith(problem[:500]))
            self.assertIn("S" * 500, answer["message"])

    def test_a_refused_path_is_named_by_its_place(self) -> None:
        for path, reason in (
            ("/private/client/secret.py", "is absolute"),
            ("private/*.py", "is a glob pattern"),
            ("private/../../secret.py", "is outside the checkout"),
            (" ", "is empty"),
        ):
            with self.subTest(path):
                paths = {"workspace_policy": "paths", "owned_paths": ["src", path]}
                answer = self.admin({"action": "enlist", "members": [member("new-1", **paths)]})
                self.assert_refused(
                    answer,
                    "validation_error",
                    f"owned_paths[1] of @new-1 {reason}",
                    "Write it from the root of the checkout, for example src/parser.py.",
                )
                self.assertNotIn("secret", answer["message"])
                self.assertNotIn("private", answer["message"])

    def test_a_member_of_start_hears_what_start_takes(self) -> None:
        for field in ("thread", "task", "breif"):
            args = {"action": "start", "title": "Two", "members": [member("aa-1", **{field: "Core"})]}
            answer = self.lead("swarm_admin", args, session_id="l2", conversation_id="c2")
            self.assert_refused(
                answer,
                "validation_error",
                f"members[0] of start does not take: {field}.",
                "or use one of: name, role, option, workspace_policy, owned_paths, brief, tasks, n. "
                "To give a Member a task at start, name it as owner in the plan.",
            )
        args["members"] = [member("aa-1", thread=None, task=None)]
        self.assertTrue(self.lead("swarm_admin", args, session_id="l2", conversation_id="c2")["ok"])

    def test_a_read_with_a_field_of_the_status_lists_its_own_fields(self) -> None:
        self.checkin("impl-1")
        self.assert_refused(
            self.child("swarm_read", {"detail": "full"}),
            "validation_error",
            'swarm_read(action="read") does not take: detail. Nothing was changed. Leave it out, or use one '
            "of: action, since, limit, tail, before_seq, seqs, offset, status, swarm_id.",
            'detail and after go with the status alone: swarm_read(action="status").',
        )

    def test_an_empty_name_gets_one_that_is_free(self) -> None:
        self.admin({"action": "enlist", "members": [member("coder-1")]})
        for language, step in (
            ("en", "Use coder-2, which is free, or leave name out."),
            ("pt-BR", "Use coder-2, que está livre, ou omita name."),
        ):
            self.ctx.set_setting("language", language)
            for name in ("", "  ", None, 7):
                with self.subTest(language, name=name):
                    wave = [member("fine-1"), member(name, option="code")]  # type: ignore[arg-type]
                    answer = self.admin({"action": "enlist", "members": wave})
                    self.assert_refused(answer, "validation_error", "members[1].name", step)
        self.assertTrue(self.admin({"action": "enlist", "members": [member("coder-2")]})["ok"])

    def test_evidence_that_no_board_can_have_says_which_posts_exist(self) -> None:
        self.lead("swarm_post", {"text": "One."})
        for ref, problem in (
            (0, "evidence[0].ref: #0 is not a post on this Board"),
            (-3, "evidence[0].ref: #-3 is not a post on this Board"),
            (10**2500, "evidence[0].ref: a number too large for a post"),
            ("1", "evidence[0].ref must be a positive integer"),
        ):
            for decision in ({**DECISION}, {"id": "D1"}):
                with self.subTest(ref=str(ref)[:9], keys=len(decision)):
                    if "id" in decision and not self.core().list_decisions(self.sid):
                        self.admin({"action": "ask", "decision": DECISION})
                    head = self.head_seq()
                    fields = {**decision, "evidence": [{"kind": "post", "ref": ref}]}
                    answer = self.admin({"action": "ask", "decision": fields})
                    step = f"The posts of this Board are #1 to #{head}. {self.POSTS}"
                    self.assert_refused(answer, "validation_error", problem, step)


class TestIdentityRefusals(RefusalCase):
    def refuse(self, answer: dict[str, Any], error: str, problem: str) -> None:
        self.assert_refused(answer, error, problem, IDENTITY)

    def test_none_of_them_helps_to_become_somebody_else(self) -> None:
        self.checkin("impl-1")
        self.spawn(task_id="sa-1-b", session_id="child-b")
        checkin = {"action": "checkin", "swarm_id": self.sid, "member": "impl-1"}

        def as_b(args: dict[str, Any], **ids: Any) -> dict[str, Any]:
            who = {"session_id": "child-b", "conversation_id": LEAD_CONV, "task_id": "sa-1-b", **ids}
            return self.ctx.call_as_child("swarm_read", args, **who)

        self.refuse(as_b(checkin), "conflict", "is already owned by another live task")
        self.refuse(as_b({**checkin, "member": "ghost"}), "not_found", "Member 'ghost' not found")
        self.refuse(as_b({**checkin, "swarm_id": "sw_nope"}), "not_found", "Swarm 'sw_nope' not found")
        self.refuse(as_b({**checkin, "member": "coordinator"}), "authorization_error", "as coordinator")
        self.refuse(as_b(checkin, conversation_id="other"), "authorization_error", "lineage does not match")
        self.assert_refused(
            as_b(checkin, task_id="sa-9-x"),
            "authorization_error",
            "was not started directly",
            "Report back to whoever started you instead.",
        )
        self.refuse(as_b(checkin, task_id=""), "forbidden", "checkin is only for delegated children")
        self.refuse(self.lead("swarm_read", checkin), "forbidden", "checkin is only for delegated children")
        self.refuse(as_b({}, session_id="", task_id=""), "forbidden", "without runtime task_id")
        self.refuse(self.post({"text": "x"}, conv="other"), "authorization_error", "lineage does not match")
        self.refuse(self.post({"text": "x", "swarm_id": "sw_x"}), "authorization_error", "swarm_id 'sw_x'")
        self.admin({"action": "kill", "member": "impl-1"})
        self.refuse(self.post({"text": "x"}), "authorization_error", "was killed")

    def test_a_slot_that_a_check_in_cannot_take(self) -> None:
        self.assertTrue(self.checkin("impl-1")["ok"])
        self.core().finish_member_run("child-impl")
        self.spawn(task_id="sa-1-b", session_id="child-b")
        as_b = {"task_id": "sa-1-b", "session_id": "child-b"}
        checkin = {"action": "checkin", "swarm_id": self.sid, "member": "impl-1"}
        self.refuse(self.child("swarm_read", checkin, **as_b), "conflict", "'impl-1' already ran under task")
        self.assert_refused(
            self.child("swarm_read", {**checkin, "member": "rev-1"}, **as_b),
            "authorization_error",
            "Your task was dispatched without a marker. You hold no slot.",
            "Say so in your final answer.",
        )
        self.ctx.set_setting("language", "pt-BR")
        self.assert_refused(
            self.child("swarm_read", {**checkin, "member": "rev-1"}, **as_b),
            "authorization_error",
            "O Lead enviou sua tarefa sem marcador. Você não tem vaga.",
            "Informe isso na resposta final.",
        )
        self.admin({"action": "kill", "member": "rev-1"})
        self.refuse(
            self.child("swarm_read", {**checkin, "member": "rev-1"}, **as_b),
            "conflict",
            "'rev-1' is killed and cannot be claimed",
        )

    def test_a_task_in_the_wrong_slot_is_sent_only_to_its_own(self) -> None:
        self.spawn(task_id="sa-1-b", session_id="", goal=f"[swarm:{self.sid} member:rev-1] Review.")
        checkin = {"action": "checkin", "swarm_id": self.sid, "member": "impl-1"}
        own = f'swarm_read(action="checkin", swarm_id="{self.sid}", member="rev-1").'
        as_b = {"task_id": "sa-1-b", "session_id": "child-b"}
        self.assert_refused(
            self.child("swarm_read", checkin, **as_b),
            "authorization_error",
            "This is not your slot.",
            f"Check in to your assigned slot with {own}",
        )
        self.ctx.set_setting("language", "pt-BR")
        self.assert_refused(
            self.child("swarm_read", checkin, **as_b),
            "authorization_error",
            "Esta vaga não é sua.",
            f"Faça Check-in na sua vaga com {own}",
        )

    def test_a_child_that_calls_swarm_admin_is_sent_to_the_lead(self) -> None:
        self.assert_refused(
            self.child("swarm_admin", {"action": "status"}),
            "forbidden",
            "swarm_admin is restricted to the Lead session",
            "A Member asks @coordinator with swarm_post for what it needs and goes on with its task. "
            "Any other subagent says it in its final answer.",
        )

    def test_a_lead_without_a_session_reports_it(self) -> None:
        for tool, args in (("swarm_admin", {"action": "status"}), ("swarm_post", {"text": "x"})):
            answer = self.ctx.invoke(tool, args, task_id="u-1", session_id="")
            self.assert_refused(
                answer,
                "validation_error",
                "session_id",
                "No argument can supply it: report it to the operator.",
            )


class TestFailuresOfTheStore(RefusalCase):
    def test_busy_unknown_result_and_bad_input_are_three_answers(self) -> None:
        with mock.patch.object(
            SwarmBoard, "update_plan", side_effect=BusyTimeoutError("busy on /srv/private/x hunter2")
        ):
            busy = self.admin({"action": "plan", "plan": {}})
        self.assert_refused(
            busy,
            "busy",
            "The store of the Board is busy. Nothing was stored.",
            "Go on with other work and repeat the call once later. Do not repeat it in a loop.",
        )
        with (
            self.assertLogs(LOGGER, "WARNING"),
            mock.patch.object(SwarmBoard, "list_members", side_effect=RuntimeError(SECRET)),
        ):
            stored = self.admin({"action": "plan", "plan": {"threads": [{"title": "Core", "tasks": []}]}})
        self.assert_refused(
            stored,
            "internal_error",
            "This call failed after its write, which is stored or may be.",
            'Look with swarm_admin(action="status") before you repeat it.',
        )
        self.assert_refused(
            self.admin({"action": "plan", "plan": 7}),
            "validation_error",
            "plan must be a JSON object",
            CORRECT,
        )

    def test_an_error_at_the_commit_says_that_the_post_may_be_there(self) -> None:
        self.checkin("impl-1")
        real = SwarmDB._connect

        with (
            self.assertLogs(LOGGER, "WARNING"),
            mock.patch.object(SwarmDB, "_connect", lambda db: LostCommit(real(db))),
        ):
            answer = self.post({"text": "Is this stored?"})
        self.assert_refused(
            answer,
            "internal_error",
            "This call failed after its write, which is stored or may be.",
            "Look with swarm_read(tail=5) before you repeat it. A call with a key can be repeated unchanged.",
        )

    def test_a_commit_that_was_rolled_back_stored_nothing(self) -> None:
        self.checkin("impl-1")
        real = SwarmDB._connect

        class RefusedCommit:
            """A connection whose COMMIT is refused and leaves the transaction open, as on a full disk."""

            def __init__(self, conn: sqlite3.Connection) -> None:
                self.conn = conn

            def __getattr__(self, name: str) -> Any:
                return getattr(self.conn, name)

            def execute(self, sql: str, *args: Any) -> Any:
                if sql == "COMMIT":
                    raise sqlite3.OperationalError(f"database or disk is full {SECRET}")
                return self.conn.execute(sql, *args)

        before = self.head_seq()
        with (
            self.assertLogs(LOGGER, "WARNING"),
            mock.patch.object(SwarmDB, "_connect", lambda db: RefusedCommit(real(db))),
        ):
            answer = self.post({"text": "Is this stored?"})
        self.assert_refused(
            answer,
            "internal_error",
            "This call failed inside the plugin. Nothing was stored.",
            "Repeat the call once. If it fails again, report it and go on with other work.",
        )
        self.assertEqual(self.head_seq(), before)

    def test_a_rolled_back_write_is_said_to_be_not_stored(self) -> None:
        failing = mock.patch(
            "swarm_board.core.board._record_plan_events", side_effect=sqlite3.OperationalError(SECRET)
        )
        with self.assertLogs(LOGGER, "WARNING"), failing:
            answer = self.admin({"action": "plan", "plan": {}})
        self.assert_refused(
            answer,
            "internal_error",
            "This call failed inside the plugin. Nothing was stored.",
            "Repeat the call once. If it fails again, report it and go on with other work.",
        )

    def test_a_store_that_cannot_be_used_is_for_the_operator(self) -> None:
        with closing(sqlite3.connect(self.ctx.db_path)) as conn:
            conn.execute("PRAGMA user_version = 99")
        answer = self.admin({"action": "status"})
        self.assert_refused(
            answer,
            "board_error",
            "user_version=99",
            "Report it to the operator. Do not delete or replace the store.",
        )

    def test_a_store_that_cannot_be_made_is_refused_without_its_path(self) -> None:
        self.ctx.db_path.unlink()
        with mock.patch("os.link", side_effect=OSError(1, "Operation not permitted")):
            answer = self.admin({"action": "start", "title": "New"})
        self.assert_refused(
            answer,
            "board_error",
            "Cannot create the database: this filesystem does not support hard links.",
            "Report it to the operator. Do not delete or replace the store.",
        )

    def test_a_refusal_of_a_later_change_cannot_come_without_a_step(self) -> None:
        for kind, error, step in (
            (ValidationError, "validation_error", CORRECT),
            (ConflictError, "conflict", LOOK),
            (NotFoundError, "not_found", LOOK),
            (AuthorizationError, "authorization_error", IDENTITY),
            (
                SwarmBoardError,
                "board_error",
                "Report it to the operator. Do not delete or replace the store.",
            ),
        ):
            with (
                self.subTest(error),
                mock.patch.object(SwarmBoard, "update_plan", side_effect=kind("Something new")),
            ):
                self.assert_refused(
                    self.admin({"action": "plan", "plan": {}}), error, "Something new. ", step
                )

    def test_a_long_problem_is_cut_and_the_step_stays(self) -> None:
        answer = self.admin({"action": "kill", "member": "x" * 9000})
        self.assert_refused(answer, "not_found", "Member 'xxx", LIVE_NAMES)
        self.assertGreater(len(answer["message"]), MAX_REFUSAL_CHARS - 10)


if __name__ == "__main__":
    unittest.main()
