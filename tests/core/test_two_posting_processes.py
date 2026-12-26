"""Two processes post at the same instant: one key is one post, and the limit is one for both."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from swarm_board.core.board import SwarmBoard
from swarm_board.core.db import SwarmDB
from swarm_board.core.models import MemberSpec, SwarmSpec

_REPO_ROOT = Path(__file__).resolve().parents[2]
_NOW = 1_700_000_000
_WORKER = f"""
import json, sys
sys.path.insert(0, {str(_REPO_ROOT)!r})
from swarm_board.core.board import SwarmBoard
from swarm_board.core.db import SwarmDB
from swarm_board.core.models import MessageDraft
from swarm_board.core.post_limit import PostLimitError
path, sid, mode, keyed, name = sys.argv[1:]
policy = (lambda path: None) if mode == "delete" else None
board = SwarmBoard(SwarmDB(path, journal_policy=policy), clock=lambda: {_NOW}.0)
board.get_swarm(sid)
print("ready", flush=True)
sys.stdin.readline()
got = []
for n in range(30):
    text = f"step {{n}}" if keyed else f"step {{n}} of {{name}}"
    draft = MessageDraft(author="impl-1", text=text)
    key = f"key {{n}}" if keyed else None
    try:
        got.append(board.post_once(sid, draft, key, lambda _, r: {{"seq": r.message.seq, "rev": r.rev}}))
    except PostLimitError as full:
        got.append({{"wait": full.wait}})
print(json.dumps(got))
"""


class TestTwoPostingProcesses(unittest.TestCase):
    mode = "wal"

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory(prefix="swarm-board-two-", dir="/var/tmp")
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "swarm.db"
        policy = (lambda path: None) if self.mode == "delete" else None
        self.board = SwarmBoard(SwarmDB(self.path, journal_policy=policy), clock=lambda: float(_NOW))
        self.sid = self.board.create_swarm(
            SwarmSpec(
                title="Two",
                lead_session_id="lead",
                lead_conversation_id="conv",
                members=(MemberSpec(name="impl-1"),),
            )
        ).id

    def both(self, *, keyed: bool) -> list[list[dict[str, int]]]:
        """What each of two processes got for its 30 posts, started together."""
        args = [str(self.path), self.sid, self.mode, "keyed" if keyed else ""]
        processes = [
            subprocess.Popen(
                [sys.executable, "-I", "-B", "-c", _WORKER, *args, name],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            for name in ("one", "two")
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

    def head(self) -> int:
        swarm = self.board.get_swarm(self.sid)
        assert swarm is not None
        return swarm.head_seq

    def test_one_key_is_one_post_and_both_get_its_answer(self) -> None:
        one, two = self.both(keyed=True)
        self.assertEqual(one, two)
        self.assertEqual([answer["seq"] for answer in one], list(range(1, 31)))
        self.assertEqual(self.head(), 30)

    def test_the_limit_is_one_for_both(self) -> None:
        one, two = self.both(keyed=False)
        stored = [answer["seq"] for answer in one + two if "seq" in answer]
        self.assertEqual(sorted(stored), list(range(1, 41)))
        self.assertEqual({answer["wait"] for answer in one + two if "wait" in answer}, {60})
        self.assertEqual(self.head(), 40)


class TestTwoPostingProcessesInDeleteMode(TestTwoPostingProcesses):
    mode = "delete"


if __name__ == "__main__":
    unittest.main()
