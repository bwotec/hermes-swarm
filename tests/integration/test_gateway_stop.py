"""The smoke suite fails, and names the leftover unit and PID, when it cannot stop its gateway.

Outside the default unit discovery (tests/integration has no __init__.py). Run from the repo root:

    /usr/bin/python3 -I -B -m unittest discover -s tests/integration -v

Nothing real is stopped: the gateway is a `sleep` process, and `systemctl` is a fake runner (unit
tests) or a PATH stub (scripted runs of scripts/smoke-gateway.sh, with every external command stubbed).
The timed-out scripted run waits out the real 30 s stop deadline.
"""

from __future__ import annotations

import contextlib
import functools
import importlib.util
import io
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import types
import unittest
from collections.abc import Callable
from pathlib import Path
from typing import Any
from unittest import mock

_HERE = Path(__file__).resolve().parent
_REPO = _HERE.parents[1]
_SPEC = importlib.util.spec_from_file_location("_swarm_board_gateway_stop_test", _HERE / "gateway.py")
assert _SPEC is not None and _SPEC.loader is not None
gateway: Any = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(gateway)

PREFIX = "t130stub-"
UNIT = f"{PREFIX}gw-1"
Runner = Callable[..., str]


def _alive(pid: int) -> bool:
    return Path(f"/proc/{pid}").exists()


def _kill_stub_sleep(pid: int) -> None:
    with contextlib.suppress(OSError):
        if Path(f"/proc/{pid}/cmdline").read_bytes().startswith(b"sleep\0"):
            os.kill(pid, signal.SIGKILL)


def _reap(proc: subprocess.Popen[bytes]) -> None:
    proc.kill()
    proc.wait()


def _fake_systemctl(stops: subprocess.Popen[bytes] | None, *, blocks: float = 0.0) -> Runner:
    """`systemctl --user stop` blocks `blocks` seconds, then ends `stops` (None: the stop does nothing).

    The unit always reads inactive.
    """

    def run(cmd: list[str], *, check: bool = True, env: dict[str, str] | None = None) -> str:
        if cmd[:3] == ["systemctl", "--user", "stop"]:
            time.sleep(blocks)
            if stops is not None:
                _reap(stops)
        return "inactive" if "is-active" in cmd else ""

    return run


class _Sandbox(unittest.TestCase):
    def setUp(self) -> None:
        parent = Path(tempfile.mkdtemp(prefix="swarm-board-stop-test.", dir="/var/tmp"))
        self.addCleanup(shutil.rmtree, parent, True)
        self.root = Path(tempfile.mkdtemp(prefix="run.", dir=parent))

    def spawn_gateway(self, *, owned: bool) -> subprocess.Popen[bytes]:
        """Record a `sleep` as the run's gateway; `owned` gives it the sandbox's HERMES_HOME and HOME."""
        env = {"PATH": "/usr/bin:/bin"}
        if owned:
            env |= {"HERMES_HOME": str(self.root / "C/home"), "HOME": str(self.root / "C/user")}
        proc = subprocess.Popen(["sleep", "120"], env=env)
        self.addCleanup(_reap, proc)
        state = {"unit": UNIT, "pid": proc.pid}
        (self.root / "gateway_state.json").write_text(json.dumps(state), "utf-8")
        return proc


class StopGatewayTest(_Sandbox):
    def test_returns_success_when_the_pid_is_gone(self) -> None:
        proc = self.spawn_gateway(owned=True)
        with mock.patch.object(gateway, "_run", _fake_systemctl(stops=proc)):
            self.assertTrue(gateway.stop_gateway(self.root, PREFIX, timeout=5.0))
        self.assertFalse(_alive(proc.pid))

    def test_returns_success_when_a_blocking_stop_ends_after_the_deadline(self) -> None:
        proc = self.spawn_gateway(owned=True)
        with mock.patch.object(gateway, "_run", _fake_systemctl(stops=proc, blocks=0.5)):
            self.assertTrue(gateway.stop_gateway(self.root, PREFIX, timeout=0.2))
        self.assertFalse(_alive(proc.pid))

    def test_fails_after_the_deadline_when_the_pid_is_alive(self) -> None:
        proc = self.spawn_gateway(owned=True)
        with (
            mock.patch.object(gateway, "_run", _fake_systemctl(stops=None)),
            self.assertRaises(RuntimeError),
        ):
            gateway.stop_gateway(self.root, PREFIX, timeout=0.5)
        self.assertTrue(_alive(proc.pid))


class CleanupTest(_Sandbox):
    def cleanup(self, run: Runner) -> tuple[Exception | None, str, list[str]]:
        """Run cleanup_sandbox with a 0.5 s stop deadline.

        Returns its error, its stdout, and the stdout already printed when it removed the run folder.
        """
        out, at_rmtree = io.StringIO(), []

        def rmtree(path: Path, ignore_errors: bool = False) -> None:
            at_rmtree.append(out.getvalue())
            shutil.rmtree(path, ignore_errors)

        stop = functools.partial(gateway.stop_gateway, timeout=0.5)
        with (
            mock.patch.object(gateway, "_run", run),
            mock.patch.object(gateway, "stop_gateway", stop),
            mock.patch.object(gateway, "shutil", types.SimpleNamespace(rmtree=rmtree)),
            contextlib.redirect_stdout(out),
        ):
            try:
                gateway.cleanup_sandbox(self.root, PREFIX)
            except Exception as exc:
                return exc, out.getvalue(), at_rmtree
        return None, out.getvalue(), at_rmtree

    def assert_leftover_reported(self, proc: subprocess.Popen[bytes], run: Runner) -> None:
        err, out, at_rmtree = self.cleanup(run)
        line = f"leftover: unit={UNIT} pid={proc.pid}"
        self.assertIsNotNone(err, out)
        self.assertEqual([x for x in out.splitlines() if x.startswith("leftover:")], [line])
        self.assertEqual(len(at_rmtree), 1)
        self.assertIn(line, at_rmtree[0].splitlines(), "the line must print before the folder is removed")
        self.assertFalse(self.root.exists())
        self.assertTrue(_alive(proc.pid))

    def test_timed_out_stop_names_the_leftover_before_removing_the_run_folder(self) -> None:
        self.assert_leftover_reported(self.spawn_gateway(owned=True), _fake_systemctl(stops=None))

    def test_refused_stop_names_the_leftover_before_removing_the_run_folder(self) -> None:
        self.assert_leftover_reported(self.spawn_gateway(owned=False), _fake_systemctl(stops=None))

    def test_clean_stop_prints_nothing_and_removes_the_run_folder(self) -> None:
        proc = self.spawn_gateway(owned=True)
        err, out, _ = self.cleanup(_fake_systemctl(stops=proc))
        self.assertIsNone(err)
        self.assertEqual(out, "")
        self.assertFalse(self.root.exists())
        self.assertFalse(_alive(proc.pid))


_STUBS = {
    # systemd-run: drop its options and run the command in place.
    "systemd-run": """#!/bin/sh
while [ $# -gt 0 ]; do
  case "$1" in --user|--scope|-q|--unit=*) shift ;; -p) shift 2 ;; *) break ;; esac
done
exec "$@"
""",
    # systemctl: `stop` kills the stub gateway only when STUB_STOP=kill; the unit always reads inactive.
    "systemctl": """#!/bin/sh
case "$2" in
  stop) if [ "$STUB_STOP" = kill ]; then kill "$(cat "$STUB_DIR/gateway.pid")"; fi ;;
  is-active) echo inactive ;;
esac
exit 0
""",
    # Hermes Python: setup starts the stub gateway and records it; cleanup runs the real gateway.py.
    "py": """#!/bin/sh
case "$(basename "$2"):$3" in
  gateway.py:setup)
    printf '#!/bin/sh\\nexec "$@"\\n' > "$4/clean"; chmod 755 "$4/clean"
    echo '{"checks": {}}' > "$4/result.json"
    if [ "$STUB_GATEWAY" = owned ]; then
      HERMES_HOME="$4/C/home" HOME="$4/C/user" sleep 120 </dev/null >/dev/null 2>&1 &
    else
      sleep 120 </dev/null >/dev/null 2>&1 &
    fi
    echo "$!" > "$STUB_DIR/gateway.pid"
    printf '{"unit": "%sgw-1", "pid": %s}\\n' "$STUB_PREFIX" "$!" > "$4/gateway_state.json" ;;
  gateway.py:cleanup) exec "$STUB_REAL_PY" -I -B "$2" cleanup "$4" "$5" ;;
esac
exit 0
""",
    "node": "#!/bin/sh\nexit 0\n",
}


class SmokeTrapTest(unittest.TestCase):
    """scripts/smoke-gateway.sh from this tree, with every external command stubbed."""

    def setUp(self) -> None:
        self.dir = Path(tempfile.mkdtemp(prefix="swarm-board-stop-test.", dir="/var/tmp"))
        self.addCleanup(shutil.rmtree, self.dir, True)
        for sub in ("bin", "home", "xdg"):
            (self.dir / sub).mkdir()
        for name, body in _STUBS.items():
            (self.dir / "bin" / name).write_text(body, "utf-8")
            (self.dir / "bin" / name).chmod(0o755)

    def smoke(self, *, gateway_env: str, stop: str) -> tuple[int, list[str], int]:
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
        d = self.dir
        env = {
            "HOME": str(d / "home"),
            "PATH": f"{d}/bin:/usr/sbin:/usr/bin:/sbin:/bin",
            "XDG_RUNTIME_DIR": str(d / "xdg"),
            "STUB_DIR": str(d),
            "STUB_PREFIX": PREFIX,
            "STUB_REAL_PY": sys.executable,
            "STUB_GATEWAY": gateway_env,
            "STUB_STOP": stop,
            "SWARM_BOARD_SMOKE_TMP": str(d / "tmp"),
            "SWARM_BOARD_SMOKE_PORT": str(port),
            "SWARM_BOARD_SMOKE_UNIT": PREFIX,
            "SWARM_BOARD_HERMES_PY": str(d / "bin/py"),
            "SWARM_BOARD_NODE": str(d / "bin/node"),
            "SWARM_BOARD_CHROMIUM": "/bin/true",
        }
        script = str(_REPO / "scripts/smoke-gateway.sh")
        p = subprocess.run(
            ["bash", script],
            check=False,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            timeout=300,
        )
        pid = int((d / "gateway.pid").read_text("utf-8"))
        self.addCleanup(_kill_stub_sleep, pid)
        return p.returncode, p.stdout.splitlines(), pid

    def assert_failed_with_leftover(self, rc: int, lines: list[str], pid: int) -> None:
        out = "\n".join(lines)
        self.assertNotEqual(rc, 0, out)
        self.assertEqual(lines[-1], "SMOKE FAILED", out)
        leftover = [x for x in lines if x.startswith("leftover:")]
        self.assertEqual(leftover, [f"leftover: unit={UNIT} pid={pid}"], out)
        self.assertEqual(list((self.dir / "tmp").glob("run.*")), [], out)
        self.assertTrue(_alive(pid), out)

    def test_refused_stop_ends_smoke_failed_and_names_the_leftover(self) -> None:
        self.assert_failed_with_leftover(*self.smoke(gateway_env="foreign", stop="noop"))

    def test_timed_out_stop_ends_smoke_failed_and_names_the_leftover(self) -> None:
        self.assert_failed_with_leftover(*self.smoke(gateway_env="owned", stop="noop"))

    def test_normal_run_ends_smoke_ok(self) -> None:
        rc, lines, pid = self.smoke(gateway_env="owned", stop="kill")
        out = "\n".join(lines)
        self.assertEqual((rc, lines[-1]), (0, "SMOKE OK"), out)
        self.assertFalse([x for x in lines if x.startswith("leftover:")], out)
        self.assertEqual(list((self.dir / "tmp").glob("run.*")), [], out)
        self.assertFalse(_alive(pid), out)


if __name__ == "__main__":
    unittest.main()
