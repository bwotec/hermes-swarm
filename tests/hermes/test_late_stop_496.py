"""A Wave and later executions share one child session, not one stop."""

from pathlib import Path

from swarm_board.core.projection import derive_overview, detect_stall, read_snapshot
from tests.hermes.fake_ctx import subagent_stop_payload
from tests.hermes.test_cli import CliCase
from tests.hermes.test_hooks import LEAD, HookTestCase


class TestLateStop(HookTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.sid = self.start_swarm()
        self.zero = int(self.ctx.clock())
        self.start_at(0)
        self.spawn("rev", "review", goal=f"[swarm:{self.sid} member:rev-1] Review.")

    def start_at(self, second: float) -> None:
        self.ctx.clock.now = self.zero + second
        self.spawn("impl", "build", goal=f"[swarm:{self.sid} member:impl-1] Build.")

    def stop_at(self, second: float, ms: int, status: str, session: str = "build") -> None:
        self.ctx.clock.now = self.zero + second
        payload = subagent_stop_payload(parent_session_id=LEAD, child_session_id=session, child_status=status)
        payload["duration_ms"] = ms
        self.ctx.fire("subagent_stop", **payload)

    def check(self, state: str, *rows: tuple[str | None, int | None]) -> None:
        board = self.core()
        member = board.get_member(self.sid, "impl-1")
        assert member is not None
        self.assertEqual(member.run_state, state)
        self.assertEqual(
            [
                (r.end_status, None if r.ended_at is None else r.ended_at - self.zero)
                for r in board.list_member_runs(self.sid, member="impl-1")
            ],
            list(rows),
        )

    def test_wave_stop_then_own_stop(self) -> None:
        self.start_at(30)
        self.stop_at(100, 20_000, "failed")
        self.stop_at(100, 100_000, "completed", "review")
        self.check("running", ("failed", 30), (None, None))
        (review,) = self.core().list_member_runs(self.sid, member="rev-1")
        self.assertEqual((review.end_status, review.ended_at), ("completed", self.zero + 100))
        snapshot = read_snapshot(self.core().db, self.sid)
        assert snapshot is not None
        info = detect_stall(snapshot, now=self.zero + 800)
        self.assertEqual((info.stalled, info.needs_you), (False, False))
        self.stop_at(900, 870_000, "completed")
        self.check("stopped", ("failed", 30), ("completed", 900))

    def test_continue_ends_before_join(self) -> None:
        self.start_at(30)
        self.stop_at(80, 50_000, "completed")
        self.check("stopped", ("unknown", 30), ("completed", 80))
        self.stop_at(150, 20_000, "failed")
        self.check("stopped", ("failed", 30), ("completed", 80))

    def test_wave_stop_during_second_continue(self) -> None:
        self.start_at(30)
        self.stop_at(80, 50_000, "interrupted")
        self.start_at(90)
        self.stop_at(150, 20_000, "failed")
        self.check("running", ("failed", 30), ("interrupted", 80), (None, None))
        self.stop_at(180, 90_000, "completed")
        self.check("stopped", ("failed", 30), ("interrupted", 80), ("completed", 180))

    def test_continue_between_cleanup_and_stop(self) -> None:
        self.stop_at(20, 20_000, "failed")
        self.start_at(30)
        self.start_at(80.001)
        self.stop_at(80.002, 50_000, "interrupted")
        self.check("running", ("failed", 20), ("interrupted", 80), (None, None))
        self.stop_at(150, 70_000, "completed")
        self.check("stopped", ("failed", 20), ("interrupted", 80), ("completed", 150))

    def test_missing_wave_stop(self) -> None:
        self.start_at(30)
        self.stop_at(80, 50_000, "completed")
        self.start_at(90)
        self.stop_at(180, 90_000, "interrupted")
        self.check("stopped", ("unknown", 30), ("completed", 80), ("interrupted", 180))

    def test_join_inside_band(self) -> None:
        self.start_at(30)
        self.stop_at(50, 20_000, "failed")
        self.check("running", ("unknown", 30), (None, None))
        snapshot = read_snapshot(self.core().db, self.sid)
        assert snapshot is not None
        rows = derive_overview(snapshot, now=self.zero + 1831)
        self.assertEqual({r.name: r.rule for r in rows}["impl-1"], "run_unconfirmed")

    def test_unknown_host_status_is_not_supersession(self) -> None:
        self.stop_at(20, 20_000, "other")
        self.start_at(30)
        self.stop_at(40, 10_000, "completed")
        self.check("stopped", ("unknown", 20), ("completed", 40))

    def test_band_edges_and_repeated_ambiguous_stop(self) -> None:
        self.start_at(30)
        self.stop_at(48, 20_000, "failed")
        self.check("running", ("unknown", 30), (None, None))
        self.stop_at(60, 20_000, "failed")
        self.check("running", ("unknown", 30), (None, None))
        self.stop_at(70, 40_000, "completed")
        self.check("stopped", ("unknown", 30), ("completed", 70))

    def test_zero_duration_uses_open_run(self) -> None:
        self.start_at(30)
        self.stop_at(50, 0, "failed")
        self.check("stopped", ("unknown", 30), ("failed", 50))

    def test_ordinary_order_and_duplicate_after_close(self) -> None:
        self.stop_at(20, 20_000, "failed")
        self.start_at(30)
        self.stop_at(50, 20_000, "completed")
        self.stop_at(51, 20_000, "interrupted")
        self.check("stopped", ("failed", 20), ("completed", 50))

    def test_stop_after_refused_start_when_no_earlier_duration_fits(self) -> None:
        self.start_at(30)
        self.core().close_swarm(self.sid)
        self.start_at(90)
        self.stop_at(190, 100_000, "completed")
        self.check("stopped", ("unknown", 30), ("completed", 190))

    def test_kill_and_close_before_join(self) -> None:
        self.start_at(30)
        self.core().kill_member(self.sid, "impl-1")
        self.core().close_swarm(self.sid)
        self.stop_at(100, 20_000, "failed")
        self.check("killed", ("failed", 30), (None, None))
        self.stop_at(120, 90_000, "completed")
        self.check("killed", ("failed", 30), ("completed", 120))


ADVICE = (
    'call `delegate_task(action="list")` once. Running or `waiting_to_resume`: wait. '
    "Resumable: check its work, then continue it. Not listed: unknown; check before you replace it."
)
STEP = (
    'from the Lead session, call `delegate_task(action="list")` once. Running or `waiting_to_resume`: wait. '
    "Hermes said that it can continue: check its work, then continue it. Not listed: unknown, an empty list "
    "closes nothing; check its work before you replace it."
)
ROOT = Path(__file__).resolve().parents[2]


class TestUnconfirmedAdvice(CliCase):
    def test_doctor(self) -> None:
        self.start(self.seed_swarm(), "impl-1")
        self.ctx.clock.advance(1801)
        self.assertIn("  Next step: " + STEP.replace("`", ""), self.cli("doctor").out.splitlines())
        self.ctx.set_setting("language", "pt-BR")
        self.assertIn(
            '  Próximo passo: na sessão do Lead, chame delegate_task(action="list") uma vez. Em execução '
            "(running) ou waiting_to_resume: espere. O Hermes disse que dá para continuar: confira o "
            "trabalho e depois continue o Member. Fora da lista: estado desconhecido, uma lista "
            "vazia não encerra nada; confira o trabalho antes de substituir o Member.",
            self.cli("doctor").out.splitlines(),
        )

    def test_operations(self) -> None:
        text = (ROOT / "docs/operations.md").read_text().split("## When something fails")[1].split("##")[0]
        self.assertIn(
            "For an unconfirmed Member (Run open but silent for 15 minutes, or 1.5 \u00d7 `stall_minutes` if "
            "that is longer), or for an interrupted Member on the Lead\u2019s restart list, " + STEP,
            text,
        )
        self.assertIn(
            "The Lead\u2019s restart list omits everyone below an interrupted manager, "
            "even if an intermediate manager was not interrupted.",
            text,
        )

    def test_coordinator(self) -> None:
        text = (ROOT / "skills/coordinator/SKILL.md").read_text()
        running = text.split("## While the Swarm runs")[1].split("##")[0]
        resume = text.split("## Resume, retire, close")[1].split("##")[0]
        self.assertIn(
            "For an unconfirmed Member (Run open but silent for max(15 minutes, 1.5 \u00d7 `stall_minutes`)) "
            "or after a restart, " + ADVICE,
            running,
        )
        self.assertIn(
            "Get the id from the `stopped` roster row or resume hint. For unconfirmed Runs follow"
            " the check above.",
            resume,
        )
