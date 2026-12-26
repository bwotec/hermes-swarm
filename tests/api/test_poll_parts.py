"""A poll that names what it holds gets only the parts that changed, and what it joins is the full answer."""

from __future__ import annotations

import json
import os
import sqlite3
import tempfile
import unittest
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path
from types import ModuleType
from typing import Any
from unittest import mock

from swarm_board import register
from swarm_board.api import parts
from swarm_board.api.handlers import dispatch
from swarm_board.core.decisions import AnswerItem, ContextItem
from swarm_board.core.models import COORDINATOR_NAME, ReadQuery
from swarm_board.host_start import LOCK_FILENAME
from tests.hermes.fake_ctx import FakePluginContext

from .poll_story import T0, PartsClient, Story, record_rewind
from .test_http_api import _ShimCase

# What an answer says about itself, not about the Swarm.
ENVELOPE = ("unchanged", "mode", "messages", "has_more", "parts")


def content(answer: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in answer.items() if key not in ENVELOPE}


def named(rows: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    return {row["name"]: row for row in rows}


class _StoryCase(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory(prefix="swarm-board-parts-", dir="/var/tmp")
        self.addCleanup(folder.cleanup)
        # As in a Hermes home, so that the handlers find the time when the host started.
        self.home = Path(folder.name)
        self.db_path = self.home / "plugin-data" / "swarm-board" / "swarm.db"
        self.db_path.parent.mkdir(parents=True)
        self.story = Story(self.db_path)
        self.client = PartsClient(self.story.ctx, self.story.sid)

    def run_sql(self, sql: str, *values: Any) -> None:
        with closing(sqlite3.connect(self.db_path)) as conn, conn:
            self.assertEqual(conn.execute(sql, values).rowcount, 1)

    def host_starts(self, at: int) -> None:
        """What the gateway of Hermes does when it starts. It writes nothing on the Board."""
        lock = self.home / LOCK_FILENAME
        lock.write_text("{}", encoding="utf-8")
        os.utime(lock, (at, at))

    def play_to(self, last: str) -> None:
        """Take the steps of the Story up to `last`, and hold what the pane has then."""
        for name in self.story.play():
            if name == last:
                break
        self.client.ask()


class TestJoinedAnswers(_StoryCase):
    def test_after_each_step_the_joined_answer_is_the_full_one(self) -> None:
        for size, counts in ((1, False), (2, False), (16, False), (2, True)):
            with mock.patch.object(parts, "ROWS_PER_PART", size):
                self.setUp()
                posts: list[int] = []
                for step in self.story.play(counts=counts):
                    with self.subTest(size=size, step=step):
                        joined = self.client.poll() if self.client.held else self.client.ask()
                        full = self.client.get()
                        if joined["unchanged"]:
                            joined |= {key: full[key] for key in ("head_seq", "swarm")}
                        self.assertEqual(content(joined), content(full))
                        posts += [post["seq"] for post in joined.get("messages", [])]
                self.assertEqual(posts, list(range(1, full["head_seq"] + 1)))


@dataclass(frozen=True)
class Fact:
    """Another `value` for a stored fact, and exactly the parts that must come back for it. No parts: it is
    in the fields that every answer has. `where` picks the row when not that of ROWS shows the fact."""

    value: Any
    keys: tuple[str, ...] = ()
    where: str = ""


class Unseen(Fact):
    """A stored fact that no detail shows, so no poll has to bring it."""


GENERAL = {"name": "general", "model": "model-a", "description": "Any work", "provider": "p"}
MODEL_ROUTES = {
    "backend": "model_map",
    "backends": {"model_map": {"default": "general", "options": [GENERAL]}},
}
# The name of a row, or what ties it to its Swarm: another value is another row.
NAME = None
PLAN = '{"threads":[{"id":"th-Engine","title":"Other"}]}'
MODEL = "id = (SELECT MAX(id) FROM audit_events WHERE action = 'run_model')"
ASKED = json.dumps(
    {"batch": "b9", "rev": 1, "seq": 1, "asked_at": T0, "wants": ["explain"], "note": None, "earlier": []}
)
# Which row of a table the test changes.
ROWS = {
    "swarms": "1",
    "members": "name = 'impl-1'",
    "member_runs": "id = 1",
    "messages": "author = 'impl-1'",
    "cursors": "member = 'rev-1'",
    "read_receipts": "member = 'rev-1'",
    "audit_events": MODEL,
    "plan_keys": "task_key = ''",
    "thread_events": "kind = 'start' AND task_key != ''",
    "decisions": "n = 2",
    "decision_images": "1",
    "post_keys": "1",
    "post_pictures": "1",
}
ROW, COUNTS = "overview.members", "overview"
STORED_FACTS: dict[str, dict[str, Fact | None]] = {
    "swarms": {
        "id": NAME,
        "title": Fact("Renamed"),
        "goal": Fact("Another goal"),
        "plan_json": Fact(PLAN, ("member_groups", "plan", "thread_times")),
        "state": Fact("closed", (ROW,)),
        "lead_session_id": Fact("lead-9"),
        "lead_conversation_id": Fact("conv-9"),
        "surface": Fact("tui"),
        "profile": Fact("work"),
        "head_seq": Fact(99),
        "rev": Fact(999),
        "created_at": Fact(T0 - 5),
        "updated_at": Fact(T0 - 5),
        "closed_at": Fact(T0),
        "thread_times_enabled": Unseen(0),
    },
    "members": {
        "swarm_id": NAME,
        "name": Fact("impl-9", ("members", COUNTS, ROW)),
        "role": Fact("scout", ("members", ROW)),
        "option_hint": Fact("code", ("members",)),
        "workspace_policy": Fact("worktree", ("members",)),
        "owned_paths_json": Fact('["src"]', ("members",)),
        "brief_seq": Fact(2, ("members", ROW)),
        "run_state": Fact("running", ("members", COUNTS, ROW)),
        "subagent_id": Fact("sa-9", ("members",)),
        "child_session_id": Fact("cs-9", ("members",)),
        "killed_at": Fact(T0 + 1, ("members", ROW, "runs")),
        "created_at": Fact(T0 + 5, ("members", ROW)),
        "updated_at": Fact(T0 - 5, ("members",)),
        "manager": Fact("impl-3", ("members", ROW)),
    },
    "member_runs": {
        "id": Fact(99, ("runs",)),
        "swarm_id": NAME,
        "member": Fact("impl-3", ("runs",)),
        "subagent_id": Fact("sa-9", ("runs",)),
        "child_session_id": Fact("cs-9", ("runs",)),
        "delegation_id": Fact("deleg-9", ("runs",)),
        "started_at": Fact(T0 + 90, ("runs", ROW)),
        "ended_at": Fact(T0 + 80, ("runs",)),
        "end_status": Fact("interrupted", ("runs",)),
        "ended_with_unread": Fact(0, ("runs",)),
        "summary_redacted": Fact("edit", (ROW,), "ended_at IS NULL"),
        "requested_option": Fact("code", ("runs",)),
        "last_activity_at": Fact(T0 + 9, ("runs",)),
    },
    "messages": {
        "swarm_id": NAME,
        "seq": NAME,
        "author": Fact("rev-1", ("members", COUNTS, ROW, "verdicts")),
        "kind": Fact("brief", ("members", ROW)),
        "text": Fact("no longer ready", (ROW, "verdicts")),
        "mentions_json": Fact("[]", (ROW,), "author = 'coordinator' AND text LIKE '@rev-1 look%'"),
        "mention_all": Fact(1, (ROW,)),
        "refs_json": Unseen("[1]"),
        "created_at": Fact(T0, (ROW,)),
    },
    "cursors": {
        "swarm_id": NAME,
        "member": Fact("impl-9", (ROW,)),
        "last_read_seq": Fact(99, (ROW,)),
        "updated_at": Unseen(T0),
    },
    "read_receipts": {
        "swarm_id": NAME,
        "member": Fact("impl-1", (ROW,)),
        "seq": Fact(1, (ROW,)),
        "next_offset": Fact(3, (ROW,)),
    },
    "audit_events": {
        "id": Unseen(9999),
        "swarm_id": NAME,
        "at": Unseen(T0),
        "actor": Unseen("someone"),
        "action": Fact("other", ("runs",)),
        "detail_redacted_json": Fact("{}", ("runs",)),
    },
    "plan_keys": {
        "swarm_id": NAME,
        "thread_key": Fact("key-9", ("thread_times",)),
        "task_key": Fact("key-9", ("thread_times",)),
        "position": Fact(9, ("thread_times",)),
        "thread_identity": Unseen("th-9"),
        "task_identity": Unseen("t-9"),
        "task_has_id": Unseen(1),
    },
    "thread_events": {
        "id": Unseen(9999),
        "swarm_id": NAME,
        "thread_key": Fact("key-9", ("thread_times",)),
        "task_key": Fact("key-9", ("thread_times",)),
        "kind": Fact("end", ("thread_times",)),
        "at": Fact(T0, ("thread_times",)),
    },
    "decisions": {
        "swarm_id": NAME,
        "n": Unseen(9),
        "ask_seq": Unseen(1),
        "status": Fact("withdrawn"),
        "rev": Unseen(5),
        "details_md": Unseen("More"),
        "body_json": Unseen("{}"),
        "answer_json": Unseen('{"choice":"B"}', where="n = 1"),
        "answer_seq": Unseen(1, where="n = 1"),
        "batch_key": Fact(ASKED),
        "answered_at": Unseen(T0),
        "withdrawn_at": Unseen(T0),
        "withdraw_reason": Unseen("No."),
        "created_at": Unseen(T0),
        "updated_at": Unseen(T0),
    },
    # A detail does not read these.
    "decision_images": dict.fromkeys(("swarm_id", "n", "k", "mime", "caption", "bytes")),
    "post_keys": dict.fromkeys(("swarm_id", "author", "key", "seq", "answer_json")),
    "post_pictures": {
        "swarm_id": NAME,
        "seq": NAME,
        "caption": Fact("Another caption", ("pictures",)),
        "mime": Unseen("image/webp"),
        "bytes": Fact(None, ("pictures",)),
    },
}


class TestEveryFactHasAToken(_StoryCase):
    def setUp(self) -> None:
        super().setUp()
        self.play_to("another retirement")
        story = self.story
        story.start("impl-3")
        story.use_tool("impl-3")
        story.ask_decision()
        story.show_picture(COORDINATOR_NAME, "@rev-1 look", "The form")
        story.post(COORDINATOR_NAME, "@rev-1 again")
        head = story.board.get_swarm(story.sid)
        assert head is not None
        story.board.read_messages(story.sid, reader="rev-1", query=ReadQuery(seqs=(head.head_seq,)))

    def test_each_stored_fact_that_changes_alone_brings_its_part(self) -> None:
        with closing(sqlite3.connect(self.db_path)) as conn:
            tables = [row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")]
            columns = {
                table: {str(row[1]) for row in conn.execute(f"PRAGMA table_info({table})")}
                for table in tables
                if not table.startswith("sqlite_")
            }
        self.assertEqual({table: set(facts) for table, facts in STORED_FACTS.items()}, columns)
        for table, facts in STORED_FACTS.items():
            for column, fact in facts.items():
                if fact is not None:
                    with self.subTest(fact=f"{table}.{column}"):
                        self.check(table, column, fact)

    def check(self, table: str, column: str, fact: Fact) -> None:
        client = PartsClient(self.story.ctx, self.story.sid)
        before = client.ask()
        with closing(sqlite3.connect(self.db_path)) as conn:
            row, old = conn.execute(
                f"SELECT rowid, {column} FROM {table} WHERE {fact.where or ROWS[table]} LIMIT 1"
            ).fetchone()
        self.assertNotEqual(old, fact.value)
        self.run_sql(f"UPDATE {table} SET {column} = ? WHERE rowid = ?", fact.value, row)
        try:
            joined, full = client.poll(), client.get()
        finally:
            back = fact.value if column == "id" else row
            self.run_sql(f"UPDATE {table} SET {column} = ? WHERE rowid = ?", old, back)
        if isinstance(fact, Unseen):
            self.assertEqual((client.came(), content(full)), ([], content(before)))
            return
        self.assertNotEqual(content(full), content(before), "the fact shows nowhere")
        self.assertEqual(sorted(fact.keys), client.came())
        if not joined["unchanged"]:
            self.assertEqual(content(joined), content(full))


class TestTimeAndSettings(_StoryCase):
    """What no write says: only the clock or the config of Hermes changes, and the revision stays."""

    def setUp(self) -> None:
        super().setUp()
        self.play_to("a question")
        self.assertTrue(self.client.poll()["unchanged"])

    def poll_brings(self, *keys: str) -> dict[str, Any]:
        joined, full = self.client.poll(), self.client.get()
        self.assertEqual(self.client.came(), sorted(keys))
        for key in ("overview", "members", "stall", "stall_episode"):
            self.assertEqual(joined[key], full[key])
        return joined

    def row(self, answer: dict[str, Any], name: str) -> dict[str, Any]:
        rows: list[dict[str, Any]] = [row for row in answer["overview"]["members"] if row["name"] == name]
        return rows[0]

    def test_a_quiet_member_becomes_unconfirmed(self) -> None:
        self.assertEqual(self.row(self.client.poll(), "impl-3")["rule"], "run_active")
        self.story.wait(31 * 60)
        joined = self.poll_brings("overview", "overview.members")
        self.assertEqual(self.row(joined, "impl-3")["rule"], "run_unconfirmed")

    def test_a_question_becomes_old_and_a_stall_begins_and_goes_on(self) -> None:
        self.story.stop("impl-3")
        self.client.poll()
        self.story.wait(9 * 60)
        self.assertEqual(self.client.poll()["stall"]["stalled"], False)
        self.story.wait(2 * 60)
        joined = self.poll_brings("overview", "overview.members")
        self.assertEqual(self.row(joined, "impl-3")["rule"], "unanswered_question")
        self.assertEqual((joined["stall"]["stalled"], joined["stall"]["idle_seconds"]), (True, 11 * 60))
        self.story.wait(60)
        joined = self.poll_brings()
        self.assertTrue(joined["unchanged"])
        self.assertEqual(joined["stall"]["idle_seconds"], 12 * 60)

    def test_a_setting_that_changes_shows_without_a_new_revision(self) -> None:
        settings: dict[str, Any] = {"show_last_action": False}
        self.story.config = {"plugins": {"entries": {"swarm-board": {"settings": settings}}}}
        self.assertNotIn("actions", self.poll_brings("overview", "overview.members")["overview"])
        settings["member_models"] = "main"
        self.story.config["model"] = {"default": "model-a"}
        self.story.config["delegation"] = MODEL_ROUTES
        joined = self.poll_brings("members")
        self.assertEqual({member["option"] for member in joined["members"]}, {None, "general"})
        self.story.wait(31 * 60)
        settings["stall_minutes"] = 60
        joined = self.poll_brings()
        self.assertEqual(joined["stall"]["threshold_seconds"], 3600)
        self.assertEqual(self.row(joined, "impl-3")["rule"], "run_active")


class TestDerivedFacts(_StoryCase):
    """The facts of a row that no column holds as such. Each one changes alone, without a new revision."""

    def setUp(self) -> None:
        super().setUp()
        self.play_to("a Run that fails")
        story = self.story
        story.post(COORDINATOR_NAME, "@all stop")
        story.start("impl-1", 2)
        story.name_model("impl-1", 2, "model-b")
        self.client.poll()

    def change(self, key: str, sql: str, *values: Any) -> tuple[dict[str, Any], dict[str, Any]]:
        """The joined answers before and after one plain write, which must bring the part `key`."""
        before = {**self.client.get(), **self.client.sections()}
        self.run_sql(sql, *values)
        after, full = self.client.poll(), self.client.get()
        self.assertEqual(after["rev"], before["rev"])
        self.assertIn(key, self.client.came())
        self.assertEqual(content(after), content(full))
        return before, after

    def test_the_number_of_posts_of_a_member(self) -> None:
        sql = "UPDATE messages SET kind = 'system' WHERE author = 'impl-1' AND kind = 'post'"
        before, after = (named(a["members"])["impl-1"]["post_count"] for a in self.change("members", sql))
        self.assertEqual((before, after), (1, 0))

    def test_the_model_names_of_a_run_by_who_gave_them(self) -> None:
        renamed = "replace(detail_redacted_json, 'model-b', 'model-c')"
        sql = f"UPDATE audit_events SET detail_redacted_json = {renamed} WHERE action = 'run_model_names'"
        before, after = (a["runs"][-1]["models"] for a in self.change("runs", sql))
        self.assertEqual((before["reported_by_host"], after["reported_by_host"]), ("model-b", "model-c"))

    def test_the_names_that_an_answer_gives_without_a_new_revision(self) -> None:
        self.story.name_model("impl-1", 2, "model-d")
        joined = self.client.poll()
        self.assertEqual(self.client.came(), ["runs"])
        self.assertEqual(joined["runs"][-1]["models"]["reported_by_host"], "model-d")

    def test_the_failure_of_a_member(self) -> None:
        sql = "UPDATE member_runs SET end_status = 'completed' WHERE member = 'impl-2'"
        before, after = (named(a["overview"]["members"])["impl-2"] for a in self.change(ROW, sql))
        self.assertEqual((before["failure_kind"], "failure_kind" in after), ("unknown", False))

    def test_the_place_where_a_late_member_starts(self) -> None:
        sql = "UPDATE members SET created_at = ? WHERE name = 'scout-1'"
        answers = self.change(ROW, sql, self.story.now + 100)
        before, after = (named(a["overview"]["members"])["scout-1"]["unread_mentions"] for a in answers)
        self.assertEqual((before, after), (1, 0))

    def test_a_restart_of_the_host_that_cuts_a_run_and_then_the_clock_alone(self) -> None:
        said = []
        self.story.wait(60)
        self.host_starts(self.story.now)
        for seconds in (0, 9 * 60, 2 * 60):
            self.story.wait(seconds)
            joined, full = self.client.poll(), self.client.get()
            for key in ("overview", "stall", "stall_episode"):
                self.assertEqual(joined[key], full[key])
            row = named(joined["overview"]["members"])["impl-1"]
            said.append((row["rule"], row["state"], row["state_reason"], self.client.came()))
        counted = ["overview", ROW]
        self.assertEqual(
            said,
            [
                ("run_interrupted", "interrupted", None, counted),
                ("run_interrupted", "interrupted", None, []),
                ("run_unconfirmed", "must_act", "interrupted", counted),
            ],
        )


class TestCallsOfTheLead(_StoryCase):
    """What the tools of the Lead and of a Member write, as their handlers write it."""

    def setUp(self) -> None:
        super().setUp()
        self.play_to("a post")
        self.hermes = FakePluginContext(db_path=self.db_path)
        self.hermes.clock.now = float(self.story.now)
        register(self.hermes)

    def lead(self, tool: str, args: dict[str, Any]) -> dict[str, Any]:
        return self.hermes.call_as_lead(tool, args, session_id="lead-1", conversation_id="conv-1")

    def test_a_group_that_is_enlisted_brings_each_part_that_it_changes(self) -> None:
        slices = [{"slice": name, "task": name, "owned_paths": [name]} for name in ("docs", "tests")]
        group = {"name": "mover", "brief": "Move one folder.", "thread": "Engine", "tasks": slices}
        added = self.lead("swarm_admin", {"action": "enlist", "members": [group]})
        self.assertTrue(added["ok"], added)
        joined, full = self.client.poll(), self.client.get()
        self.assertEqual(content(joined), content(full))
        self.assertEqual(
            self.client.came(), ["member_groups", "members", "overview", ROW, "plan", "thread_times"]
        )
        self.assertLessEqual({"mover-1", "mover-2"}, set(named(joined["members"])))

    def test_a_refused_call_brings_nothing(self) -> None:
        for tool, args in (
            ("swarm_post", {"text": "x" * 4_097}),  # the History counts it, and no detail shows that
            ("swarm_admin", {"action": "enlist", "members": [{"name": "eye", "n": 2, "tasks": []}]}),
        ):
            with self.subTest(tool):
                self.assertFalse(self.lead(tool, args)["ok"])
                self.assertTrue(self.client.poll()["unchanged"])
                self.assertEqual(self.client.came(), [])


class TestWhatFits(_StoryCase):
    def setUp(self) -> None:
        super().setUp()
        self.play_to("a new Member")

    def every_key(self) -> list[str]:
        lists = ["members", "overview.members", "runs", "verdicts"]
        return sorted([*lists, "member_groups", "overview", "plan", "thread_times"])

    def test_with_nothing_new_the_answer_is_the_small_fields_alone(self) -> None:
        self.client.poll()
        self.assertEqual(
            set(self.client.answer),
            {"id", "rev", "unchanged", "stall", "stall_episode", "lead_ended", "open_decisions"},
        )

    def test_a_first_read_and_unknown_tokens_get_every_part(self) -> None:
        for named in ("", "nonsense", "..", "\u00e9.\x00", ".".join(["A" * 12] * 500)):
            with self.subTest(named=named[:20]):
                self.client.answer = self.client.get(rev=str(self.client.rev), since="1", parts=named)
                self.assertEqual(self.client.came(), self.every_key())
                self.assertFalse(self.client.answer["unchanged"])

    def test_the_tokens_of_an_older_answer_get_what_changed_since(self) -> None:
        kept = PartsClient(self.story.ctx, self.story.sid)
        kept.ask()
        self.story.post("impl-1", "more")
        self.client.poll()
        self.story.board.kill_member(self.story.sid, "impl-3")
        joined = kept.poll()
        self.assertEqual(content(joined), content(kept.get()))
        self.assertNotIn("plan", kept.came())
        self.assertNotIn("verdicts", kept.came())

    def test_a_store_that_went_back_gives_a_full_read(self) -> None:
        head, rev = self.client.last_seq, self.client.rev
        for since, at in ((head + 5, rev + 5), (head, rev + 5), (head + 5, rev), (head + 1, rev)):
            with self.subTest(since=since - head, rev=at - rev):
                joined = self.client.ask(since=str(since), rev=str(at))
                self.assertEqual((joined["mode"], self.client.came()), ("full", self.every_key()))
                self.assertEqual({**joined, "parts": None}, {**self.client.get(), "parts": None})

    def test_a_restored_backup_at_the_same_revision_gives_a_full_read(self) -> None:
        before, after, later = record_rewind()
        self.assertEqual((after["query"]["rev"], after["query"]["since"]), (str(after["answer"]["rev"]), "5"))
        self.assertEqual((before["answer"]["head_seq"], after["answer"]["head_seq"]), (5, 4))
        self.assertEqual((after["answer"]["mode"], after["answer"]["messages"][-1]["seq"]), ("full", 4))
        texts = [post["text"] for post in later["answer"]["messages"]]
        self.assertEqual(texts, ["Written after the restore"])

    def test_a_client_that_names_no_parts_and_is_ahead_gets_the_answer_of_before(self) -> None:
        rev, ahead = str(self.client.rev), str(self.client.last_seq + 5)
        self.assertTrue(self.client.get(rev=rev, since=ahead)["unchanged"])

    def test_another_swarm_with_the_same_content_shares_no_token(self) -> None:
        folder = tempfile.TemporaryDirectory(prefix="swarm-board-parts-", dir="/var/tmp")
        self.addCleanup(folder.cleanup)
        twin = Story(Path(folder.name) / "swarm.db")
        for name in twin.play():
            if name == "a new Member":
                break
        other = PartsClient(twin.ctx, twin.sid)
        other.ask()
        mine, theirs = ({part["token"] for part in client.held} for client in (self.client, other))
        self.assertEqual(mine & theirs, set())

    def test_a_client_that_names_no_parts_gets_the_answer_of_before(self) -> None:
        self.assertNotIn("parts", self.client.get())
        rev, head = str(self.client.rev), str(self.client.last_seq)
        self.assertIn("overview", self.client.get(rev=rev, since=head))

    def test_a_capped_backlog_is_paged_to_its_end(self) -> None:
        for n in range(5):
            self.story.post("impl-1", f"post {n}")
        since, seen, more = self.client.last_seq, [], True
        while more:
            joined = self.client.ask(rev=str(self.client.rev), since=str(since), tail="2")
            seen += [post["text"] for post in joined["messages"]]
            since, more = joined["messages"][-1]["seq"], joined["has_more"]
        self.assertEqual(seen, [f"post {n}" for n in range(5)])
        self.assertEqual(self.client.came(), [], "the first page brought the parts")

    def test_a_token_tells_nothing_of_the_text(self) -> None:
        for part in self.client.held:
            self.assertRegex(part["token"], r"\A[A-Za-z0-9_-]{12}\Z")

    def test_health_says_that_this_engine_knows_parts(self) -> None:
        self.assertIs(dispatch(self.story.ctx, "GET", "/health", {}).body["detail_parts"], True)


class TestDecisions(_StoryCase):
    """The Decisions go out again only when one of them, or what the Lead read of them, changed."""

    def setUp(self) -> None:
        super().setUp()
        self.play_to("a verdict")
        self.story.ask_decision()
        self.path = f"/swarms/{self.story.sid}/decisions"
        self.known = self.read(token="")

    def read(self, **query: str) -> dict[str, Any]:
        response = dispatch(self.story.ctx, "GET", self.path, query)
        self.assertEqual(response.status, 200, response.body)
        return response.body

    def poll(self) -> bool:
        """Whether a poll brings the Decisions. What the pane then knows is what a read gives."""
        body = self.read(rev=str(self.known["rev"]), token=self.known["token"])
        self.known = {**self.known, **body}
        full = self.read()
        self.assertEqual({key: self.known[key] for key in full}, full)
        return "decisions" in body

    def test_other_work_confirms_them_with_the_new_revision(self) -> None:
        old = self.known["rev"]
        self.story.post("impl-1", "[done] more")
        self.story.read("impl-1")
        self.story.start("impl-2")
        body = self.read(rev=str(old), token=self.known["token"])
        self.assertEqual(body, {"swarm_id": self.story.sid, "rev": self.known["rev"] + 5, "unchanged": True})
        self.assertFalse(self.poll())

    def test_a_change_of_one_and_a_read_of_the_lead_bring_them(self) -> None:
        board, sid = self.story.board, self.story.sid
        request = ContextItem(2, 1, ("explain",), None)
        changes: list[tuple[str, Any]] = [
            ("the Lead reads the question", lambda: self.story.read(COORDINATOR_NAME)),
            ("an answer", lambda: board.answer_decisions(sid, "b1", [AnswerItem(1, 1, "A", None)])),
            ("the Lead reads the answer", lambda: self.story.read(COORDINATOR_NAME)),
            ("another question", self.story.ask_decision),
            ("a request for context", lambda: board.request_context(sid, "b2", request)),
            ("the Lead reads the request", lambda: self.story.read(COORDINATOR_NAME)),
            ("a withdrawal", lambda: board.withdraw_decision(sid, 2, "Not needed.")),
            ("the close", lambda: board.close_swarm(sid)),
        ]
        brought = []
        for name, change in changes:
            change()
            with self.subTest(change=name):
                if self.poll():
                    brought.append(name)
                self.assertFalse(self.poll())
        self.assertEqual(brought, [name for name, _ in changes if name != "the Lead reads the question"])

    def test_an_older_pane_and_an_unknown_token_get_them_whole(self) -> None:
        self.story.post("impl-1", "more")
        for query in ({"rev": str(self.known["rev"])}, {"token": "nonsense"}, {"token": ""}):
            with self.subTest(query=query):
                body = self.read(**query)
                self.assertEqual((len(body["decisions"]), "token" in body), (1, "token" in query))


class TestDashboardRoute(_ShimCase):
    def test_the_route_hands_the_tokens_to_the_handlers(self) -> None:
        sid = self.seed_swarm()

        def calls(shim: ModuleType) -> tuple[dict[str, Any], dict[str, Any]]:
            detail = self.route(shim, "/swarms/{swarm_id}")
            first = detail(swarm_id=sid, parts="")
            tokens = ".".join(part["token"] for part in first["parts"])
            return first, detail(swarm_id=sid, rev=str(first["rev"]), since="0", parts=tokens)

        first, second = self.run_shim(calls)
        self.assertEqual((first["mode"], first["unchanged"], second["unchanged"]), ("full", False, True))


class TestTheSizeOfTheActiveSwarm(unittest.TestCase):
    """230 Members of which 200 are retired, 1,000 posts and 45 Decisions."""

    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory(prefix="swarm-board-parts-", dir="/var/tmp")
        self.addCleanup(folder.cleanup)
        db_path = Path(folder.name) / "swarm.db"
        self.story = Story(db_path)
        self.story.ask_decision()
        fill(db_path, self.story.sid)
        self.story.now += 20_000
        self.client = PartsClient(self.story.ctx, self.story.sid)
        self.client.ask()

    def size(self) -> int:
        self.client.poll()
        return len(json.dumps(self.client.answer, separators=(",", ":")).encode())

    def test_the_shape(self) -> None:
        full = self.client.get()
        states = [member["run_state"] for member in full["members"] if member["name"] != COORDINATOR_NAME]
        self.assertEqual((len(states), states.count("killed"), full["head_seq"]), (230, 200, 1000))
        self.assertGreater(len(json.dumps(full)), 300_000)

    def test_nothing_new_is_at_most_4_kb(self) -> None:
        self.assertLessEqual(self.size(), 4_000)

    def test_one_post_is_at_most_30_kb_whoever_it_calls(self) -> None:
        for text in ("[checkpoint] half done", "@live-3 @live-20 look", "@all stop", "[done] ready @rev-1"):
            with self.subTest(text=text):
                self.story.post("live-9", text + " word" * 60)
                self.assertLessEqual(self.size(), 30_000)
                self.assertEqual(content(self.client.poll()), content(self.client.poll()))

    def test_one_retirement_sends_the_other_retired_members_not_again(self) -> None:
        self.story.board.kill_member(self.story.sid, "live-9")
        self.assertLessEqual(self.size(), 60_000)

    def test_the_tokens_fit_in_an_address(self) -> None:
        self.client.poll()
        self.assertLessEqual(len(self.client.query["parts"]), 1_000)


def fill(db_path: Path, sid: str) -> None:
    """Bring the Story to the size of the active Swarm with plain rows: 1,000 writes of the Board are slow."""
    # The live ones are spread among the retired ones, as Members that stay longer than their Wave.
    names = [f"live-{n // 8 + 1}" if n % 8 == 7 and n < 208 else f"gone-{n}" for n in range(226)]
    members, runs, posts = [], [], []
    with closing(sqlite3.connect(db_path)) as conn, conn:
        (head,) = conn.execute("SELECT head_seq FROM swarms").fetchone()
        for n, name in enumerate(names):
            at = T0 + 100 + n * 60
            gone = name.startswith("gone")
            task, session, killed = f"sa-{name}", f"20261223_{name}", at + 50 if gone else None
            state, brief = "killed" if gone else "stopped", head + n + 1
            members.append((sid, name, brief, state, task, session, killed, at, at + 50))
            runs.append((sid, name, task, session, f"deleg_{name}", at, at + 40, "completed"))
            text = f"Issue {n}: " + "words " * 25
            posts.append((sid, brief, COORDINATOR_NAME, "brief", text, f'["{name}"]', at))
        for n in range(1000 - head - len(names)):
            name = names[n % len(names)]
            text = ("[done] " if n >= len(names) else "[checkpoint] ") + "words " * 60
            posts.append((sid, head + len(names) + n + 1, name, "post", text, "[]", T0 + 15_000 + n))
        conn.executemany(
            "INSERT INTO members (swarm_id, name, role, brief_seq, run_state, subagent_id, child_session_id, "
            "killed_at, created_at, updated_at) VALUES (?, ?, 'worker', ?, ?, ?, ?, ?, ?, ?)",
            members,
        )
        conn.executemany("INSERT INTO cursors VALUES (?, ?, 0, 0)", [(sid, name) for name in names])
        conn.executemany(
            "INSERT INTO member_runs (swarm_id, member, subagent_id, child_session_id, delegation_id, "
            "started_at, ended_at, end_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            runs,
        )
        conn.executemany(
            "INSERT INTO messages (swarm_id, seq, author, kind, text, mentions_json, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            posts,
        )
        decision = conn.execute("SELECT * FROM decisions").fetchone()
        marks = ", ".join("?" * len(decision))
        copies = [(sid, n, *decision[2:]) for n in range(2, 46)]
        conn.executemany(f"INSERT INTO decisions VALUES ({marks})", copies)
        conn.execute("UPDATE swarms SET head_seq = 1000, rev = rev + 1")


if __name__ == "__main__":
    unittest.main()
