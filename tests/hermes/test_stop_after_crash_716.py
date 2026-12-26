"""Which Run a stop ends when Hermes crashed, or when more than one Hermes process uses the store.

Each Hermes here is a real process that drives the registered hooks, so a crash is a real SIGKILL.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

from swarm_board.api.handlers import ApiContext, dispatch
from tests.hermes.fake_ctx import subagent_start_payload, subagent_stop_payload
from tests.hermes.test_hooks import LEAD, HookTestCase

_REPO_ROOT = Path(__file__).resolve().parents[2]
_HERMES = f"""
import json, sys
from pathlib import Path
sys.path.insert(0, {str(_REPO_ROOT)!r})
from tests.hermes.fake_ctx import FakePluginContext

def load():
    for name in [n for n in sys.modules if n.split(".")[0] == "swarm_board"]:
        del sys.modules[name]
    import swarm_board
    ctx = FakePluginContext(db_path=Path(sys.argv[1]))
    swarm_board.register(ctx)
    return ctx

ctx = load()
for line in sys.stdin:
    hook, now, payload = json.loads(line)
    if hook == "reload":
        ctx = load()
    elif hook == "checkin":
        ctx.clock.now = now
        assert ctx.call_as_child("swarm_read", payload.pop("args"), **payload)["ok"]
    else:
        ctx.clock.now = now
        ctx.fire(hook, **payload)
    print("ok", flush=True)
"""


class HermesProcess:
    """One running Hermes with the plugin."""

    def __init__(self, case: StopCase, *, plugin_host: bool = False) -> None:
        env = {k: v for k, v in os.environ.items() if k != "HERMES_PLUGIN_HOST_PROCESS"}
        if plugin_host:
            env["HERMES_PLUGIN_HOST_PROCESS"] = "1"
        self.case = case
        self.process = subprocess.Popen(
            [sys.executable, "-I", "-B", "-c", _HERMES, str(case.db_path)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
            env=env,
        )
        case.addCleanup(self.crash)

    def send(self, hook: str, second: float = 0, payload: dict[str, Any] | None = None) -> None:
        assert self.process.stdin is not None and self.process.stdout is not None
        self.process.stdin.write(json.dumps([hook, self.case.zero + second, payload]) + "\n")
        self.process.stdin.flush()
        self.case.assertEqual(self.process.stdout.readline(), "ok\n")

    def start(self, second: float) -> None:
        goal = f"[swarm:{self.case.sid} member:impl-1] Build."
        self.send(
            "subagent_start",
            second,
            subagent_start_payload(
                parent_session_id=LEAD, child_subagent_id="impl", child_session_id="build", child_goal=goal
            ),
        )

    def stop(self, second: float, ms: int, status: str) -> None:
        payload = subagent_stop_payload(parent_session_id=LEAD, child_session_id="build", child_status=status)
        self.send("subagent_stop", second, {**payload, "duration_ms": ms})

    def reload_plugin(self) -> None:
        """What `hermes plugins install` does in a running gateway: every module of the plugin is new."""
        self.send("reload")

    def crash(self) -> None:
        self.process.kill()
        self.process.communicate()


class StopCase(HookTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.sid = self.start_swarm()
        self.zero = int(self.ctx.clock())

    def check(self, state: str, *rows: tuple[str | None, int | None]) -> None:
        member = self.core().get_member(self.sid, "impl-1")
        assert member is not None
        runs = self.core().list_member_runs(self.sid, member="impl-1")
        ends = [(r.end_status, None if r.ended_at is None else r.ended_at - self.zero) for r in runs]
        self.assertEqual((member.run_state, ends), (state, list(rows)))


class TestStopAfterCrash(StopCase):
    def resume_after_a_crash(self, ms: int) -> None:
        """The interrupted Run has 30 seconds on the Board."""
        first = HermesProcess(self)
        first.start(0)
        first.crash()
        second = HermesProcess(self)
        second.start(30)
        end = 31 + ms // 1000
        second.stop(end, ms, "completed")
        self.check("stopped", ("unknown", 30), ("completed", end))

    def test_a_resumed_run_shorter_than_the_interrupted_one(self) -> None:
        self.resume_after_a_crash(1_200)

    def test_a_resumed_run_as_long_as_the_interrupted_one(self) -> None:
        self.resume_after_a_crash(30_000)

    def test_a_resumed_run_longer_than_the_interrupted_one(self) -> None:
        self.resume_after_a_crash(90_000)

    def test_two_crashes_in_a_row(self) -> None:
        for second in (0, 30):
            hermes = HermesProcess(self)
            hermes.start(second)
            hermes.crash()
        third = HermesProcess(self)
        third.start(60)
        third.stop(62, 1_200, "failed")
        self.check("stopped", ("unknown", 30), ("unknown", 60), ("failed", 62))

    def test_a_member_that_the_lead_continues_after_the_crash(self) -> None:
        first = HermesProcess(self)
        first.start(0)
        first.crash()
        second = HermesProcess(self)
        second.start(30)
        # The Lead continues it after its cleanup and before its stop, which then comes late.
        second.start(40)
        second.stop(40.5, 9_500, "interrupted")
        self.check("running", ("unknown", 30), ("interrupted", 40), (None, None))
        second.stop(45, 5_000, "completed")
        self.check("stopped", ("unknown", 30), ("interrupted", 40), ("completed", 45))

    def test_a_start_that_a_closed_swarm_refuses_leaves_no_open_run(self) -> None:
        first = HermesProcess(self)
        first.start(0)
        first.crash()
        self.core().close_swarm(self.sid)
        second = HermesProcess(self)
        second.start(30)
        second.stop(32, 1_200, "completed")
        self.check("stopped", ("completed", 32))


class TestHistory(StopCase):
    def details(self, path: str, key: str) -> list[dict[str, Any]]:
        events = dispatch(ApiContext(db_path=self.db_path, clock=self.ctx.clock), "GET", path, {}).body[key]
        return [event["detail"] for event in events if event["action"] == "run_start"]

    def test_the_name_of_the_process_is_stored_and_not_shown(self) -> None:
        HermesProcess(self).start(0)
        shown = {"run_id": 1, "subagent_id": "impl", "child_session_id": "build", "delegation_id": None}
        self.assertEqual(self.details("/activity", "events"), [shown])
        (stored,) = self.details(f"/swarms/{self.sid}/raw", "audit_events")
        self.assertEqual(len(stored.pop("process")), 16)
        self.assertEqual(stored, shown)


class TestStopWithoutCrash(StopCase):
    def test_two_live_processes_each_end_their_own_run(self) -> None:
        lead, gateway = HermesProcess(self), HermesProcess(self)
        lead.start(0)
        gateway.start(30)
        gateway.stop(50, 20_000, "completed")
        self.check("stopped", ("unknown", 30), ("completed", 50))
        lead.stop(60, 20_000, "failed")
        self.check("stopped", ("failed", 30), ("completed", 50))

    def test_a_late_stop_of_another_process_leaves_the_open_run_alone(self) -> None:
        lead, gateway = HermesProcess(self), HermesProcess(self)
        lead.start(0)
        gateway.start(30)
        lead.start(40)
        gateway.stop(51, 9_500, "failed")  # it ended before 40; its hook waited for a sibling
        self.check("running", ("unknown", 30), ("unknown", 40), (None, None))
        lead.stop(110, 70_000, "completed")
        self.check("stopped", ("unknown", 30), ("unknown", 40), ("completed", 110))

    def test_a_stop_of_another_process_during_the_open_run_leaves_it_alone(self) -> None:
        lead, gateway = HermesProcess(self), HermesProcess(self)
        lead.start(0)
        gateway.start(30)
        lead.start(31)
        gateway.stop(34, 3_400, "failed")
        self.check("running", ("unknown", 30), ("unknown", 31), (None, None))
        lead.stop(101, 70_000, "completed")
        self.check("stopped", ("unknown", 30), ("unknown", 31), ("completed", 101))

    def test_a_stop_without_a_duration_ends_only_a_run_of_its_own_process(self) -> None:
        lead, gateway = HermesProcess(self), HermesProcess(self)
        lead.start(0)
        gateway.start(30)
        lead.stop(50, 0, "failed")
        self.check("running", ("unknown", 30), (None, None))
        gateway.stop(60, 0, "completed")
        self.check("stopped", ("unknown", 30), ("completed", 60))

    def test_a_stop_of_another_process_when_no_earlier_run_waits(self) -> None:
        lead, gateway = HermesProcess(self), HermesProcess(self)
        lead.start(0)
        gateway.stop(20, 20_000, "failed")
        self.check("running", (None, None))
        lead.stop(50, 50_000, "completed")
        self.check("stopped", ("completed", 50))

    def refused_start_in_a_closed_swarm(self, ms: int) -> None:
        lead, gateway = HermesProcess(self), HermesProcess(self)
        lead.start(0)
        self.core().close_swarm(self.sid)
        gateway.start(30)
        gateway.stop(32, ms, "completed")
        self.check("stopped", ("completed", 32))

    def test_a_closed_swarm_keeps_its_fallback_across_two_processes(self) -> None:
        self.refused_start_in_a_closed_swarm(1_200)

    def test_a_closed_swarm_keeps_its_fallback_without_a_duration(self) -> None:
        self.refused_start_in_a_closed_swarm(0)

    def test_a_late_stop_after_a_reload_of_the_plugin(self) -> None:
        hermes = HermesProcess(self)
        hermes.start(0)
        hermes.reload_plugin()
        hermes.start(30)
        hermes.stop(50, 20_000, "failed")  # fits both Runs
        self.check("running", ("unknown", 30), (None, None))
        hermes.stop(100, 20_000, "failed")
        self.check("running", ("failed", 30), (None, None))

    def test_a_restart_of_the_gateway_ends_no_run_of_a_lead_on_the_command_line(self) -> None:
        lead = HermesProcess(self)
        lead.start(0)
        lock = self.root / "gateway.lock"
        lock.write_text('{"pid": 1}')
        os.utime(lock, (self.zero + 20, self.zero + 20))
        lead.start(30)
        lead.stop(50, 20_000, "failed")
        self.check("running", ("unknown", 30), (None, None))

    def test_a_new_plugin_host_does_not_prove_a_crash_of_hermes(self) -> None:
        first = HermesProcess(self, plugin_host=True)
        first.start(0)
        first.crash()
        second = HermesProcess(self, plugin_host=True)
        second.start(30)
        second.stop(50, 20_000, "failed")
        self.check("running", ("unknown", 30), (None, None))
