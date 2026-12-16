"""Gateway restart reconciliation and persistence checks (Part K) for swarm-board."""

from __future__ import annotations

import argparse
import json
import sys
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path
from typing import Any

_HERE = str(Path(__file__).resolve().parent)
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import gateway  # noqa: E402

PROFILE = "default"
API = "/api/plugins/swarm-board"
ApiTuple = tuple[int, Any, str]


def _assert(cond: bool, call: str, expected: str, actual: str) -> None:
    if not cond:
        raise AssertionError(f"{call} (profile={PROFILE}): expected {expected}, got {actual}")


def _require_int(v: Any, call: str, label: str) -> int:
    if isinstance(v, int) and not isinstance(v, bool):
        return v
    raise AssertionError(f"{call} (profile={PROFILE}): expected integer {label}, got {v!r}")


def _require_list(v: Any, call: str, label: str) -> list[Any]:
    if isinstance(v, list):
        return v
    raise AssertionError(f"{call} (profile={PROFILE}): expected {label} list, got {type(v).__name__}")


def _require_json(res: ApiTuple, path: str) -> Mapping[str, Any]:
    status, data, raw = res
    call = f"GET {path}"
    _assert(status == 200, call, "status 200", f"status {status} ({raw[:160]!r})")
    if isinstance(data, Mapping):
        return data
    raise AssertionError(f"{call} (profile={PROFILE}): expected JSON object body, got {type(data).__name__}")


def _read_pid(base: Path) -> int:
    raw = json.loads((base / "gateway_state.json").read_text("utf-8")).get("pid")
    pid = _require_int(raw, "gateway_state.json", "pid")
    _assert(pid > 0, "gateway_state.json", "positive integer pid", str(pid))
    return pid


def _run_check(base: Path, name: str, fn: Callable[[], str]) -> bool:
    try:
        detail = fn()
    except Exception as exc:
        msg = str(exc) or type(exc).__name__
        gateway.record_check(base, name, False, msg)
        print(f"FAIL  {name}: {msg}", file=sys.stderr)
        return False
    gateway.record_check(base, name, True, detail)
    print(f"ok    {name}: {detail}")
    return True


def _check_w2(detail: Mapping[str, Any], phase: str, path: str) -> int:
    call = f"GET {path}"
    ov = detail.get("overview")
    rows = ov.get("members") if isinstance(ov, Mapping) else None
    row = next((r for r in (rows or []) if isinstance(r, Mapping) and r.get("name") == "w2"), None)
    if row is None:
        raise AssertionError(f"{call} (profile={PROFILE}): expected w2 overview row ({phase}), got missing")
    st, rule, since = row.get("status"), row.get("rule"), row.get("run_open_since")
    since_ok = isinstance(since, int) and not isinstance(since, bool)
    _assert(
        st == "needs_attention" and rule == "run_unconfirmed" and since_ok,
        call,
        f"w2 ({phase}) status='needs_attention' rule='run_unconfirmed' int run_open_since",
        f"status={st!r} rule={rule!r} run_open_since={since!r}",
    )
    raw_runs = _require_list(detail.get("runs"), call, f"runs ({phase})")
    w2_runs = [r for r in raw_runs if isinstance(r, Mapping) and r.get("member") == "w2"]
    ended = [r.get("ended_at") for r in w2_runs]
    _assert(bool(w2_runs) and all(v is None for v in ended), call, f"w2 ({phase}) ended_at=None", repr(ended))
    return _require_int(since, call, f"w2 run_open_since ({phase})")


def _check_detail_equal(
    before: tuple[Mapping[str, Any], Mapping[str, Any]],
    after: tuple[Mapping[str, Any], Mapping[str, Any]],
    paths: tuple[str, str],
) -> str:
    (list_b, detail_b), (list_a, detail_a), (list_path, detail_path) = before, after, paths
    lrev_b, lrev_a = list_b.get("rev"), list_a.get("rev")
    _assert(isinstance(lrev_b, str) and bool(lrev_b), f"GET {list_path}", "list rev before", repr(lrev_b))
    _assert(lrev_a == lrev_b, f"GET {list_path}", f"list rev={lrev_b!r}", repr(lrev_a))
    call = f"GET {detail_path}"
    for key in ("rev", "head_seq"):
        vb = _require_int(detail_b.get(key), call, f"{key} before")
        va = _require_int(detail_a.get(key), call, f"{key} after")
        _assert(va == vb, call, f"{key}={vb}", str(va))
    counts: list[str] = []
    for field in ("messages", "runs", "members"):
        fb = _require_list(detail_b.get(field), call, f"{field} before")
        fa = _require_list(detail_a.get(field), call, f"{field} after")
        _assert(
            json.dumps(fa, sort_keys=True) == json.dumps(fb, sort_keys=True),
            call,
            f"{field} JSON-equal to pre-restart (len={len(fb)})",
            f"differs after restart (len={len(fa)})",
        )
        counts.append(f"{field}={len(fa)}")
    return f"list_rev={lrev_a} rev={detail_a['rev']} head_seq={detail_a['head_seq']} {' '.join(counts)}"


def _check_no_done(detail_b: Mapping[str, Any], detail_a: Mapping[str, Any], path: str) -> str:
    call = f"GET {path}"
    mb = _require_list(detail_b.get("messages"), call, "messages before")
    ma = _require_list(detail_a.get("messages"), call, "messages after")
    for phase, msgs in (("before restart", mb), ("after restart", ma)):
        done = [
            m.get("seq") for m in msgs if isinstance(m, Mapping) and "[done]" in str(m.get("text")).lower()
        ]
        _assert(not done, call, f"no [done] post {phase}", f"seqs={done!r}")
    _assert(len(ma) == len(mb), call, f"len(messages)={len(mb)}", str(len(ma)))
    hb = _require_int(detail_b.get("head_seq"), call, "head_seq before")
    ha = _require_int(detail_a.get("head_seq"), call, "head_seq after")
    _assert(ha == hb, call, f"head_seq={hb}", str(ha))
    return f"messages={len(ma)} head_seq={ha} done_posts=0"


def _check_health(health_b: Mapping[str, Any], health_a: Mapping[str, Any], path: str) -> str:
    call = f"GET {path}"
    ub = _require_int(health_b.get("unconfirmed_runs"), call, "unconfirmed_runs before")
    ua = _require_int(health_a.get("unconfirmed_runs"), call, "unconfirmed_runs after")
    _assert(ub == 1, call, "unconfirmed_runs=1 before restart", str(ub))
    _assert(ua == 1, call, "unconfirmed_runs=1 after restart", str(ua))
    return f"unconfirmed_runs before={ub} after={ua}"


def _check_rev_unchanged(
    base: Path, port: int, alpha_id: str, detail_b: Mapping[str, Any], detail_path: str
) -> str:
    rev_b = _require_int(detail_b.get("rev"), f"GET {detail_path}", "rev before")
    head_b = _require_int(detail_b.get("head_seq"), f"GET {detail_path}", "head_seq before")
    poll_path = f"{API}/swarms/{alpha_id}?profile={PROFILE}&rev={rev_b}&since={head_b}"
    body = _require_json(gateway.api_request(base, port, poll_path), poll_path)
    _assert(body.get("unchanged") is True, f"GET {poll_path}", "unchanged=true", repr(body.get("unchanged")))
    _assert(body.get("rev") == rev_b, f"GET {poll_path}", f"rev={rev_b}", repr(body.get("rev")))
    return f"status=200 unchanged=true rev={body['rev']} since={head_b}"


def verify_restart(
    root: Path,
    port: int,
    unit_prefix: str,
    hermes_py: Path,
    *,
    restarter: Callable[[], Mapping[str, Any]] | None = None,
) -> dict[str, Any]:
    """Capture Alpha before restart, restart gateway, and verify persistence and run_unconfirmed."""
    base = gateway.sandbox_paths(root)["root"]
    fixture = json.loads((base / "fixture.json").read_text("utf-8"))
    alpha_id = fixture.get("profiles", {}).get(PROFILE, {}).get("swarm", {}).get("id")
    if not isinstance(alpha_id, str) or not alpha_id:
        raise AssertionError(f"fixture.json (profile={PROFILE}): expected Alpha swarm id, got {alpha_id!r}")
    old_pid = _read_pid(base)
    list_p = f"{API}/swarms?profile={PROFILE}"
    det_p = f"{API}/swarms/{alpha_id}?profile={PROFILE}"
    hlth_p = f"{API}/health?profile={PROFILE}"
    list_b = _require_json(gateway.api_request(base, port, list_p), list_p)
    detail_b = _require_json(gateway.api_request(base, port, det_p), det_p)
    health_b = _require_json(gateway.api_request(base, port, hlth_p), hlth_p)
    restart_fn = restarter or (lambda: gateway.restart_gateway(base, port, unit_prefix, hermes_py, gen=2))
    new_pid_box: list[int | None] = [None]
    restarted: list[Mapping[str, Any] | None] = [None]

    def _do_restart() -> str:
        call = "gateway.restart_gateway"
        try:
            st = restart_fn()
        except Exception as exc:
            raise AssertionError(
                f"{call} (profile={PROFILE}): expected new PID != {old_pid}, got {exc}"
            ) from exc
        restarted[0] = st
        raw_pid = _require_int(st.get("pid") if isinstance(st, Mapping) else None, call, "new PID")
        _assert(raw_pid > 0 and raw_pid != old_pid, call, f"new PID != {old_pid}", str(raw_pid))
        state_pid = _read_pid(base)
        _assert(state_pid == raw_pid, "gateway_state.json", f"pid={raw_pid}", str(state_pid))
        new_pid_box[0] = raw_pid
        return f"old_pid={old_pid} new_pid={raw_pid}"

    results: dict[str, bool] = {"restart_new_pid": _run_check(base, "restart_new_pid", _do_restart)}
    if restarted[0] is None:
        return {"passed": False, "old_pid": old_pid, "new_pid": None, "checks": results}

    list_res = gateway.api_request(base, port, list_p)
    detail_res = gateway.api_request(base, port, det_p)
    health_res = gateway.api_request(base, port, hlth_p)

    def _w2() -> str:
        open_b = _check_w2(detail_b, "before restart", det_p)
        open_a = _check_w2(_require_json(detail_res, det_p), "after restart", det_p)
        _assert(open_a == open_b, f"GET {det_p}", f"w2 run_open_since={open_b}", str(open_a))
        return f"w2 status=needs_attention rule=run_unconfirmed run_open_since={open_a} ended_at=None"

    def _det_eq() -> str:
        after = (_require_json(list_res, list_p), _require_json(detail_res, det_p))
        return _check_detail_equal((list_b, detail_b), after, (list_p, det_p))

    checks: tuple[tuple[str, Callable[[], str]], ...] = (
        ("restart_detail_equal", _det_eq),
        ("restart_w2_unconfirmed", _w2),
        (
            "restart_no_fabricated_done",
            lambda: _check_no_done(detail_b, _require_json(detail_res, det_p), det_p),
        ),
        (
            "restart_health_unconfirmed",
            lambda: _check_health(health_b, _require_json(health_res, hlth_p), hlth_p),
        ),
        ("restart_rev_unchanged", lambda: _check_rev_unchanged(base, port, alpha_id, detail_b, det_p)),
    )
    for name, fn in checks:
        results[name] = _run_check(base, name, fn)
    return {"passed": all(results.values()), "old_pid": old_pid, "new_pid": new_pid_box[0], "checks": results}


def main(argv: Sequence[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Verify swarm-board state across gateway restart")
    ap.add_argument("--tmp", required=True, type=Path)
    ap.add_argument("--port", required=True, type=int)
    ap.add_argument("--unit", required=True, type=str)
    ap.add_argument("--hermes-py", required=True, type=Path)
    args = ap.parse_args(argv)
    return 0 if verify_restart(args.tmp, args.port, args.unit, args.hermes_py)["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
