"""Slash-command seam: ``/swarm-board`` driven through ``register(FakePluginContext)``.

Each test calls the registered handler the way Hermes does (raw argument text plus the session
keywords it declares) against real SQLite under ``/var/tmp``.
"""

from __future__ import annotations

import tempfile
import unittest
import unittest.mock
from pathlib import Path
from typing import Any

from swarm_board import register
from swarm_board.core import ReadQuery, SwarmBoard
from tests.hermes.fake_ctx import FakePluginContext

LEAD = "lead-session-1"
OTHER_LEAD = "lead-session-2"


class CommandCase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-cmd-", dir="/var/tmp")
        self.root = Path(self._tmpdir.name)
        self.db_path = self.root / "plugin-data" / "swarm-board" / "swarm.db"
        self.ctx = FakePluginContext(db_path=self.db_path, config={"timezone": "UTC"})
        register(self.ctx)

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def swarm_board(self, raw_args: str = "", *, session_id: str = LEAD) -> str:
        out = self.ctx.run_command("swarm-board", raw_args, session_id=session_id)
        self.assertIsInstance(out, str)
        return str(out)

    def start_swarm(self, *, session_id: str = LEAD, title: str = "Ship the slash command") -> str:
        result: dict[str, Any] = self.ctx.call_as_lead(
            "swarm_admin",
            {
                "action": "start",
                "title": title,
                "goal": "Add /swarm-board",
                "members": [{"name": "impl-1", "role": "worker", "option": "code"}],
            },
            session_id=session_id,
        )
        self.assertTrue(result["ok"], result)
        return str(result["swarm_id"])


class TestRegistration(CommandCase):
    def test_registers_swarm_board_with_read_while_busy_dispatch(self) -> None:
        self.assertEqual(set(self.ctx.commands), {"swarm-board"})
        self.assertNotIn("swarm", self.ctx.commands)
        command = self.ctx.commands["swarm-board"]
        self.assertEqual(command.busy_policy, "dispatch")
        self.assertIn("[status | board [--tail N] | open | close]", command.description)
        self.assertNotIn("start", command.description.lower())
        self.assertEqual(command.args_hint, "")
        self.assertIsNone(command.argument_mode)
        self.assertFalse(self.db_path.exists())
        self.assertEqual(list(self.root.iterdir()), [])

    def test_falls_back_to_swarmboard_when_hermes_refuses_swarm_board(self) -> None:
        ctx = FakePluginContext(db_path=self.db_path, builtin_commands=frozenset({"swarm-board"}))
        register(ctx)
        self.assertEqual(set(ctx.commands), {"swarmboard"})
        self.assertNotIn("swarm", ctx.commands)
        self.assertEqual(ctx.commands["swarmboard"].busy_policy, "dispatch")
        self.assertEqual(ctx.commands["swarmboard"].args_hint, "")
        self.assertIsNone(ctx.commands["swarmboard"].argument_mode)
        out = ctx.run_command("swarmboard", "", session_id=LEAD)
        self.assertTrue(out.startswith("No active Swarm in this session."), out)
        for sub in ("[status]", "board [--tail N]", "open", "close"):
            self.assertIn(f"/swarmboard {sub}", out)
        self.assertNotIn("/swarm-board ", out)
        self.assertNotIn("start <goal>", out)
        last_line = out.splitlines()[-1]
        self.assertIn("/swarm <goal>", last_line)
        self.assertIn("/swarm-board:coordinator <goal>", last_line)
        bad_tail = ctx.run_command("swarmboard", "board --tail x", session_id=LEAD)
        self.assertIn("/swarmboard board [--tail N]", bad_tail)
        self.assertNotIn("/swarm-board ", bad_tail)
        self.assertEqual(
            ctx.run_command("swarmboard", "close extra", session_id=LEAD), "Usage: /swarmboard close"
        )
        unknown = ctx.run_command("swarmboard", "start goal", session_id=LEAD)
        self.assertTrue(
            unknown.startswith("Unknown subcommand: start\n\nUsage:\n  /swarmboard [status]"), unknown
        )
        self.assertNotIn("/swarm-board ", unknown)
        self.assertIn("/swarm <goal>", unknown.splitlines()[-1])
        self.assertIn("/swarm-board:coordinator <goal>", unknown.splitlines()[-1])

    def test_never_registers_swarm_even_when_control_names_are_taken(self) -> None:
        ctx = FakePluginContext(
            db_path=self.db_path,
            builtin_commands=frozenset({"swarm-board", "swarmboard"}),
        )
        register(ctx)
        self.assertEqual(set(ctx.commands), set())
        self.assertNotIn("swarm", ctx.commands)


class TestStatus(CommandCase):
    def test_no_active_swarm_prints_starter_usage_and_creates_no_database(self) -> None:
        for raw in ("", "status", "board", "open"):
            out = self.swarm_board(raw)
            self.assertTrue(out.startswith("No active Swarm in this session."), out)
            self.assertIn("Swarm Board", out)
            self.assertIn("Cmd+K or Ctrl+K", out)
            self.assertNotIn("/swarm-board start", out)
            self.assertIn("Start a Swarm with /swarm-board:coordinator <goal>", out)
            self.assertIn("/swarm <goal> if the separate skill is installed", out)
        self.assertFalse(self.db_path.exists())
        self.assertEqual(list(self.root.iterdir()), [])

    def test_summarises_the_session_swarm_and_its_members(self) -> None:
        swarm_id = self.start_swarm()
        out = self.swarm_board("status")
        self.assertEqual(out, self.swarm_board(""))
        lines = out.splitlines()
        self.assertEqual(lines[0], f"Swarm {swarm_id}: Ship the slash command")
        self.assertIn("State: active  head #0  Members: 2", out)
        self.assertIn("Goal: Add /swarm-board", out)
        self.assertIn("@coordinator  coordinator  running  run_active  unread 0", out)
        self.assertIn("@impl-1  worker  planned  awaiting_start  unread 0", out)
        self.assertIn("Stall: no", out)

    def test_another_session_never_sees_this_swarm(self) -> None:
        self.start_swarm()
        self.assertIn("No active Swarm", self.swarm_board("", session_id=OTHER_LEAD))
        self.assertIn("No active Swarm", self.swarm_board("", session_id=""))

    def test_model_written_text_is_printed_with_control_characters_escaped(self) -> None:
        self.start_swarm(title="evil\x1b[2Jtitle\x07")
        out = self.swarm_board()
        self.assertIn("evil\\x1b[2Jtitle\\x07", out)
        self.assertNotIn("\x1b", out)
        self.assertNotIn("\x07", out)


T0_TEXT = "2023-11-14 22:13:20+00:00"  # FakeClock's default epoch in the configured UTC zone


class TestBoard(CommandCase):
    def post(self, count: int) -> None:
        for i in range(1, count + 1):
            result = self.ctx.call_as_lead("swarm_post", {"text": f"post {i}"}, session_id=LEAD)
            self.assertTrue(result["ok"], result)

    def test_no_active_swarm(self) -> None:
        self.assertIn("No active Swarm", self.swarm_board("board"))
        self.assertFalse(self.db_path.exists())

    def test_prints_the_latest_twenty_posts_by_default(self) -> None:
        self.start_swarm()
        self.post(25)
        lines = self.swarm_board("board").splitlines()
        self.assertEqual(len(lines), 20)
        self.assertEqual(lines[0], f"#6 {T0_TEXT} @coordinator: post 6")
        self.assertEqual(lines[-1], f"#25 {T0_TEXT} @coordinator: post 25")

    def test_tail_picks_how_many(self) -> None:
        self.start_swarm()
        self.post(5)
        self.assertEqual(
            self.swarm_board("board --tail 2").splitlines(),
            [f"#4 {T0_TEXT} @coordinator: post 4", f"#5 {T0_TEXT} @coordinator: post 5"],
        )

    def test_bad_tail_is_refused_with_usage(self) -> None:
        self.start_swarm()
        for raw in ("board --tail", "board --tail x", "board --tail 0", "board --tail 101", "board 3"):
            out = self.swarm_board(raw)
            self.assertIn("/swarm-board board [--tail N]", out, raw)
            self.assertIn("1 to 100", out, raw)

    def test_empty_board(self) -> None:
        self.start_swarm()
        self.assertEqual(self.swarm_board("board"), "No Board posts yet.")

    def test_reading_the_board_never_moves_the_lead_cursor(self) -> None:
        self.start_swarm()
        self.post(3)
        self.swarm_board("board")
        read = self.ctx.call_as_lead("swarm_read", {}, session_id=LEAD)
        self.assertEqual(read["cursor_before"], 0)
        self.assertEqual([m["seq"] for m in read["messages"]], [1, 2, 3])


def open_text(swarm_id: str, *, cmd: str = "swarm-board") -> str:
    return (
        f"/{cmd} open only prints instructions; it opens no pane.\n"
        f'::swarm-board{{id="{swarm_id}"}}\n'
        "Follow this Swarm's Board from a terminal (same profile):\n"
        f"  hermes -p default swarm-board tail {swarm_id} --follow\n"
        "In Hermes Desktop, the Swarm Board command in the command palette (Cmd+K or Ctrl+K) "
        "opens the Swarm Board pane."
    )


class TestOpen(CommandCase):
    def test_no_active_swarm(self) -> None:
        self.assertIn("No active Swarm", self.swarm_board("open"))
        self.assertIn("No active Swarm", self.swarm_board("open", session_id=""))
        self.assertFalse(self.db_path.exists())

    def test_prints_the_tail_command_and_the_desktop_button_on_every_surface(self) -> None:
        swarm_id = self.start_swarm()
        for platform in ("local", "telegram"):
            out = self.ctx.run_command("swarm-board", "open", session_id=LEAD, platform=platform)
            self.assertEqual(out, open_text(swarm_id), platform)

    def test_uses_no_plugin_context_surface_the_fake_does_not_model(self) -> None:
        self.start_swarm()
        self.swarm_board("open")
        self.assertEqual(self.ctx.unmodelled_attributes, [])


class TestClose(CommandCase):
    def test_no_active_swarm_is_refused_and_creates_no_database(self) -> None:
        out = self.swarm_board("close")
        self.assertTrue(out.startswith("No active Swarm in this session; nothing to close."), out)
        self.assertFalse(self.db_path.exists())

    def test_closes_the_session_swarm_with_a_system_done_post(self) -> None:
        swarm_id = self.start_swarm()
        self.ctx.call_as_lead("swarm_post", {"text": "first"}, session_id=LEAD)
        self.assertEqual(
            self.swarm_board("close").splitlines()[0], f"Closed Swarm {swarm_id} with [done] at #2."
        )
        board = SwarmBoard(self.db_path)
        swarm = board.get_swarm(swarm_id)
        assert swarm is not None
        self.assertEqual(swarm.state, "closed")
        last = board.read_messages(swarm_id, query=ReadQuery(seqs=(2,), advance_cursor=False)).messages
        self.assertEqual(
            [(m.author, m.kind, m.text) for m in last], [("system", "system", "[done] Swarm closed.")]
        )
        self.assertIn("No active Swarm", self.swarm_board("status"))

    def test_only_the_owning_lead_session_can_close(self) -> None:
        swarm_id = self.start_swarm()
        other_id = self.start_swarm(session_id=OTHER_LEAD, title="Another")
        self.assertTrue(self.swarm_board("close", session_id="").startswith("No active Swarm"))
        closed = self.swarm_board("close", session_id=OTHER_LEAD)
        self.assertEqual(closed.splitlines()[0], f"Closed Swarm {other_id} with [done] at #1.")
        self.assertIn(f"Swarm {swarm_id}:", self.swarm_board("status"))


class TestExtraArguments(CommandCase):
    def test_extra_words_return_usage_and_do_nothing(self) -> None:
        swarm_id = self.start_swarm()
        for raw in ("close --help", f"close {swarm_id}", "status now", "open please", "close x y"):
            out = self.swarm_board(raw)
            sub = raw.split()[0]
            self.assertEqual(out, f"Usage: /swarm-board {sub}", raw)
        swarm = SwarmBoard(self.db_path).get_swarm(swarm_id)
        assert swarm is not None
        self.assertEqual(swarm.state, "active")


class TestUnknown(CommandCase):
    def test_unknown_subcommand_prints_usage(self) -> None:
        out = self.swarm_board("frobnicate now")
        self.assertTrue(out.startswith("Unknown subcommand: frobnicate\n"))
        for sub in ("[status]", "board [--tail N]", "open", "close"):
            self.assertIn(f"/swarm-board {sub}", out)
        self.assertNotIn("/swarm-board start", out)
        last_line = out.splitlines()[-1]
        self.assertIn("/swarm <goal>", last_line)
        self.assertIn("/swarm-board:coordinator <goal>", last_line)

    def test_start_is_removed_and_treated_as_unknown_without_touching_db(self) -> None:
        for raw in ("start", "start   ", "start Port the parser to Rust", "START goal"):
            out = self.swarm_board(raw)
            self.assertTrue(out.startswith("Unknown subcommand: start\n\nUsage:\n"), raw)
            for sub in ("[status]", "board [--tail N]", "open", "close"):
                self.assertIn(f"/swarm-board {sub}", out, raw)
            self.assertNotIn("/swarm-board start", out, raw)
            last_line = out.splitlines()[-1]
            self.assertIn("/swarm <goal>", last_line, raw)
            self.assertIn("/swarm-board:coordinator <goal>", last_line, raw)
        self.assertFalse(self.db_path.exists())
        self.assertEqual(list(self.root.iterdir()), [])

    def test_start_never_writes_to_an_existing_database(self) -> None:
        swarm_id = self.start_swarm()
        board = SwarmBoard(self.db_path)
        before = board.get_swarm(swarm_id)
        out = self.swarm_board("start Another goal")
        self.assertTrue(out.startswith("Unknown subcommand: start\n\nUsage:\n"), out)
        self.swarm_board("start Another goal", session_id=OTHER_LEAD)
        self.assertEqual(board.get_swarm(swarm_id), before)
        self.assertIsNone(board.get_active_swarm_for_lead(OTHER_LEAD))

    def test_braces_in_the_typed_word_are_shown_as_typed(self) -> None:
        for word in ("{}", "{x}", "{cmd.__class__}"):
            out = self.swarm_board(word)
            self.assertTrue(
                out.startswith(f"Unknown subcommand: {word}\n\nUsage:\n  /swarm-board [status]"), out
            )
            self.assertNotIn("<class", out)

    def test_unknown_subcommand_control_characters_are_escaped(self) -> None:
        out = self.swarm_board("wipe\x1b[2J")
        self.assertIn("wipe\\x1b[2j", out)
        self.assertNotIn("\x1b", out)


class TestFailureText(CommandCase):
    def _broken_ctx(self, *, builtin_commands: frozenset[str] = frozenset()) -> FakePluginContext:
        ctx = FakePluginContext(
            db_path=self.root,
            config={"timezone": "UTC"},
            builtin_commands=builtin_commands,
        )
        register(ctx)
        return ctx

    def _assert_generic_failure(self, out: str, *, cmd: str = "swarm-board") -> None:
        expected = {
            f"/{cmd} could not finish ({kind}). "
            "Check the Swarm Board database with hermes swarm-board doctor under the same profile."
            for kind in ("OperationalError", "DatabaseError")
        }
        self.assertIn(out, expected)
        self.assertNotIn("Traceback", out)
        self.assertNotIn("/var/tmp", out)
        self.assertFalse(out.startswith("Closed Swarm"), out)

    def test_broken_db_returns_generic_text_for_bare_and_status(self) -> None:
        self.ctx = self._broken_ctx()
        for raw in ("", "status"):
            self._assert_generic_failure(self.swarm_board(raw))

    def test_broken_db_returns_generic_text_for_board_open_and_close(self) -> None:
        self.ctx = self._broken_ctx()
        for raw in ("board", "open", "close"):
            self._assert_generic_failure(self.swarm_board(raw))

    def test_non_sqlite_file_returns_generic_text_for_status_and_close(self) -> None:
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.db_path.write_bytes(b"x" * 64)
        for raw in ("status", "close"):
            self._assert_generic_failure(self.swarm_board(raw))

    def test_fallback_name_uses_swarmboard_in_failure_text(self) -> None:
        self.ctx = self._broken_ctx(builtin_commands=frozenset({"swarm-board"}))
        out = self.ctx.run_command("swarmboard", "", session_id=LEAD)
        self.assertIsInstance(out, str)
        self.assertTrue(str(out).startswith("/swarmboard could not finish"), out)
        self._assert_generic_failure(str(out), cmd="swarmboard")

    def test_lost_close_race_returns_core_message_and_closes_once(self) -> None:
        swarm_id = self.start_swarm()
        original = SwarmBoard.close_swarm

        def lose_race(board: SwarmBoard, target_id: str, **kwargs: Any) -> Any:
            original(SwarmBoard(self.db_path), target_id)
            return original(board, target_id, **kwargs)

        with unittest.mock.patch.object(SwarmBoard, "close_swarm", autospec=True, side_effect=lose_race):
            out = self.swarm_board("close")
        self.assertEqual(out, f"/swarm-board could not finish: Swarm '{swarm_id}' is closed, not active")
        self.assertFalse(out.startswith("Closed Swarm"), out)
        board = SwarmBoard(self.db_path)
        swarm = board.get_swarm(swarm_id)
        assert swarm is not None
        self.assertEqual((swarm.state, swarm.head_seq), ("closed", 1))
        messages = board.read_messages(swarm_id, query=ReadQuery(since=0, advance_cursor=False)).messages
        done_posts = [m for m in messages if m.text.startswith("[done]")]
        self.assertEqual(
            [(m.seq, m.author, m.kind, m.text) for m in done_posts],
            [(1, "system", "system", "[done] Swarm closed.")],
        )
        self.assertEqual(len(messages), 1)


if __name__ == "__main__":
    unittest.main()
