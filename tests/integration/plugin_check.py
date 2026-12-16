"""Isolated Hermes plugin check runner (discovery, doctor --ci, validate --json).

Invoked by ``scripts/check-plugin.sh`` with ``HERMES_HOME`` and ``TMPDIR``
pointing strictly under ``/var/tmp/``. Uses the Python standard library only.
"""

from __future__ import annotations

import contextlib
import json
import os
import signal
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from types import FrameType
from typing import Any

DOCTOR_OK_LINE = "  OK: runtime discovery, manifest parsing, import, and registration passed"
REQUIRED_VALIDATE_CHECKS: tuple[str, ...] = (
    "security scan",
    "desktop surface",
    "no core override",
    "capability probe",
)
DOCTOR_TIMEOUT_SECONDS = 600.0
VALIDATE_TIMEOUT_SECONDS = 300.0
TERMINATE_GRACE_SECONDS = 5.0

_PASSTHROUGH_ENV: tuple[str, ...] = (
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "REQUESTS_CA_BUNDLE",
    "CURL_CA_BUNDLE",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "XDG_RUNTIME_DIR",
)


class _SignalInterrupt(BaseException):
    """Raised on SIGINT/SIGTERM/SIGHUP to unwind and clean up active child groups."""

    def __init__(self, signum: int) -> None:
        super().__init__(signum)
        self.signum = signum


@dataclass(frozen=True)
class _CommandResult:
    returncode: int
    stdout: str
    stderr: str
    timed_out: bool = False


def _print_line(text: str) -> None:
    print(text, flush=True)


def _print_detail(text: str, *, max_lines: int = 20) -> None:
    lines = [line for line in text.splitlines() if line.strip()]
    for line in lines[-max_lines:]:
        _print_line(f"      {line}")


def _build_env() -> dict[str, str]:
    hermes_home = os.environ.get("HERMES_HOME", "")
    tmpdir = os.environ.get("TMPDIR", "")
    if not hermes_home or not tmpdir:
        raise ValueError("HERMES_HOME and TMPDIR must be set")
    env: dict[str, str] = {
        "HERMES_HOME": hermes_home,
        "TMPDIR": tmpdir,
        "PYTHONUNBUFFERED": "1",
    }
    for key in _PASSTHROUGH_ENV:
        value = os.environ.get(key)
        if value is not None:
            env[key] = value
    return env


def _terminate_process_group(proc: subprocess.Popen[str]) -> None:
    if proc.poll() is not None:
        return
    with contextlib.suppress(OSError):
        os.killpg(proc.pid, signal.SIGTERM)
    try:
        proc.wait(timeout=TERMINATE_GRACE_SECONDS)
    except subprocess.TimeoutExpired:
        with contextlib.suppress(OSError):
            os.killpg(proc.pid, signal.SIGKILL)
        proc.wait()


def _run_hermes(args: list[str], env: dict[str, str], timeout: float) -> _CommandResult:
    try:
        proc = subprocess.Popen(
            ["hermes", *args],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            stdin=subprocess.DEVNULL,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=env,
            start_new_session=True,
        )
    except OSError as exc:
        return _CommandResult(returncode=127, stdout="", stderr=str(exc))

    try:
        stdout, stderr = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        _terminate_process_group(proc)
        stdout, stderr = proc.communicate()
        return _CommandResult(returncode=124, stdout=stdout, stderr=stderr, timed_out=True)
    except BaseException:
        _terminate_process_group(proc)
        for stream in (proc.stdout, proc.stderr):
            if stream is not None:
                stream.close()
        raise

    return _CommandResult(returncode=proc.returncode, stdout=stdout, stderr=stderr)


def _check_doctor(repo_root: Path, env: dict[str, str]) -> bool:
    result = _run_hermes(
        ["plugins", "doctor", str(repo_root), "--ci"],
        env=env,
        timeout=DOCTOR_TIMEOUT_SECONDS,
    )
    lines = result.stdout.splitlines()
    for line in lines:
        stripped = line.strip()
        if stripped.startswith("WARN:"):
            message = stripped.removeprefix("WARN:").strip()
            _print_line(f"warn  {message}")

    has_ok_line = any(line.rstrip() == DOCTOR_OK_LINE for line in lines)
    if result.timed_out:
        _print_line("FAIL  doctor")
        _print_line(f"      timed out after {int(DOCTOR_TIMEOUT_SECONDS)}s")
        return False
    if result.returncode != 0 or not has_ok_line:
        _print_line("FAIL  doctor")
        if result.returncode != 0:
            _print_line(f"      exit status {result.returncode}")
        else:
            _print_line(f"      missing expected line: {DOCTOR_OK_LINE.strip()}")
        _print_detail(result.stdout)
        _print_detail(result.stderr)
        return False

    _print_line("ok    doctor")
    return True


def _parse_validate_payload(stdout: str) -> tuple[bool, list[tuple[str, bool, str]], list[str]] | None:
    try:
        raw: Any = json.loads(stdout)
    except json.JSONDecodeError:
        return None
    if not isinstance(raw, dict):
        return None

    top_ok = raw.get("ok")
    raw_checks = raw.get("checks")
    raw_warnings = raw.get("warnings", [])
    if not isinstance(top_ok, bool) or not isinstance(raw_checks, list) or not isinstance(raw_warnings, list):
        return None

    checks: list[tuple[str, bool, str]] = []
    for item in raw_checks:
        if not isinstance(item, dict):
            return None
        name = item.get("name")
        item_ok = item.get("ok")
        detail = item.get("detail", "")
        if not isinstance(name, str) or not isinstance(item_ok, bool) or not isinstance(detail, str):
            return None
        checks.append((name, item_ok, detail))

    warnings = [str(w) for w in raw_warnings]
    return top_ok, checks, warnings


def _evaluate_required_checks(checks: list[tuple[str, bool, str]]) -> bool:
    by_name: dict[str, list[tuple[bool, str]]] = {}
    for name, item_ok, detail in checks:
        by_name.setdefault(name, []).append((item_ok, detail))

    all_ok = True
    for name in REQUIRED_VALIDATE_CHECKS:
        entries = by_name.get(name)
        if not entries:
            _print_line(f"FAIL  {name}")
            _print_line("      missing from validate --json output")
            all_ok = False
            continue
        failing = [detail for item_ok, detail in entries if not item_ok]
        if failing:
            _print_line(f"FAIL  {name}")
            for detail in failing:
                if detail:
                    _print_line(f"      {detail}")
            all_ok = False
            continue
        if name == "security scan":
            bad_details = [detail for _, detail in entries if detail != "safe"]
            if bad_details:
                _print_line(f"FAIL  {name}")
                _print_line(f"      expected detail 'safe', got {bad_details[0]!r}")
                all_ok = False
                continue
        _print_line(f"ok    {name}")

    required_set = set(REQUIRED_VALIDATE_CHECKS)
    for name, item_ok, detail in checks:
        if not item_ok and name not in required_set:
            _print_line(f"FAIL  {name}")
            if detail:
                _print_line(f"      {detail}")
            all_ok = False

    return all_ok


def _check_validate(repo_root: Path, env: dict[str, str]) -> bool:
    result = _run_hermes(
        ["plugins", "validate", "--json", str(repo_root)],
        env=env,
        timeout=VALIDATE_TIMEOUT_SECONDS,
    )
    if result.timed_out:
        _print_line("FAIL  validate")
        _print_line(f"      timed out after {int(VALIDATE_TIMEOUT_SECONDS)}s")
        return False

    parsed = _parse_validate_payload(result.stdout)
    if parsed is None:
        _print_line("FAIL  validate")
        _print_line(f"      could not parse validate --json output (rc={result.returncode})")
        _print_detail(result.stdout)
        _print_detail(result.stderr)
        return False

    top_ok, checks, warnings = parsed
    for warning in warnings:
        _print_line(f"warn  {warning}")

    validate_ok = (
        result.returncode == 0 and top_ok and bool(checks) and all(item_ok for _, item_ok, _ in checks)
    )
    if validate_ok:
        _print_line("ok    validate")
    else:
        _print_line("FAIL  validate")
        if result.returncode != 0:
            _print_line(f"      exit status {result.returncode}")
        if not top_ok:
            _print_line("      validate reported ok=false")

    checks_ok = _evaluate_required_checks(checks)
    return validate_ok and checks_ok


def _install_signal_handlers() -> None:
    def _handle(signum: int, _frame: FrameType | None) -> None:
        signal.signal(signum, signal.SIG_IGN)
        raise _SignalInterrupt(signum)

    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, _handle)


def main() -> int:
    _install_signal_handlers()
    try:
        env = _build_env()
        repo_root = Path.cwd().resolve()
        doctor_ok = _check_doctor(repo_root, env)
        validate_ok = _check_validate(repo_root, env)
        return 0 if (doctor_ok and validate_ok) else 1
    except _SignalInterrupt as exc:
        return 128 + exc.signum
    except ValueError as exc:
        _print_line(f"FAIL  {exc}")
        return 1


if __name__ == "__main__":
    sys.exit(main())
