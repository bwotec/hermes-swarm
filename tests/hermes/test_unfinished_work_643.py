"""What may be lost is said at a retirement, at the close, after a restart and in a worktree."""

from __future__ import annotations

import argparse
import builtins
import io
import json
import os
import shlex
import sqlite3
import subprocess
import unittest
from collections.abc import Mapping
from contextlib import closing, redirect_stdout
from pathlib import Path
from typing import Any
from unittest.mock import patch

from swarm_board.hermes import hooks
from swarm_board.hermes.tools import SWARM_ADMIN_SCHEMA
from tests.hermes.fake_ctx import (
    api_request_error_payload,
    post_tool_call_payload,
    pre_llm_call_payload,
    subagent_stop_payload,
)
from tests.hermes.test_cli import CliCase
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase

ROOT = Path(__file__).resolve().parents[2]
LIST_CALL = 'delegate_task(action="list")'
CHECK = (
    " Before you remove a folder or a branch, check the uncommitted and ignored files, the branch, and the"
    " target: after a squash merge the branch still looks unmerged."
)
HOST_PATH = "/srv/private/.worktrees/subagent-1"


def stop_call(task: str) -> str:
    return f'delegate_task(action="stop", subagent_id="{task}")'


def one(rest: str) -> str:
    return f"1 Member has a declared worktree and no accepted delivery. {rest}{CHECK}"


def many(count: int, rest: str) -> str:
    return f"{count} Members have a declared worktree and no accepted delivery. {rest}{CHECK}"


class UnfinishedCase(HookTestCase):
    """@dev-1, @dev-2 and so on are workers with a declared worktree; @plain-1 shares the checkout."""

    def setUp(self) -> None:
        super().setUp()
        self.ctx.set_setting("max_live_members", 200)
        self.ctx.set_delegation(auto_resume=True)
        for store in (hooks._ACTIVITY, hooks._ACTIVITY_RETRY_AT):
            cleaner = patch.dict(store, clear=True)
            cleaner.start()
            self.addCleanup(cleaner.stop)

    def admin(self, action: str, **args: Any) -> dict[str, Any]:
        result = self.ctx.call_as_lead(
            "swarm_admin", {"action": action, **args}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertTrue(result["ok"], result)
        return result

    def start_team(self, count: int = 1, *, run: bool = True) -> dict[str, Any]:
        members: list[dict[str, Any]] = [
            {"name": f"dev-{i}", "workspace_policy": "worktree", "brief": f"Slice {i}"}
            for i in range(1, count + 1)
        ]
        started = self.admin(
            "start", title="Unfinished", members=[*members, {"name": "plain-1", "brief": "Shared"}]
        )
        self.sid = str(started["swarm_id"])
        if run:
            for i in range(1, count + 1):
                self.run_member(i)
        return started

    def run_member(self, i: int = 1, name: str | None = None) -> None:
        self.spawn(f"sa-{i}", f"child-{i}", goal=f"[swarm:{self.sid} member:{name or f'dev-{i}'}] Work.")

    def deliver(self, i: int = 1, text: str = "[done] slice ready") -> int:
        posted = self.post(text, f"sa-{i}", f"child-{i}")
        self.assertTrue(posted["ok"], posted)
        return int(posted["seq"])

    def lead_post(self, text: str) -> None:
        posted = self.ctx.call_as_lead(
            "swarm_post", {"text": text}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertTrue(posted["ok"], posted)

    def stop(self, i: int = 1, status: str = "completed") -> None:
        self.ctx.fire(
            "subagent_stop",
            **subagent_stop_payload(
                parent_session_id=LEAD, child_session_id=f"child-{i}", child_status=status
            ),
        )

    def fail_run(self, reason: str | None, i: int = 1) -> None:
        if reason is not None:
            payload = api_request_error_payload(session_id=f"child-{i}", task_id=f"sa-{i}", reason=reason)
            self.ctx.fire("api_request_error", **payload)
        self.stop(i, "failed")

    def host_result(self, worktree: Any, i: int = 1, **args: Any) -> None:
        """The answer of an inline delegate_task, which has what Hermes saw in its own worktree."""
        entry = {"task_index": 0, "subagent_id": f"sa-{i}", "status": "completed", "worktree": worktree}
        payload = post_tool_call_payload(
            session_id=LEAD,
            tool_name="delegate_task",
            args=args or {"tasks": [{"goal": f"[swarm:{self.sid} member:dev-{i}] Work."}]},
            result=json.dumps({"results": [entry]}),
        )
        self.ctx.fire("post_tool_call", **payload)

    def kill(self, name: str = "dev-1") -> list[str]:
        return list(self.admin("kill", member=name).get("warnings", []))

    def close(self) -> list[str]:
        return list(self.admin("close").get("warnings", []))


def host_worktree(**fields: Any) -> dict[str, Any]:
    """The keys of `_base_payload` in Hermes' agent/subagents/worktree.py."""
    clean = {"path": HOST_PATH, "branch": "hermes-subagent/1", "commits": 0, "dirty": False, "pruned": False}
    return {**clean, **fields}


class TestTheWorkWarning(UnfinishedCase):
    def test_kill_names_the_last_delivery_and_says_that_integration_is_unknown(self) -> None:
        self.start_team()
        seq = self.deliver()
        self.deliver(text="[checkpoint] one more note")
        self.stop()
        self.assertEqual(self.kill(), [one(f"Integration is unknown: @dev-1 (last delivery #{seq}).")])

    def test_kill_says_when_there_is_no_delivery_post(self) -> None:
        self.start_team()
        self.deliver(text="[checkpoint] half way")
        self.assertEqual(self.kill(), [one("Integration is unknown: @dev-1 (no delivery post).")])

    def test_an_accepted_delivery_gets_no_warning(self) -> None:
        self.start_team()
        self.deliver()
        self.stop()
        self.lead_post("Merged.\nACCEPT @dev-1")
        self.assertNotIn("warnings", self.admin("kill", member="dev-1"))
        self.assertNotIn("warnings", self.admin("close"))

    def test_the_word_of_the_lead_is_enough_while_a_verifier_is_still_to_answer(self) -> None:
        self.start_team()
        self.admin("enlist", members=[{"name": "check-1", "role": "verifier", "brief": "Check @dev-1"}])
        self.deliver()
        self.stop()
        self.lead_post("ACCEPT @dev-1")
        self.assertEqual(self.kill(), [])

    def test_an_acceptance_does_not_cover_a_later_run(self) -> None:
        self.start_team()
        seq = self.deliver()
        self.stop()
        self.lead_post("ACCEPT @dev-1")
        self.ctx.clock.advance(60)
        self.run_member()
        self.stop()
        self.assertEqual(self.kill(), [one(f"Integration is unknown: @dev-1 (last delivery #{seq}).")])

    def test_an_acceptance_does_not_cover_a_run_that_started_in_the_same_second(self) -> None:
        self.start_team()
        seq = self.deliver()
        self.stop()
        self.lead_post("ACCEPT @dev-1")
        self.run_member()
        self.stop()
        self.assertEqual(self.kill(), [one(f"Integration is unknown: @dev-1 (last delivery #{seq}).")])

    def test_a_rejected_delivery_is_not_accepted(self) -> None:
        self.start_team()
        seq = self.deliver()
        self.stop()
        self.lead_post("REJECT @dev-1 ac-1")
        self.assertEqual(self.kill(), [one(f"Integration is unknown: @dev-1 (last delivery #{seq}).")])

    def test_no_warning_without_a_declared_worktree_or_without_a_run(self) -> None:
        self.start_team(run=False)
        self.run_member(9, "plain-1")
        self.assertEqual((self.kill("plain-1"), self.kill("dev-1"), self.close()), ([], [], []))

    def test_nothing_is_blocked_and_a_second_kill_says_the_same(self) -> None:
        self.start_team()
        self.deliver()
        first = self.admin("kill", member="dev-1")
        again = self.admin("kill", member="dev-1")
        self.assertEqual((first["run_state"], again["run_state"]), ("killed", "killed"))
        self.assertEqual(again["warnings"], first["warnings"])

    def test_close_counts_and_names_each_member_once(self) -> None:
        self.start_team(3)
        seq = self.deliver(1)
        self.stop(1)
        self.kill("dev-1")
        self.stop(2)
        self.assertEqual(
            self.close(),
            [
                many(
                    3,
                    "Integration is unknown: @dev-2 (no delivery post), @dev-3 (no delivery post), "
                    f"@dev-1 (last delivery #{seq}).",
                )
            ],
        )

    def test_close_with_many_retired_members_gives_one_short_list(self) -> None:
        self.start_team(60)
        for i in range(1, 61):
            self.deliver(i)
            self.stop(i)
            self.kill(f"dev-{i}")
        (text,) = self.close()
        self.assertTrue(
            text.startswith(
                "60 Members have a declared worktree and no accepted delivery; the first 10 are named. "
            ),
            text,
        )
        self.assertEqual(text.count("@"), 10)
        self.assertNotIn("\n", text)
        self.assertLess(len(text), 800)


class TestWhatTheHostReported(UnfinishedCase):
    def warned(self, worktree: Any) -> str:
        self.start_team()
        self.deliver()
        self.stop()
        self.host_result(worktree)
        (text,) = self.close()
        return text

    def test_a_dirty_tree_commits_and_a_kept_branch_are_said(self) -> None:
        said = "Hermes reported at the end of the last Run: @dev-1 (last delivery #3): "
        cases: dict[str, dict[str, Any]] = {
            "uncommitted files, a kept branch.": {"dirty": True},
            "1 commit, a kept branch.": {"commits": 1},
            "uncommitted files, 2 commits, a kept branch.": {"dirty": True, "commits": 2},
            "a kept branch.": {},
            "3 commits, a kept branch.": {
                "commits": 3,
                "pruned": True,
                "archive": "refs/hermes/archive/x",
                "archive_sha": "a" * 40,
            },
            # The numbers of a failed inspection are defaults, and Hermes keeps the branch.
            "a kept branch. ": {"inspection_failed": True, "note": f"look in {HOST_PATH}"},
        }
        for want, fields in cases.items():
            with self.subTest(want=want):
                self.assertEqual(self.warned(host_worktree(**fields)), one(f"{said}{want.strip()}"))

    def test_without_a_report_of_work_integration_is_unknown(self) -> None:
        for worktree in (None, "text", {}, host_worktree(pruned=True), {"commits": "2", "dirty": "yes"}):
            with self.subTest(worktree=worktree):
                self.assertEqual(
                    self.warned(worktree), one("Integration is unknown: @dev-1 (last delivery #3).")
                )

    def test_a_report_belongs_to_its_run(self) -> None:
        self.start_team()
        self.deliver()
        self.stop()
        self.host_result(host_worktree(dirty=True))
        self.ctx.clock.advance(60)
        self.run_member()
        self.stop()
        self.assertEqual(self.kill(), [one("Integration is unknown: @dev-1 (last delivery #3).")])

    def test_a_continue_gives_its_own_report(self) -> None:
        self.start_team()
        self.stop()
        self.ctx.clock.advance(60)
        self.run_member()
        self.stop()
        self.host_result(host_worktree(commits=4), action="continue", subagent_id="sa-1", message="go")
        self.assertEqual(
            self.kill(),
            [
                one(
                    "Hermes reported at the end of the last Run: @dev-1 (no delivery post): "
                    "4 commits, a kept branch."
                )
            ],
        )

    def test_both_groups_stand_in_one_text_and_the_reported_ones_come_first(self) -> None:
        self.start_team(2)
        self.stop(1)
        self.stop(2)
        self.host_result(host_worktree(dirty=True), 2)
        self.assertEqual(
            self.close(),
            [
                many(
                    2,
                    "Hermes reported at the end of the last Run: @dev-2 (no delivery post): "
                    "uncommitted files, a kept branch. Integration is unknown: @dev-1 (no delivery post).",
                )
            ],
        )

    def test_the_history_keeps_no_path_and_no_branch_name(self) -> None:
        self.start_team()
        self.stop()
        self.host_result(host_worktree(dirty=True, commits=2, note=f"look in {HOST_PATH}"))
        with closing(sqlite3.connect(self.db_path)) as conn:
            rows = conn.execute(
                "SELECT actor, detail_redacted_json FROM audit_events WHERE action = 'run_worktree'"
            ).fetchall()
        (run,) = self.core().list_member_runs(self.sid, member="dev-1")
        self.assertEqual(
            [(actor, json.loads(detail)) for actor, detail in rows],
            [("dev-1", {"run_id": run.id, "dirty": True, "commits": 2, "branch_kept": True})],
        )
        self.assertNotIn(HOST_PATH, "\n".join(self.dump()))


def run_cli(ctx: Any, command: str) -> tuple[int, list[str]]:
    """Run a printed `hermes -p <profile> swarm-board ...` line as a shell would split it."""
    setup, handler = ctx.cli_commands["swarm-board"]
    parser = argparse.ArgumentParser()
    setup(parser)
    program, flag, profile, name, *argv = shlex.split(command)
    assert (program, flag, profile, name) == ("hermes", "-p", "default", "swarm-board"), command
    out = io.StringIO()
    with redirect_stdout(out):
        code = handler(parser.parse_args(argv))
    return code, out.getvalue().splitlines()


class TestMoreThanTenTrees(UnfinishedCase):
    def test_the_trees_at_risk_come_first_and_the_sum_has_every_sign(self) -> None:
        self.start_team(13)
        seqs = {}
        for i in range(1, 14):
            seqs[i] = self.deliver(i)
            self.stop(i)
        signs = {9: {"dirty": True, "commits": 7}, 11: {"commits": 2}}
        for i in range(1, 13):
            self.host_result(host_worktree(**signs.get(i, {})), i)
        self.kill("dev-9")
        (text,) = self.close()

        def item(i: int, said: str) -> str:
            return f"@dev-{i} (last delivery #{seqs[i]}): {said}"

        named = [item(9, "uncommitted files, 7 commits, a kept branch"), item(11, "2 commits, a kept branch")]
        named += [item(i, "a kept branch") for i in (1, 10, 12, 2, 3, 4, 5, 6)]
        self.assertEqual(
            text,
            "13 Members have a declared worktree and no accepted delivery; the first 10 are named. "
            "Of all 13: 1 with uncommitted files, 2 with commits, 12 with a kept branch, "
            "1 with unknown integration. "
            f"To read them all, run `hermes -p default swarm-board unfinished {self.sid}`. "
            f"Hermes reported at the end of the last Run: {'; '.join(named)}.{CHECK}",
        )
        self.assertLess(len(text), 1200)

    def test_the_call_in_the_answer_lists_every_one_of_them(self) -> None:
        self.start_team(12)
        seq = self.deliver(12)
        for i in range(1, 13):
            self.stop(i)
        self.host_result(host_worktree(dirty=True), 12)
        (text,) = self.close()
        command = text.split("To read them all, run `", 1)[1].split("`", 1)[0]
        code, lines = run_cli(self.ctx, command)
        self.assertEqual(code, 0)
        self.assertEqual(
            lines,
            [
                f"Swarm {self.sid}: Unfinished",
                "12 Members have a declared worktree and no accepted delivery.",
                f"  @dev-12 (last delivery #{seq}): uncommitted files, a kept branch",
                *[
                    f"  @dev-{i} (no delivery post): integration is unknown"
                    for i in (1, 10, 11, 2, 3, 4, 5, 6, 7, 8, 9)
                ],
                CHECK.strip(),
            ],
        )

    def test_the_list_has_every_resume_and_says_when_nothing_is_left(self) -> None:
        self.start_team(1)
        for i in range(21, 33):
            self.admin("enlist", members=[{"name": f"aux-{i}"}])
            self.run_member(i, f"aux-{i}")
            self.fail_run("rate_limit", i)
        self.deliver()
        self.stop()
        self.lead_post("ACCEPT @dev-1")
        command = f"hermes -p default swarm-board unfinished {self.sid}"
        code, lines = run_cli(self.ctx, command)
        self.assertEqual((code, len(lines)), (0, 3))
        self.assertEqual([i for i in range(21, 33) if f"@aux-{i}" not in lines[1]], [])
        self.assertEqual(lines[2], "No Member has a declared worktree without an accepted delivery.")


class TestAWarningThatCannotBeRead(UnfinishedCase):
    """The retirement or the close is stored by then, so its answer stays a success."""

    def setUp(self) -> None:
        super().setUp()
        self.start_team()
        self.stop()
        self.want = (
            "The check for unfinished work could not be read. To read it, run "
            f"`hermes -p default swarm-board unfinished {self.sid}`.{CHECK}"
        )

    def broken(self) -> Any:
        error = sqlite3.OperationalError("database is locked")
        return patch("swarm_board.hermes.unfinished_notice.read_snapshot", side_effect=error)

    def test_kill_and_close_stay_a_success(self) -> None:
        with self.broken(), self.assertLogs("swarm_board.hermes.unfinished_notice", "WARNING"):
            killed = self.admin("kill", member="dev-1")
            closed = self.admin("close")
        self.assertEqual((killed["run_state"], killed["warnings"]), ("killed", [self.want]))
        self.assertEqual((closed["state"], closed["warnings"]), ("closed", [self.want]))

    def test_a_fault_while_the_text_is_built_is_no_error_either(self) -> None:
        with (
            patch("swarm_board.hermes.unfinished_notice.member_leftovers", side_effect=ValueError("odd row")),
            self.assertLogs("swarm_board.hermes.unfinished_notice", "WARNING"),
        ):
            self.assertEqual(self.kill(), [self.want])

    def test_the_slash_command_stays_a_success(self) -> None:
        with self.broken(), self.assertLogs("swarm_board.hermes.unfinished_notice", "WARNING"):
            lines = self.ctx.run_command("swarm-board", "close", session_id=LEAD).splitlines()
        self.assertTrue(lines[0].startswith(f"Closed Swarm {self.sid} "), lines)
        self.assertEqual(lines[-1], self.want)

    def test_the_command_line_stays_a_success(self) -> None:
        with self.broken(), self.assertLogs("swarm_board.hermes.unfinished_notice", "WARNING"):
            code, lines = run_cli(self.ctx, f"hermes -p default swarm-board close {self.sid} --yes")
        self.assertEqual(code, 0)
        self.assertIn(self.want, lines)


class TestAResumeThatTheHostOwes(UnfinishedCase):
    def test_kill_tells_the_lead_to_stop_the_resume_first(self) -> None:
        self.start_team()
        self.run_member(9, "plain-1")
        self.fail_run("rate_limit", 9)
        result = self.admin("kill", member="plain-1")
        self.assertEqual(
            result["warnings"],
            [
                "Hermes may still resume @plain-1 by itself, and a retired Member cannot use the Board. "
                f"Stop that resume first: {stop_call('sa-9')}."
            ],
        )
        self.assertEqual(result["guidance"], stop_call("sa-9"))

    def test_kill_asks_for_one_look_when_the_host_gave_no_word(self) -> None:
        self.start_team()
        self.run_member(9, "plain-1")
        self.fail_run(None, 9)
        result = self.admin("kill", member="plain-1")
        self.assertEqual(
            result["warnings"],
            [
                f"Hermes may still resume @plain-1 by itself. From the Lead session call {LIST_CALL} once: "
                f"if it shows this Member as waiting_to_resume, stop that resume first: {stop_call('sa-9')}."
            ],
        )
        self.assertIsNone(result["guidance"])

    def test_an_interrupted_run_gets_the_look_because_a_shutdown_ends_the_same_way(self) -> None:
        self.start_team()
        self.run_member(9, "plain-1")
        self.stop(9, "interrupted")
        (text,) = self.kill("plain-1")
        self.assertIn(f"call {LIST_CALL} once: if it shows this Member as waiting_to_resume", text)

    def test_no_word_about_a_resume_when_the_host_owes_none(self) -> None:
        self.start_team()
        self.run_member(9, "plain-1")
        self.fail_run("auth", 9)
        self.assertEqual(self.kill("plain-1"), [])

    def test_a_new_run_ends_the_warning(self) -> None:
        self.start_team()
        self.run_member(9, "plain-1")
        self.fail_run("rate_limit", 9)
        self.ctx.clock.advance(60)
        self.run_member(9, "plain-1")
        self.assertEqual(self.kill("plain-1"), [])

    def test_with_auto_resume_off_there_is_nothing_to_stop(self) -> None:
        self.ctx.set_delegation(auto_resume=False)
        self.start_team()
        self.run_member(9, "plain-1")
        self.fail_run("rate_limit", 9)
        self.assertEqual(self.kill("plain-1"), [])

    def test_close_asks_for_one_look_for_all_of_them(self) -> None:
        self.start_team(2)
        for i, reason in ((1, "rate_limit"), (2, None)):
            self.fail_run(reason, i)
        warnings = self.close()
        self.assertEqual(
            warnings[0],
            "Hermes may still resume by itself: @dev-1, @dev-2. From the Lead session call "
            f"{LIST_CALL} once, and stop each one that it shows as waiting_to_resume: "
            f"{stop_call('<its id>')}.",
        )
        self.assertEqual(len(warnings), 2)

    def test_the_resume_comes_before_the_work(self) -> None:
        self.start_team()
        self.fail_run("rate_limit")
        first, second = self.kill()
        self.assertIn("Stop that resume first", first)
        self.assertIn("declared worktree", second)


class TestEveryWayToClose(UnfinishedCase):
    WANT = one("Integration is unknown: @dev-1 (last delivery #3).")

    def setUp(self) -> None:
        super().setUp()
        self.start_team()
        self.deliver()
        self.stop()

    def test_the_slash_command(self) -> None:
        out = self.ctx.run_command("swarm-board", "close", session_id=LEAD)
        self.assertEqual(
            out.splitlines(),
            [
                f"Closed Swarm {self.sid} with [done] at #4.",
                "Closing the Swarm stops no Member.",
                self.WANT,
            ],
        )

    def test_the_slash_command_with_a_running_member(self) -> None:
        self.run_member(9, "plain-1")
        lines = self.ctx.run_command("swarm-board", "close", session_id=LEAD).splitlines()
        self.assertEqual(lines[2:], [f"  @plain-1: {stop_call('sa-9')}", self.WANT])


class TestTheCommandLine(CliCase):
    WANT = one("Integration is unknown: @dev-1 (no delivery post).")

    def seed(self) -> str:
        self.seed_swarm("Orphan", ())
        started = self.ctx.call_as_lead(
            "swarm_admin",
            {
                "action": "start",
                "title": "Declared",
                "members": [{"name": "dev-1", "workspace_policy": "worktree"}],
            },
            session_id="lead-643",
            conversation_id="lead-643",
        )
        sid = str(started["swarm_id"])
        self.start(sid, "dev-1")
        return sid

    def test_the_preview_and_the_close_say_it(self) -> None:
        sid = self.seed()
        preview = self.cli("close", sid).out.splitlines()
        self.assertIn(self.WANT, preview)
        self.assertEqual(preview[-1], "Nothing changed. Add --yes to close.")
        closed = self.cli("close", sid, "--yes")
        self.assertEqual((closed.rc, closed.err), (0, ""))
        self.assertIn(self.WANT, closed.out.splitlines())


class TestThePluginOnlyReadsItsStore(UnfinishedCase):
    def test_kill_and_close_start_no_process_and_read_no_folder(self) -> None:
        self.start_team(2)
        self.stop()
        self.host_result(host_worktree(dirty=True))
        refuse = AssertionError("kill and close only read the store")
        opened: list[str] = []
        real_open = builtins.open

        def spy(file: Any, *args: Any, **kwargs: Any) -> Any:
            opened.append(str(file))
            return real_open(file, *args, **kwargs)

        with (
            patch.object(subprocess, "Popen", side_effect=refuse),
            patch.object(os, "system", side_effect=refuse),
            patch.object(os, "scandir", side_effect=refuse),
            patch.object(os, "listdir", side_effect=refuse),
            patch.object(builtins, "open", spy),
        ):
            self.assertTrue(self.kill("dev-1"))
            self.assertTrue(self.close())
        self.assertEqual([path for path in opened if HOST_PATH in path], [])


class TestDeclaredNotIsolated(UnfinishedCase):
    HEADER_END = (
        " Your worktree is declared, not checked: before your first write, confirm that your folder and its"
        " base commit are the ones in your task. If they are missing or wrong, write nothing and tell"
        " @coordinator."
    )

    @staticmethod
    def headers(result: Mapping[str, Any]) -> dict[str, str]:
        return {e["member"]: e["header"] for e in result["brief_envelopes"]}

    def test_the_envelope_asks_the_member_to_confirm_its_folder_and_base(self) -> None:
        started = self.headers(self.start_team(run=False))
        self.assertTrue(started["dev-1"].endswith(self.HEADER_END), started["dev-1"])
        self.assertNotIn("worktree", started["plain-1"])
        enlisted = self.admin(
            "enlist", members=[{"name": "late-1", "role": "verifier", "workspace_policy": "worktree"}]
        )
        self.assertTrue(self.headers(enlisted)["late-1"].endswith(self.HEADER_END))

    def test_the_answer_calls_the_worktree_declared(self) -> None:
        note = (
            "Declared worktree: @dev-1, @dev-2. The plugin created and checked no folder. Before you"
            " dispatch, create each one and put its path and base commit in the task."
        )
        self.assertIn(note, self.start_team(2, run=False)["notes"])
        plain = self.admin("enlist", members=[{"name": "plain-2"}])
        self.assertEqual([n for n in plain["notes"] if "worktree" in n], [])

    def test_the_shared_checkout_warning_does_not_promise_a_separate_folder(self) -> None:
        started = self.admin("start", title="Shared", members=[{"name": "one-1"}, {"name": "two-1"}])
        (text,) = [w for w in started["warnings"] if "same checkout" in w]
        self.assertTrue(
            text.endswith(
                "dispatch one writer per wave, create a git worktree per writer and declare it "
                '(workspace_policy "worktree"), or enable delegation.worktree_isolation.'
            ),
            text,
        )

    def test_the_schema_says_what_the_word_means(self) -> None:
        item = SWARM_ADMIN_SCHEMA["parameters"]["properties"]["members"]["items"]["properties"]
        self.assertEqual(
            item["workspace_policy"]["description"],
            "worktree is only declared: create it yourself, and name its path and base commit in the task",
        )


class TestTheSchemaOfKill(unittest.TestCase):
    def test_it_is_permanent_stops_nothing_and_comes_after_the_work_is_safe(self) -> None:
        self.assertIn(
            " kill: retire a Member for good; it does not pause or stop a process. ",
            SWARM_ADMIN_SCHEMA["description"],
        )
        self.assertEqual(
            SWARM_ADMIN_SCHEMA["parameters"]["properties"]["member"]["description"],
            "routes: the Member to suggest a route for. "
            "kill: Member handle. Permanent, and its name never comes back. It does not pause or stop a "
            "process. First secure the work: integrate or keep it, post ACCEPT @<name> on a line of its own, "
            "and stop a resume that Hermes still owes.",
        )


class TestTheCheckAfterARestart(UnfinishedCase):
    STEP = (
        f"call {LIST_CALL} once. Running or waiting_to_resume: wait. Hermes said that it can continue: check"
        " its work, then continue it. Not listed: unknown, an empty list closes nothing; check its work"
        " before you replace it"
    )

    def test_the_summary_gives_one_list_call(self) -> None:
        self.start_team()
        self.ctx.clock.advance(30 * 60)
        (result,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
        self.assertIn(
            f"- Why: run_unconfirmed; next: @dev-1's Run is open but silent (unconfirmed); {self.STEP}.",
            result["context"].splitlines(),
        )
        self.assertLessEqual(len(result["context"]), hooks.LEAD_SUMMARY_MAX_CHARS)


class TestTheCheckInDoctor(CliCase):
    def test_both_languages(self) -> None:
        self.start(self.seed_swarm(), "impl-1")
        self.ctx.clock.advance(1801)
        self.assertIn(
            f"  Next step: from the Lead session, {TestTheCheckAfterARestart.STEP}.",
            self.cli("doctor").out.splitlines(),
        )
        self.ctx.set_setting("language", "pt-BR")
        self.assertIn(
            f"  Próximo passo: na sessão do Lead, chame {LIST_CALL} uma vez. Em execução (running) ou"
            " waiting_to_resume: espere. O Hermes disse que dá para continuar: confira o trabalho e depois"
            " continue o Member. Fora da lista: estado desconhecido, uma lista vazia não encerra nada;"
            " confira o trabalho antes de substituir o Member.",
            self.cli("doctor").out.splitlines(),
        )


class TestTheGuide(unittest.TestCase):
    def test_operations_explain_the_warning_and_its_words(self) -> None:
        guide = (ROOT / "docs" / "operations.md").read_text(encoding="utf-8")
        section = guide.split("## Unfinished work\n", 1)[1].split("\n## ", 1)[0]
        for sentence in (
            'A Member enlisted with `workspace_policy: "worktree"` has a **declared** worktree.',
            "Declaring a worktree does not run Git or create, inspect or remove a directory.",
            "[Work links](#work-links) separately read Git remotes.",
            "It never blocks the call and deletes nothing.",
            "gives the call that lists them all: `hermes -p <profile> swarm-board unfinished <id>`.",
            "the retirement or the close still stands and its answer stays a success.",
        ):
            with self.subTest(sentence=sentence):
                self.assertIn(sentence, section)


if __name__ == "__main__":
    unittest.main()
