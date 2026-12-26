"""Thread and task times in the Swarm detail answer, driven through the HTTP API on a real store."""

from __future__ import annotations

import sqlite3
import unittest
from typing import Any

from swarm_board.core.board import MemberDispatch
from swarm_board.core.models import MemberSpec, RunBinding, SwarmSpec

from .test_http_api import _ApiCase

INITIAL_PLAN: dict[str, Any] = {
    "goal": {"title": "Ship thread times", "summary": "Record starts and ends."},
    "threads": [
        {
            "id": "build",
            "title": "Build",
            "tasks": [
                {"id": "parser", "title": "Parser", "owner": "impl-1"},
                {"id": "cli", "title": "CLI", "owner": "impl-2"},
            ],
        },
        {
            "title": "Docs",
            "tasks": [{"title": "README", "owner": "impl-1"}],
        },
    ],
}

REPLACED_PLAN: dict[str, Any] = {
    "goal": {"title": "Ship thread times", "summary": "Record starts and ends."},
    "threads": [
        {
            "id": "build",
            "title": "Build pipeline",
            "tasks": [
                {"id": "parser", "title": "Parser core", "owner": "impl-1"},
                {"id": "cli", "title": "CLI", "owner": "impl-2"},
                {"title": "README", "owner": "impl-1"},
            ],
        },
        {
            "id": "docs",
            "title": "Docs",
            "tasks": [{"title": "Guide", "owner": "impl-1"}],
        },
    ],
}

RENAMED_PLAN: dict[str, Any] = {
    "goal": {"title": "Ship thread times", "summary": "Record starts and ends."},
    "threads": [
        {
            "id": "build",
            "title": "Build pipeline",
            "tasks": [
                {"id": "parser", "title": "Parser core", "owner": "impl-1"},
                {"id": "cli", "title": "CLI", "owner": "impl-2"},
                {"title": "README", "owner": "impl-1"},
            ],
        },
        {
            "id": "docs",
            "title": "Documentation",
            "tasks": [{"title": "Guide", "owner": "impl-1"}],
        },
        {
            "title": "Ops",
            "tasks": [{"title": "Deploy", "owner": "impl-3"}],
        },
    ],
}


def _times(start: int, end: int | None = None, reopened: bool = False) -> dict[str, Any]:
    return {"start": start, "end": end, "reopened": reopened}


class _ThreadTimesCase(_ApiCase):
    def make_swarm(self, plan: dict[str, Any] = INITIAL_PLAN) -> str:
        swarm = self.board().create_swarm(
            SwarmSpec(
                title="Thread times",
                lead_session_id="lead-1",
                lead_conversation_id="conv-lead-1",
                goal="Ship thread times",
                plan=plan,
                members=tuple(MemberSpec(name=n) for n in ("impl-1", "impl-2", "impl-3")),
            )
        )
        return swarm.id

    def now(self) -> int:
        return int(self.clock.now)

    def times(self, swarm_id: str) -> dict[str, Any]:
        body = self.get_ok(f"/swarms/{swarm_id}")
        self.assertEqual(body["unchanged"], False)
        self.assertEqual(body["mode"], "full")
        times: dict[str, Any] = body["thread_times"]
        return times

    def start_run(self, swarm_id: str, member: str, subagent: str, child: str) -> None:
        self.board().bind_member_run(
            swarm_id, member, RunBinding(subagent_id=subagent, child_session_id=child)
        )

    def done_thread(self) -> tuple[str, dict[str, Any], dict[str, Any]]:
        plan: dict[str, Any] = {
            "goal": "One done thread",
            "threads": [{"title": "Build", "tasks": [{"title": "Parser", "owner": "impl-1"}]}],
        }
        swarm_id = self.make_swarm(plan)
        self.clock.advance(10)
        t_start = self.now()
        self.start_run(swarm_id, "impl-1", "sa-1", "cs-1")
        self.clock.advance(10)
        t_done = self.now()
        self.post(swarm_id, "impl-1", "[done] parser shipped")
        before = {
            "Build": {
                **_times(t_start, t_done),
                "tasks": {"Parser": _times(t_start, t_done)},
            }
        }
        self.assertEqual(self.times(swarm_id), before)
        return swarm_id, plan, before

    def reopen_count(self, swarm_id: str) -> int:
        conn = sqlite3.connect(str(self.db_path))
        try:
            row = conn.execute(
                "SELECT COUNT(*) FROM thread_events WHERE swarm_id = ? AND kind = 'reopen'",
                (swarm_id,),
            ).fetchone()
            assert row is not None
            return int(row[0])
        finally:
            conn.close()


class TestThreadTimesFreshSwarm(_ThreadTimesCase):
    def test_fresh_structured_plan_has_null_times_per_identity(self) -> None:
        swarm_id = self.make_swarm()
        self.assertEqual(self.times(swarm_id), {"build": None, "Docs": None})

    def test_old_shape_plan_without_ids_lists_label_only_threads_with_null_times(self) -> None:
        swarm_id = self.make_swarm({"tasks": {"impl-1": "routes"}, "threads": ["api"]})
        self.assertEqual(self.times(swarm_id), {"api": None})


class TestThreadTimesLabelOnly(_ThreadTimesCase):
    def test_done_thread_with_bare_label_is_null_without_reopen_and_restores_its_times(self) -> None:
        swarm_id, plan, before = self.done_thread()
        self.board().update_plan(swarm_id, {"goal": "One done thread", "threads": ["Build"]})
        self.assertEqual(self.times(swarm_id), {"Build": None})
        self.assertEqual(self.reopen_count(swarm_id), 0)

        self.board().update_plan(swarm_id, plan)
        self.assertEqual(self.times(swarm_id), before)
        self.assertEqual(self.reopen_count(swarm_id), 0)

    def test_done_thread_with_title_only_object_is_null_without_reopen_and_restores_its_times(self) -> None:
        swarm_id, plan, before = self.done_thread()
        self.board().update_plan(swarm_id, {"goal": "One done thread", "threads": [{"title": "Build"}]})
        self.assertEqual(self.times(swarm_id), {"Build": None})
        self.assertEqual(self.reopen_count(swarm_id), 0)

        self.board().update_plan(swarm_id, plan)
        self.assertEqual(self.times(swarm_id), before)
        self.assertEqual(self.reopen_count(swarm_id), 0)


class TestThreadTimesLifecycle(_ThreadTimesCase):
    def test_start_dispatch_posts_done_reopen_and_plan_replacements(self) -> None:
        swarm_id = self.make_swarm()
        self.assertEqual(self.times(swarm_id), {"build": None, "Docs": None})

        self.clock.advance(10)
        self.board().record_member_dispatches(swarm_id, (MemberDispatch("impl-1", "sa-p1", "del-1", "fast"),))
        self.assertEqual(self.times(swarm_id), {"build": None, "Docs": None})

        self.clock.advance(10)
        t_start1 = self.now()
        self.start_run(swarm_id, "impl-1", "sa-p1", "cs-p1")
        self.assertEqual(
            self.times(swarm_id),
            {
                "build": {
                    **_times(t_start1),
                    "tasks": {"parser": _times(t_start1), "cli": None},
                },
                "Docs": {
                    **_times(t_start1),
                    "tasks": {"README": _times(t_start1)},
                },
            },
        )

        self.clock.advance(10)
        self.board().record_member_dispatches(swarm_id, (MemberDispatch("impl-2", "sa-c1", "del-2", "fast"),))
        t_start2 = self.now()
        self.start_run(swarm_id, "impl-2", "sa-c1", "cs-c1")
        self.assertEqual(
            self.times(swarm_id),
            {
                "build": {
                    **_times(t_start1),
                    "tasks": {"parser": _times(t_start1), "cli": _times(t_start2)},
                },
                "Docs": {
                    **_times(t_start1),
                    "tasks": {"README": _times(t_start1)},
                },
            },
        )

        self.clock.advance(20)
        t_done1 = self.now()
        self.post(swarm_id, "impl-1", "[done] parser shipped")
        self.assertEqual(
            self.times(swarm_id),
            {
                "build": {
                    **_times(t_start1),
                    "tasks": {"parser": _times(t_start1, t_done1), "cli": _times(t_start2)},
                },
                "Docs": {
                    **_times(t_start1, t_done1),
                    "tasks": {"README": _times(t_start1, t_done1)},
                },
            },
        )

        self.clock.advance(20)
        t_done2 = self.now()
        self.post(swarm_id, "impl-2", "[done] cli ready")
        self.assertEqual(
            self.times(swarm_id),
            {
                "build": {
                    **_times(t_start1, t_done2),
                    "tasks": {
                        "parser": _times(t_start1, t_done1),
                        "cli": _times(t_start2, t_done2),
                    },
                },
                "Docs": {
                    **_times(t_start1, t_done1),
                    "tasks": {"README": _times(t_start1, t_done1)},
                },
            },
        )

        # Run stop alone keeps the done state; resuming the Member leaves Done and reopens its task/thread.
        self.clock.advance(30)
        self.board().finish_member_run("cs-c1")
        self.assertEqual(
            self.times(swarm_id)["build"],
            {
                **_times(t_start1, t_done2),
                "tasks": {
                    "parser": _times(t_start1, t_done1),
                    "cli": _times(t_start2, t_done2),
                },
            },
        )
        self.clock.advance(10)
        t_resume = self.now()
        self.start_run(swarm_id, "impl-2", "sa-c2", "cs-c2")
        self.assertEqual(
            self.times(swarm_id),
            {
                "build": {
                    **_times(t_start1, t_done2, reopened=True),
                    "tasks": {
                        "parser": _times(t_start1, t_done1),
                        "cli": _times(t_start2, t_done2, reopened=True),
                    },
                },
                "Docs": {
                    **_times(t_start1, t_done1),
                    "tasks": {"README": _times(t_start1, t_done1)},
                },
            },
            t_resume,
        )

        self.clock.advance(40)
        t_done3 = self.now()
        self.post(swarm_id, "impl-2", "[done] cli ready again")
        self.assertEqual(
            self.times(swarm_id),
            {
                "build": {
                    **_times(t_start1, t_done3, reopened=True),
                    "tasks": {
                        "parser": _times(t_start1, t_done1),
                        "cli": _times(t_start2, t_done3, reopened=True),
                    },
                },
                "Docs": {
                    **_times(t_start1, t_done1),
                    "tasks": {"README": _times(t_start1, t_done1)},
                },
            },
        )

        # Replacement: build matched by id (renamed title), Docs gains an id while keeping its title,
        # a moved task starts fresh and a new task starts at the replacement time.
        self.clock.advance(60)
        t_replace = self.now()
        self.board().update_plan(swarm_id, REPLACED_PLAN)
        self.assertEqual(
            self.times(swarm_id),
            {
                "build": {
                    **_times(t_start1, t_done3, reopened=True),
                    "tasks": {
                        "parser": _times(t_start1, t_done1),
                        "cli": _times(t_start2, t_done3, reopened=True),
                        "README": _times(t_replace, t_replace),
                    },
                },
                "docs": {
                    **_times(t_start1, t_done1),
                    "tasks": {"Guide": _times(t_replace, t_replace)},
                },
            },
        )

        # Renaming Docs now that it carries id "docs" keeps its key and its times.
        self.clock.advance(50)
        t_rename = self.now()
        self.board().update_plan(swarm_id, RENAMED_PLAN)
        self.assertEqual(
            self.times(swarm_id),
            {
                "build": {
                    **_times(t_start1, t_done3, reopened=True),
                    "tasks": {
                        "parser": _times(t_start1, t_done1),
                        "cli": _times(t_start2, t_done3, reopened=True),
                        "README": _times(t_replace, t_replace),
                    },
                },
                "docs": {
                    **_times(t_start1, t_done1),
                    "tasks": {"Guide": _times(t_replace, t_replace)},
                },
                "Ops": None,
            },
            t_rename,
        )

        # Full and delta answers carry the same times; unchanged stays unaffected.
        full = self.get_ok(f"/swarms/{swarm_id}")
        delta = self.get_ok(f"/swarms/{swarm_id}", since=str(full["head_seq"]))
        self.assertEqual((delta["mode"], delta["thread_times"]), ("delta", full["thread_times"]))
        unchanged = self.get_ok(f"/swarms/{swarm_id}", rev=str(full["rev"]), since=str(full["head_seq"]))
        self.assertEqual(unchanged["unchanged"], True)
        self.assertNotIn("thread_times", unchanged)
        self.assertEqual(
            set(unchanged),
            {"id", "rev", "unchanged", "overview", "stall", "stall_episode", "lead_ended", "open_decisions"},
        )


if __name__ == "__main__":
    unittest.main()
