"""A larger wave checks no configured route more often: not when it is enlisted, not when it is sent."""

from __future__ import annotations

from typing import Any

from swarm_board.core.member_models import allowed_routes, configured_model
from swarm_board.hermes.tools import marker
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase
from tests.route_work import RouteWork, option

# A near spelling, no option, a job without a route and an unknown word: each way to ask for the routes.
JOBS = ("Reviewer", None, "design", "nope")


class TestWorkOfOneWave(HookTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.sid = ""
        names = ("general", "review", "advisor")
        self.work = RouteWork(*(option(name, f"model-of-{name}") for name in names))
        self.ctx.config = {"model": {"default": "m", "provider": "p"}, "delegation": self.work.delegation}

    def admin(self, copies: int, **args: Any) -> list[int]:
        """The checks of each option for a wave of so many copies of the jobs."""
        jobs = JOBS * copies
        args["members"] = [{"role": "worker", **({"option": job} if job else {})} for job in jobs]
        self.work.taken()
        answer = self.ctx.call_as_lead("swarm_admin", args, session_id=LEAD, conversation_id=LEAD_CONV)
        self.assertTrue(answer["ok"], answer)
        self.sid = answer.get("swarm_id") or self.sid
        self.names = [member["name"] for member in answer["members"]]
        self.assertEqual(len(self.names), len(jobs))
        return self.work.taken()[1]

    def dispatch(self, names: list[str]) -> list[int]:
        tasks = [{"goal": f"{marker(self.sid, name)} Go."} for name in names]
        ids = {"session_id": LEAD, "conversation_id": LEAD_CONV, "task_id": "turn"}
        self.work.taken()
        sent, _ = self.ctx.apply_tool_request("delegate_task", {"tasks": tasks}, **ids)
        wanted = ["review", None, None, None] * (len(names) // len(JOBS))
        self.assertEqual([task.get("option") for task in sent["tasks"]], wanted)
        return self.work.taken()[1]

    def test_the_size_of_a_wave_adds_no_check(self) -> None:
        self.admin(1, action="start", title="Routes")
        few = self.admin(1, action="enlist")
        with self.subTest("dispatch"):
            self.assertEqual(self.dispatch(self.names), [1, 1, 1])
        with self.subTest("enlist"):
            self.assertEqual(self.admin(3, action="enlist"), few)
        with self.subTest("dispatch of more"):
            self.assertEqual(self.dispatch(self.names), [1, 1, 1])
        self.ctx.call_as_lead("swarm_admin", {"action": "close"}, session_id=LEAD, conversation_id=LEAD_CONV)
        with self.subTest("start"):
            self.assertEqual(self.admin(3, action="start", title="Again"), few)

    def test_a_question_for_one_member_checks_each_option_once(self) -> None:
        self.work.taken()
        _, allowed = allowed_routes("routes", self.work.delegation, None)
        self.assertEqual([route.name for route in allowed], ["general", "review", "advisor"])
        self.assertEqual(self.work.taken()[1], [1, 1, 1])

    def test_a_route_of_a_backend_that_is_off_has_no_model(self) -> None:
        self.assertEqual(configured_model(self.work.delegation, "review"), "model-of-review")
        self.assertIsNone(configured_model({**self.work.delegation, "backend": "default"}, "review"))
