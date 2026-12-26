"""A recorded Swarm and a client that polls it in parts: the steps behind the tests of `parts`.

The pane's own test runs this module, which prints the recording, and replays it.
"""

from __future__ import annotations

import json
import os
import sqlite3
import tempfile
from collections.abc import Callable, Iterator
from contextlib import closing, contextmanager
from pathlib import Path
from typing import Any
from unittest import mock

from swarm_board.api import parts
from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core.advice import Ended, claim, finish
from swarm_board.core.board import MemberDispatch, RunModelReport, SwarmBoard
from swarm_board.core.call_notice import find_open_run
from swarm_board.core.decisions import AnswerItem, validate_image
from swarm_board.core.lead_activity import LeadState, busy_record, store_lead_record
from swarm_board.core.models import (
    COORDINATOR_NAME,
    MemberSpec,
    MessageDraft,
    ReadQuery,
    RunBinding,
    SwarmSpec,
)
from swarm_board.core.task_counts import TaskCount

T0 = 1_700_000_000
RECORDED_ROWS_PER_PART = 2
ROW_KEYS = ("members", "runs", "verdicts")
VALUE_KEYS = ("plan", "thread_times")


class PartsClient:
    """What the pane does with `parts`: it names the tokens it holds and joins the answer to them."""

    def __init__(self, ctx: ApiContext, swarm_id: str) -> None:
        self.ctx = ctx
        self.path = f"/swarms/{swarm_id}"
        self.held: list[dict[str, Any]] = []
        self.rev = self.last_seq = 0
        self.query: dict[str, str] = {}
        self.answer: dict[str, Any] = {}

    def get(self, **query: str) -> dict[str, Any]:
        response = dispatch(self.ctx, "GET", self.path, query)
        assert response.status == 200, response.body
        return json.loads(json.dumps(response.body))  # type: ignore[no-any-return]

    def ask(self, **query: str) -> dict[str, Any]:
        """Ask with the tokens held, keep what came, and give the answer in the shape of a full one."""
        self.query = {**query, "parts": ".".join(part["token"] for part in self.held)}
        self.answer = self.get(**self.query)
        if not self.answer["unchanged"]:
            own = {part["token"]: part for part in self.held}
            self.held = [own[part] if isinstance(part, str) else part for part in self.answer["parts"]]
            self.rev, self.last_seq = self.answer["rev"], self.answer["head_seq"]
        return {**self.answer, **self.sections()}

    def poll(self) -> dict[str, Any]:
        return self.ask(rev=str(self.rev), since=str(self.last_seq))

    def came(self) -> list[str]:
        """The keys of the parts that the last answer brought."""
        return sorted({part["key"] for part in self.answer.get("parts", []) if isinstance(part, dict)})

    def sections(self) -> dict[str, Any]:
        rows: dict[str, dict[int, Any]] = {key: {} for key in ("overview.members", *ROW_KEYS)}
        values = {part["key"]: part["value"] for part in self.held if "value" in part}
        for part in self.held:
            if "rows" in part:
                rows[part["key"]].update(zip(part["at"], part["rows"], strict=True))
        lists = {key: [placed[at] for at in range(len(placed))] for key, placed in rows.items()}
        return {
            "overview": {"members": lists["overview.members"], **values["overview"]},
            **{key: lists[key] for key in ROW_KEYS},
            **{key: values[key] for key in VALUE_KEYS},
            **{key: values[key] for key in ("member_groups", "task_counts", "pictures") if key in values},
        }


class Story:
    """The Swarm: fourteen steps of ordinary work, then only time, then the close."""

    def __init__(self, db_path: Path) -> None:
        self.now = T0
        self.board = SwarmBoard(db_path, clock=lambda: self.now)
        self.ctx = ApiContext(db_path=db_path, config_reader=lambda: self.config, clock=lambda: self.now)
        self.config: dict[str, Any] = {}
        tasks = {"Engine": {"id": "t-1", "title": "Parts", "owner": "impl-1"}}
        tasks["Pane"] = {"id": "t-2", "title": "Join", "owner": "impl-2"}
        plan = {
            "threads": [{"id": f"th-{title}", "title": title, "tasks": [tasks[title]]} for title in tasks]
        }
        self.sid = self.board.create_swarm(
            SwarmSpec(
                title="Recorded Swarm",
                goal="Send what changed",
                lead_session_id="lead-1",
                lead_conversation_id="conv-1",
                plan=plan,
                members=(
                    MemberSpec(name="impl-1", brief="Build the parts with @rev-1"),
                    MemberSpec(name="impl-2", brief="Join them"),
                    MemberSpec(name="rev-1", role="verifier", brief="Verify @impl-1"),
                    MemberSpec(name="scout-1", role="scout"),
                ),
            )
        ).id

    def start(self, name: str, run: int = 1) -> None:
        task = f"sa-{name}-{run}"
        self.board.record_member_dispatches(self.sid, (MemberDispatch(member=name, subagent_id=task),))
        self.board.bind_member_run(self.sid, name, RunBinding(task, f"cs-{name}-{run}"))
        self.board.record_run_models(self.sid, (RunModelReport(subagent_id=task, model="model-a"),))

    def stop(self, name: str, run: int = 1, status: Any = "completed") -> None:
        self.board.finish_member_run(f"cs-{name}-{run}", end_status=status)

    def post(self, author: str, text: str) -> None:
        self.board.post_message(self.sid, MessageDraft(author=author, text=text))

    def count(self, author: str, done: int) -> None:
        count = TaskCount(done, 4, "parts")
        self.board.post_message(self.sid, MessageDraft(author=author, text=f"{done} of them", count=count))

    def lead(self, state: LeadState) -> None:
        """The turn of the Lead moves: one row, updated in place, and no revision."""
        record = busy_record(state, self.now, pid=os.getpid(), gateway_pid=None)
        store_lead_record(self.board.db, "lead-1", record)

    def show_picture(self, author: str, text: str, caption: str) -> None:
        picture = validate_image({"data": b"\xff\xd8\xff", "caption": caption}, "picture")
        draft = MessageDraft(author=author, text=text)
        self.board.post_once(self.sid, draft, None, lambda *_: {}, picture=picture)

    def read(self, name: str) -> None:
        self.board.read_messages(self.sid, reader=name, query=ReadQuery(limit=100))

    def wait(self, seconds: int) -> None:
        self.now += seconds

    def ask_decision(self) -> None:
        options: Any = [{"key": key, "label": key, "consequence": "It works."} for key in "AB"]
        fields: dict[str, Any] = {"title": "Which?", "summary": "Pick one.", "options": options}
        fields["recommendation"] = {"option": "A", "why": "It is small."}
        self.board.ask_decision(self.sid, fields)

    def fail(self, name: str) -> None:
        self.start(name)
        self.stop(name, status="failed")

    def ask(self, name: str) -> None:
        self.start(name)
        self.post(name, "Which way?")

    def name_model(self, name: str, run: int, model: str) -> None:
        """Hermes tells which model answered: that writes to the History alone."""
        task, session = f"sa-{name}-{run}", f"cs-{name}-{run}"
        run_id = next(r.id for r in self.board.list_member_runs(self.sid) if r.child_session_id == session)
        names = {"reported_by_host": model}
        self.board.record_answer_names(self.sid, task, session, names, run_id=run_id)

    def use_tool(self, name: str) -> None:
        self.board.record_tool_activity(self.sid, f"sa-{name}-1", f"cs-{name}-1", "run")

    def ask_advice(self, name: str, run: int = 1) -> Callable[..., None]:
        """A call for advice goes out. Gives what writes its end: a result, and the model that answered."""
        db = self.board.db
        open_run = db.read(lambda conn: find_open_run(conn, self.sid, f"sa-{name}-{run}"))
        assert open_run is not None
        row = db.write_transaction(lambda conn: claim(conn, open_run, self.now)).row
        assert row is not None

        def end(result: str, model: str | None = None) -> None:
            db.write_transaction(lambda conn: finish(conn, open_run, row, Ended(result, 4, model, 5, 1)))

        return end

    def steps(self) -> Iterator[tuple[str, Callable[[], object]]]:
        yield "the first read", lambda: None
        yield "a Member starts", lambda: self.start("impl-1")
        yield "a tool runs", lambda: self.use_tool("impl-1")
        yield "a post", lambda: self.post("impl-1", "[done] parts ready @rev-1")
        yield "the Run ends", lambda: self.stop("impl-1")
        yield "a read receipt", lambda: self.read("rev-1")
        yield "a verdict", lambda: self.post(COORDINATOR_NAME, "REJECT @impl-1 no-proof")
        yield "a Decision", self.ask_decision
        yield "its answer", lambda: self.board.answer_decisions(self.sid, "b1", [AnswerItem(1, 1, "A", None)])
        yield "a Run that fails", lambda: self.fail("impl-2")
        yield "a retirement", lambda: self.board.kill_member(self.sid, "scout-1")
        yield (
            "a new Member",
            lambda: self.board.enlist_members(self.sid, (MemberSpec(name="impl-3", brief="Help @impl-2"),)),
        )
        yield "another retirement", lambda: self.board.kill_member(self.sid, "impl-2")
        shorter = {"threads": [{"id": "th-c", "title": "Ship"}]}
        yield "a Plan change", lambda: self.board.update_plan(self.sid, shorter)
        yield "nothing", lambda: None
        yield "a question", lambda: self.ask("impl-3")
        yield "time to unconfirmed", lambda: self.wait(31 * 60)
        yield "the Run ends late", lambda: self.stop("impl-3")
        yield "time to a Stall", lambda: self.wait(11 * 60)
        yield "the close", lambda: self.board.close_swarm(self.sid)

    def play(self, *, counts: bool = False) -> Iterator[str]:
        """Take each step; the caller looks at the Swarm after it. `counts` adds posts that count units."""
        done = 4
        for name, act in self.steps():
            act()
            yield name
            self.wait(5)
            if counts and name in ("a post", "the Run ends", "its answer"):
                done -= 1
                self.count("impl-1", done)
                yield f"{done} of 4 parts"
                self.wait(5)


@contextmanager
def _fixed_story() -> Iterator[tuple[Story, PartsClient]]:
    """A Story with the same names in each recording, and its client."""
    count = iter(range(1, 1000))

    def token_hex(size: int) -> str:
        return f"{next(count):0{size * 2}x}"

    with (
        tempfile.TemporaryDirectory(prefix="swarm-board-story-", dir="/var/tmp") as folder,
        mock.patch("swarm_board.core.board.secrets.token_hex", side_effect=token_hex),
        mock.patch("swarm_board.core.plan_state.secrets.token_hex", side_effect=token_hex),
        mock.patch.object(parts, "ROWS_PER_PART", RECORDED_ROWS_PER_PART),
    ):
        story = Story(Path(folder) / "swarm.db")
        yield story, PartsClient(story.ctx, story.sid)


def record(*, counts: bool = False) -> list[dict[str, Any]]:
    """Each step of the Story: what the pane asks, what the engine answers, and the full answer then."""
    with _fixed_story() as (story, client):
        steps = []
        for name in story.play(counts=counts):
            if client.held:
                client.poll()
            else:
                client.ask()
            steps.append(
                {
                    "step": name,
                    "now": story.now,
                    "query": client.query,
                    "answer": client.answer,
                    "full": client.get(),
                    "list": dispatch(story.ctx, "GET", "/swarms", {}).body,
                }
            )
        return steps


def record_rewind() -> list[dict[str, Any]]:
    """A backup comes back under an open pane, and a read receipt brings the revision to the number it had."""

    def step(name: str) -> dict[str, Any]:
        lists = dispatch(story.ctx, "GET", "/swarms", {}).body
        return {"step": name, "query": client.query, "answer": client.answer, "list": lists}

    with _fixed_story() as (story, client):
        next(name for name in story.play() if name == "a post")
        backup = story.ctx.db_path.with_name("backup.db")
        copy_store(story.ctx.db_path, backup)
        story.post("impl-1", "Written after the backup")
        client.ask()
        steps = [step("before")]
        copy_store(backup, story.ctx.db_path)
        story.read("rev-1")
        client.poll()
        steps.append(step("after"))
        story.post("impl-1", "Written after the restore")
        client.poll()
        return [*steps, step("a post")]


def record_advice() -> list[dict[str, Any]]:
    """A Member asks for advice and gets it while a pane is open. Neither write changes the revision."""

    def step() -> dict[str, Any]:
        lists = dispatch(story.ctx, "GET", "/swarms", {}).body
        return {"now": story.now, "query": client.query, "answer": client.answer, "list": lists}

    with _fixed_story() as (story, client):
        story.start("impl-1")
        client.ask()
        steps = [step()]
        end = story.ask_advice("impl-1")
        client.poll()
        steps.append(step())
        end("answered", "big")
        client.poll()
        return [*steps, step()]


def copy_store(source: Path, target: Path) -> None:
    with closing(sqlite3.connect(source)) as old, closing(sqlite3.connect(target)) as new:
        old.backup(new)


if __name__ == "__main__":
    print(json.dumps({"story": record(), "rewind": record_rewind()}))
