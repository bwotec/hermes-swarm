"""Several owners of one Plan task through swarm_admin: what is accepted, warned about and refused."""

from __future__ import annotations

from typing import Any

from tests.hermes.test_enlist_thread import EnlistThreadCase


def _plan(*owners: Any) -> dict[str, Any]:
    tasks = [{"title": f"Task {number}", "owner": owner} for number, owner in enumerate(owners, 1)]
    return {"threads": [{"id": "core", "title": "Engine", "tasks": tasks}]}


class TestSeveralOwners(EnlistThreadCase):
    def test_a_worker_named_in_a_list_has_its_task(self) -> None:
        plan = _plan(["impl-1", "impl-2"])
        started = self.start([{"name": "impl-1"}, {"name": "impl-2"}], plan=plan)
        self.assertTrue(started["ok"], started)
        self.assertNotIn("Plan tasks", str(started["warnings"]))
        self.assertEqual(self.plan_of(started["swarm_id"]), plan)

    def test_a_worker_in_no_list_is_refused(self) -> None:
        refused = self.start(
            [{"name": "impl-1"}, {"name": "impl-2"}, {"name": "impl-3"}], plan=_plan(["impl-1", "impl-2"])
        )
        self.assertEqual(refused["error"], "validation_error")
        self.assertIn("Workers without a task: @impl-3", refused["message"])

    def test_a_name_of_a_list_that_is_not_on_the_roster_gets_a_warning(self) -> None:
        plan = _plan(["impl-1", "later-1", "ghost"], ["later-1", "ghost"], "impl-1")
        started = self.start([{"name": "impl-1"}], plan=plan)
        partly = "Plan tasks that wait for a name that is not on the roster: core/Task 1 (later-1, ghost)"
        self.assertEqual(started["warnings"], ["Plan tasks without an owner: core/Task 2", partly])
        later = self.enlist([{"name": "later-1"}])
        self.assertIn(
            "Plan tasks that wait for a name that is not on the roster: "
            "core/Task 1 (ghost), core/Task 2 (ghost)",
            later["warnings"],
        )
        self.assertNotIn("without an owner", str(later["warnings"]))
        revised = self.admin({"action": "plan", "plan": _plan(["impl-1", "later-1"])})
        self.assertEqual(revised.get("warnings"), [])

    def test_the_warning_in_portuguese(self) -> None:
        self.ctx.set_setting("language", "pt-BR")
        started = self.start([{"name": "impl-1"}], plan=_plan(["impl-1", "ghost"]))
        self.assertEqual(
            started["warnings"],
            ["Tarefas do Plano que esperam um nome que não está no Swarm: core/Task 1 (ghost)"],
        )

    def test_enlist_refuses_a_task_that_has_an_owner_and_takes_one_that_names_the_member(self) -> None:
        sid = self.start([{"name": "impl-1"}], plan=_plan(["impl-1", "impl-2"], ["ghost", "nobody"]))[
            "swarm_id"
        ]
        before = self.plan_of(sid)
        refused = self.enlist([{"name": "impl-3", "thread": "core", "task": "Task 1"}])
        self.assertEqual(refused["error"], "validation_error")
        self.assertIn("Plan task 'Task 1' in thread 'core' is already owned by 'impl-1'", refused["message"])
        self.assertEqual(self.plan_of(sid), before)

        named = self.enlist([{"name": "impl-2", "thread": "core", "task": "Task 1"}])
        self.assertTrue(named["ok"], named)
        self.assertEqual(self.plan_of(sid), before)
        self.assertEqual(self.plan_revisions(sid), [])

        free = self.enlist([{"name": "impl-3", "thread": "core", "task": "Task 2"}])
        self.assertTrue(free["ok"], free)
        self.assertEqual(self.plan_of(sid)["threads"][0]["tasks"][1], {"title": "Task 2", "owner": "impl-3"})
