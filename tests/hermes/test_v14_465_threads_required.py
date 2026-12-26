"""Worker placement and ownerless task diagnostics through swarm_admin."""

from __future__ import annotations

from typing import Any

from swarm_board.api.handlers import dispatch
from tests.hermes.test_enlist_thread import COORDINATOR_SKILL, EnlistThreadCase
from tests.hermes.test_skills_worker_handoffs import parse_sections, parse_steps

PLAN: dict[str, Any] = {
    "threads": [
        {
            "id": "core",
            "title": "Engine",
            "tasks": [
                {"title": "Parser", "owner": "impl-1"},
                {"id": "lex", "title": "Lexer"},
            ],
        },
        {"title": "Docs", "tasks": [{"title": "Guide", "owner": "future"}]},
        {"id": "ui", "title": "Desktop"},
    ]
}


class TestThreadRequired(EnlistThreadCase):
    def assert_refusal(self, result: dict[str, Any]) -> None:
        self.assertEqual(result.get("error"), "validation_error")
        for label in ("@coder", "Engine", "core/lex", "Docs/Guide", "ui", "Desktop"):
            self.assertIn(label, result["message"])
        self.assertNotIn("core/Parser", result["message"])

    def test_start_refuses_before_creating_swarm(self) -> None:
        result = self.start([{"name": "impl-1"}, {"name": "coder", "brief": "Code."}], plan=PLAN)
        self.assert_refusal(result)
        self.assertEqual(self.admin({"action": "status"}).get("error"), "not_found")

    def test_enlist_refuses_entire_wave_before_any_write_then_accepts_retry(self) -> None:
        sid = self.begin(PLAN)

        def snapshot() -> tuple[Any, ...]:
            status = self.admin({"action": "status"})
            activity = dispatch(self.api, "GET", "/activity", {"swarm_id": sid})
            self.assertEqual(activity.status, 200)
            board = dispatch(self.api, "GET", f"/swarms/{sid}", {})
            self.assertEqual(board.status, 200)
            return (
                status["roster"],
                status["swarm"]["rev"],
                self.plan_of(sid),
                activity.body["events"],
                board.body["messages"],
            )

        before = snapshot()
        wave = [{"name": "writer", "thread": "ui"}, {"name": "coder", "brief": "Code."}]
        self.assert_refusal(self.enlist(wave))
        self.assertEqual(snapshot(), before)
        wave[1].update(thread="core", task="lex")
        self.assertTrue(self.enlist(wave)["ok"])
        self.assertEqual(self.plan_of(sid)["threads"][0]["tasks"][1]["owner"], "coder")

    def test_verifiers_and_scouts_need_no_thread(self) -> None:
        self.assertTrue(self.start([{"name": "check", "role": "verifier"}], plan=PLAN)["ok"])
        for role in ("verifier", "scout"):
            result = self.enlist([{"name": role, "role": role}])
            self.assertTrue(result["ok"])
            self.assertEqual(self.thread_warnings(result), [])

    def test_warnings_follow_the_current_plan_and_roster(self) -> None:
        start = self.start([{"name": "impl-1"}], plan=PLAN)
        self.assertIn("Plan tasks without an owner: core/lex, Docs/Guide", start["warnings"])
        enlist = self.enlist([{"name": "coder", "thread": "Engine", "task": "Lexer"}])
        self.assertIn("Plan tasks without an owner: Docs/Guide", enlist["warnings"])
        self.assertNotIn("core/lex", str(enlist["warnings"]))
        plan = self.admin({"action": "plan", "plan": PLAN})
        self.assertEqual(plan.get("warnings"), ["Plan tasks without an owner: core/lex, Docs/Guide"])
        future = self.enlist([{"name": "future"}])
        self.assertIn("Plan tasks without an owner: core/lex", future["warnings"])
        self.assertNotIn("Docs/Guide", str(future["warnings"]))

    def test_portuguese_diagnostics_keep_plan_identities(self) -> None:
        self.ctx.set_setting("language", "pt-BR")
        result = self.start([{"name": "impl-1"}, {"name": "coder"}], plan=PLAN)
        self.assertIn("Frentes: core (Engine), Docs, ui (Desktop)", result["message"])
        start = self.start([{"name": "impl-1"}], plan=PLAN)
        self.assertIn("Tarefas do Plano sem dono: core/lex, Docs/Guide", start["warnings"])

    def test_start_and_enlist_instructions(self) -> None:
        text = COORDINATOR_SKILL.read_text(encoding="utf-8")
        start = parse_sections(text)["Start: one call, then one dispatch"]
        later = parse_sections((COORDINATOR_SKILL.parent / "references/later-waves.md").read_text("utf-8"))
        self.assertIn(
            "   - In a threaded Plan each worker must own a task or `start` refuses the Wave. Verifiers "
            "and scouts need no thread. Revise only for goal, stage, roster or ownership changes. Keep "
            "acceptance in posts and checks.",
            parse_steps(start)[1].splitlines(),
        )
        self.assertIn(
            "- In a threaded Plan, `enlist` refuses a worker without a `thread` unless it "
            "already owns a task; verifiers and scouts need no thread.",
            later["Enlist"].splitlines(),
        )
        self.assertIn(
            "- Check `start`, `enlist` and `plan` warnings for tasks without an owner by "
            "`thread/task`. Resolve them before dispatch. If an owner of a shared task was retired "
            "before delivering or after a rejected delivery, the task stays open until you replace "
            'that name in the `owner` list with `swarm_admin(action="plan", plan=...)`.',
            later["Revise the Plan"].splitlines(),
        )
