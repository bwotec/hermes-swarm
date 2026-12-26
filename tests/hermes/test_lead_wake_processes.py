"""Two processes on one store: whichever of them wakes the Lead, he gets one message."""

from __future__ import annotations

import json
import subprocess
import sys
import unittest
from pathlib import Path

from tests.hermes.test_lead_wake import BLOCKED, ROUTE, LeadWakeCase

_REPO_ROOT = Path(__file__).resolve().parents[2]
_WORKER = f"""
import json, sys, threading
from pathlib import Path
from types import SimpleNamespace
sys.path.insert(0, {str(_REPO_ROOT)!r})
from swarm_board import register
from tests.hermes.fake_ctx import FakeClock, FakePluginContext, on_session_end_payload, pre_llm_call_payload
from tests.hermes.test_hooks import LEAD, LEAD_CONV
path, now, name = sys.argv[1:]
config = {{"plugins": {{"entries": {{"swarm-board": {{"allow_gateway_injection": True}}}}}}}}
ctx = FakePluginContext(db_path=Path(path), clock=FakeClock(float(now)), config=config)
sent = []
ctx.inject_message = lambda text, session_key: sent.append(text) or True
ctx.sessions = SimpleNamespace(identity=lambda: {{"key": {ROUTE!r}}})
register(ctx)

def post(text):
    ids = {{"session_id": f"cs-{{name}}", "conversation_id": LEAD_CONV, "task_id": f"sa-{{name}}"}}
    assert ctx.call_as_child("swarm_post", {{"text": text}}, **ids)["ok"]

def end_of_turn():
    ids = {{"session_id": LEAD, "platform": "desktop", "task_id": "t"}}
    ctx.fire("on_session_end", **{{**on_session_end_payload(failed=False, **ids), "turn_id": "turn-1"}})
    for thread in threading.enumerate():
        if thread.name == "swarm-board-wake":
            thread.join(30)

if name == "lead":
    ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD, turn_id="turn-1"))
else:
    post("warm")
print("ready", flush=True)
sys.stdin.readline()
end_of_turn() if name == "lead" else post({BLOCKED!r})
print(json.dumps(sent))
"""


class TestTwoProcesses(LeadWakeCase):
    def sent_by(self, *names: str) -> list[list[str]]:
        """What each process sent, all started together."""
        args = [sys.executable, "-I", "-B", "-c", _WORKER, str(self.db_path), str(self.ctx.clock())]
        processes = [
            subprocess.Popen(
                [*args, name],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            for name in names
        ]
        for process in processes:
            assert process.stdout is not None
            self.assertEqual(process.stdout.readline(), "ready\n")
        for process in processes:
            assert process.stdin is not None
            process.stdin.write("go\n")
            process.stdin.flush()
        results = []
        for process in processes:
            out, err = process.communicate(timeout=60)
            self.assertEqual(process.returncode, 0, err)
            results.append(json.loads(out))
        return results

    def test_two_members_blocked_at_the_same_moment(self) -> None:
        names = ("free", "head")
        for name in names:
            self.start(name)
        for _ in range(8):
            sent = self.sent_by(*names)
            self.assertEqual(sum(map(len, sent)), 1, sent)
            self.lead_turn()

    def test_his_turn_ends_while_a_post_is_stored(self) -> None:
        self.start("free")
        for _ in range(12):
            sent = self.sent_by("lead", "free")
            self.assertEqual(sum(map(len, sent)), 1, sent)
            self.lead_turn()


if __name__ == "__main__":
    unittest.main()
