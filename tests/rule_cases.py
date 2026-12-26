"""Plays the stories of tests/fixtures/rule-cases.json on the real engine and records its answers.

`python3 -m tests.rule_cases` writes tests/fixtures/rule-answers.json again. Run it when the engine answers a
story in a new way on purpose, and read the difference: the expected values of the stories stay by hand.
"""

from __future__ import annotations

import json
import tempfile
from collections.abc import Iterable, Mapping
from pathlib import Path
from typing import Any

from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core.board import SwarmBoard
from swarm_board.core.decisions import AnswerItem, CheckItem, ContextItem
from swarm_board.core.models import MemberSpec, MessageDraft, RunBinding, SwarmSpec
from swarm_board.core.plan_state import derive_plan, owner_state

FIXTURES = Path(__file__).parent / "fixtures"
CASES_PATH = FIXTURES / "rule-cases.json"
ANSWERS_PATH = FIXTURES / "rule-answers.json"
T0 = 1_800_000_000

# The recorded answer keeps what a rule reads. A field that a rule does not read may come and go.
_KEEP: dict[str, tuple[str, ...]] = {
    "members": ("name", "role", "option_hint", "run_state", "created_at", "killed_at"),
    "runs": ("id", "member", "started_at", "ended_at", "end_status"),
    "messages": ("seq", "author", "kind", "text", "mentions", "mention_all", "refs", "created_at"),
    "decisions": ("n", "status", "rev", "context", "check"),
}
_KEEP_ROW = (
    *("name", "role", "run_state", "status", "rule", "state", "state_reason", "verdict", "waiting_on"),
    *("unread_mentions", "last_post_seq", "reason", "evidence_seq", "next_actor", "failure_kind"),
)
_QUESTION: dict[str, Any] = {
    "title": "Which format?",
    "summary": "Pick how the list is stored.",
    "recommendation": {"option": "A", "why": "It is shorter."},
    "options": [
        {"key": "A", "label": "Lines", "consequence": "One line for each entry."},
        {"key": "B", "label": "Table", "consequence": "One row for each entry."},
    ],
}


def load_cases() -> list[dict[str, Any]]:
    cases: list[dict[str, Any]] = json.loads(CASES_PATH.read_text(encoding="utf-8"))["cases"]
    return cases


class _Story:
    """One Swarm of its own Lead, moved by the steps of a case."""

    def __init__(self, db_path: Path, case: Mapping[str, Any]) -> None:
        self.name = case["case"]
        self.now = float(T0)
        self.db_path = db_path
        self.board = SwarmBoard(db_path, clock=lambda: self.now)
        self.sid = self.board.create_swarm(
            SwarmSpec(
                title="Story",
                lead_session_id=f"lead of {self.name}",
                lead_conversation_id=f"conversation of {self.name}",
                plan=case.get("plan"),
                members=tuple(
                    MemberSpec(m["name"], m.get("role", "worker"), m.get("route"), brief=m.get("brief"))
                    for m in case["members"]
                ),
            )
        ).id
        for second, verb, *args in case["steps"]:
            self.now = float(T0 + second)
            self._step(verb, args)
        self.now = float(T0 + case.get("now", case["steps"][-1][0]))

    def _step(self, verb: str, args: list[Any]) -> None:  # noqa: PLR0912 - one branch for each verb
        board, sid = self.board, self.sid
        batch = f"batch-{self.now}"
        if verb == "run":
            board.bind_member_run(sid, args[0], RunBinding(f"{sid}-{args[0]}", f"{sid}-{args[0]}"))
        elif verb == "stop":
            status: Any = args[1] if len(args) > 1 else "completed"
            board.finish_member_run(f"{sid}-{args[0]}", end_status=status)
        elif verb == "post":
            board.post_message(sid, MessageDraft(author=args[0], text=args[1]))
        elif verb == "enlist":
            board.enlist_members(sid, (MemberSpec(args[0]),))
        elif verb == "retire":
            board.kill_member(sid, args[0])
        elif verb == "ask":
            board.ask_decision(sid, _QUESTION)
        elif verb == "revise":
            board.revise_decision(
                sid, args[0], {**_QUESTION, "summary": "Pick how the short list is stored."}
            )
        elif verb == "context":
            board.request_context(sid, batch, ContextItem(args[0], 1, note="Who reads the list?"))
        elif verb == "check":
            board.request_checks(sid, batch, (CheckItem(args[0], 1),))
        elif verb == "holds":
            board.confirm_decision(sid, args[0], "Nothing changed.")
        elif verb == "answer":
            board.answer_decisions(sid, batch, (AnswerItem(args[0], 1, "A"),))
        elif verb == "withdraw":
            board.withdraw_decision(sid, args[0], "Not needed.")
        else:
            raise ValueError(f"unknown verb {verb!r}")

    def get(self, path: str) -> dict[str, Any]:
        context = ApiContext(db_path=self.db_path, config_reader=lambda: None, clock=lambda: self.now)
        answer = dispatch(context, "GET", f"/swarms/{self.sid}{path}", {})
        if answer.status != 200:
            raise AssertionError(answer.body)
        return answer.body


def _only(rows: Iterable[Mapping[str, Any]], keys: tuple[str, ...]) -> list[dict[str, Any]]:
    return [{key: row[key] for key in keys if key in row} for row in rows]


def _owner(names: tuple[str, ...]) -> Any:
    return list(names) if len(names) > 1 else next(iter(names), None)


def _threads(detail: Mapping[str, Any]) -> list[Any]:
    """Each Plan thread as [title, state, [[owner, state of the task], ...]]; a list for several owners."""
    states = {
        row["name"]: owner_state(row["status"], row["state"], (row["verdict"] or {}).get("kind"))
        for row in detail["overview"]["members"]
    }
    return [
        [thread.title, thread.state, [[_owner(task.owners), task.status] for task in thread.tasks]]
        for thread in derive_plan(detail["plan"], states)
    ]


def _play(db_path: Path, case: Mapping[str, Any]) -> dict[str, Any]:
    story = _Story(db_path, case)
    detail = story.get("")
    lists = {**detail, "decisions": story.get("/decisions")["decisions"]}
    answer: dict[str, Any] = {
        "now": int(story.now),
        "plan": detail["plan"],
        "threads": _threads(detail),
        "overview": _only(detail["overview"]["members"], _KEEP_ROW),
        "verdicts": detail["verdicts"],
        "open_decisions": detail["open_decisions"],
        **{name: _only(lists[name], keys) for name, keys in _KEEP.items()},
    }
    for number, run in enumerate(answer["runs"], 1):
        run["id"] = number  # the store counts the Runs of all its Swarms
    # An older engine: the answer as it was before these fields.
    for field in case.get("without", ()):
        answer.pop(field, None)
        for row in answer["overview"]:
            row.pop(field, None)
    return answer


def play_all() -> dict[str, dict[str, Any]]:
    """What the engine answers to the pane at the end of each story, with the fields that the rules read."""
    with tempfile.TemporaryDirectory(prefix="swarm-board-rule-cases-", dir="/var/tmp") as folder:
        return {case["case"]: _play(Path(folder) / "swarm.db", case) for case in load_cases()}


def record() -> str:
    """The text of tests/fixtures/rule-answers.json: one line for each story."""
    lines = [
        f"  {json.dumps(name, ensure_ascii=False)}: "
        + json.dumps(answer, ensure_ascii=False, separators=(",", ":"))
        for name, answer in play_all().items()
    ]
    return "{\n" + ",\n".join(lines) + "\n}\n"


if __name__ == "__main__":
    ANSWERS_PATH.write_text(record(), encoding="utf-8")
