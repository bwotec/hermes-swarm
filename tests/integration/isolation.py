"""Cross-profile isolation checks (Part K: list, detail, and session.transcript)."""

from __future__ import annotations

import argparse
import asyncio
import importlib.util
import json
import sys
from collections.abc import Callable, Coroutine, Iterator, Sequence
from contextlib import contextmanager, suppress
from pathlib import Path
from typing import Any
from urllib.parse import quote


def _load_harness() -> Any:
    here = Path(__file__).resolve().parent
    # Keep tests/integration off sys.path so gateway.py never shadows Hermes' gateway package.
    sys.path[:] = [p for p in sys.path if Path(p or ".").resolve() != here]
    spec = importlib.util.spec_from_file_location("_swarm_board_gateway_harness", here / "gateway.py")
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


gateway: Any = _load_harness()

API = "/api/plugins/swarm-board"
ALLOWED_REFUSALS = frozenset({"not_found", "profile_mismatch"})
CheckFn = Callable[[], str | Coroutine[Any, Any, str]]


def _check(cond: bool, call: str, profile: str, expected: str, actual: object) -> None:
    if not cond:
        raise AssertionError(f"{call} (profile={profile}): expected {expected}, got {actual}")


def _need_str(value: Any, label: str) -> str:
    if not isinstance(value, str) or not value:
        raise ValueError(f"fixture.json missing non-empty string for {label}: {value!r}")
    return value


def _load_fixture(tmp: Path) -> dict[str, Any]:
    raw = (gateway.sandbox_paths(tmp)["root"] / "fixture.json").read_text("utf-8")
    profs = json.loads(raw)["profiles"]
    b1 = profs["beta"]["members"]["b1"]
    msgs = b1.get("transcript_messages")
    if not isinstance(msgs, list) or len(msgs) != 2 or not all(isinstance(m, str) and m for m in msgs):
        raise ValueError(f"fixture.json expected 2 non-empty beta.b1 transcript_messages, got {msgs!r}")

    def _swarm(name: str) -> dict[str, str]:
        sw = profs[name]["swarm"]
        return {k: _need_str(sw.get(k), f"{name}.swarm.{k}") for k in ("id", "title", "goal")}

    return {
        "alpha": _swarm("default"),
        "beta": _swarm("beta"),
        "beta_lead": _need_str(profs["beta"].get("lead_session_id"), "beta.lead_session_id"),
        "beta_b1_subagent": _need_str(b1.get("subagent_id"), "beta.members.b1.subagent_id"),
        "beta_b1_messages": list(msgs),
    }


@contextmanager
def _profile_scope(home: Path) -> Iterator[None]:
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override  # noqa: PLC0415

    token = set_hermes_home_override(str(home))
    try:
        yield
    finally:
        reset_hermes_home_override(token)


def _http_get(tmp: Path, port: int, path: str, profile: str) -> tuple[str, int, Any, str]:
    call = f"GET {path}"
    try:
        status, body, raw = gateway.api_request(tmp, port, path)
    except OSError as exc:
        msg = f"{call} (profile={profile}): expected HTTP response, got {type(exc).__name__}: {exc}"
        raise AssertionError(msg) from exc
    return call, status, body, raw


def _check_list(tmp: Path, port: int, profile: str, own_id: str, other_id: str) -> str:
    path = f"{API}/swarms?profile={quote(profile, safe='')}"
    call, status, body, raw = _http_get(tmp, port, path, profile)
    _check(status == 200, call, profile, "status 200", f"status {status} body={raw[:200]!r}")
    swarms = body.get("swarms") if isinstance(body, dict) else None
    _check(isinstance(swarms, list), call, profile, "JSON dict with swarms list", repr(body))
    assert isinstance(swarms, list)
    ids = [s.get("id") for s in swarms if isinstance(s, dict)]
    _check(own_id in ids, call, profile, f"swarms containing {own_id!r}", repr(ids))
    _check(other_id not in ids, call, profile, f"swarms excluding {other_id!r}", repr(ids))
    return f"status=200 own={own_id} excluded={other_id} count={len(ids)}"


def _check_detail(tmp: Path, port: int, profile: str, swarm: dict[str, str], *, own: bool) -> str:
    path = f"{API}/swarms/{quote(swarm['id'], safe='')}?profile={quote(profile, safe='')}"
    call, status, body, raw = _http_get(tmp, port, path, profile)
    want = 200 if own else 404
    _check(status == want, call, profile, f"status {want}", f"status {status} body={raw[:200]!r}")
    if own:
        got = body.get("swarm") if isinstance(body, dict) else None
        title = got.get("title") if isinstance(got, dict) else None
        _check(title == swarm["title"], call, profile, f"swarm.title={swarm['title']!r}", repr(title))
        return f"status=200 id={swarm['id']} title={title!r}"
    snippet = repr(raw[:200])
    _check(swarm["title"] not in raw, call, profile, f"body excluding title {swarm['title']!r}", snippet)
    _check(swarm["goal"] not in raw, call, profile, f"body excluding goal {swarm['goal']!r}", snippet)
    return f"status=404 id={swarm['id']} title_absent=true goal_absent=true"


def _rpc_label(lead_id: str, subagent_id: str, profile: str) -> str:
    return f"RPC session.transcript(session_id={lead_id}, subagent_id={subagent_id}, profile={profile!r})"


def _row_text(row: Any) -> str:
    if not isinstance(row, dict):
        return ""
    return next((row[k] for k in ("text", "content") if isinstance(row.get(k), str)), "")


async def _transcript_rpc(home: Path, profile: str, lead_id: str, subagent_id: str, *, resume: bool) -> Any:
    from hermes_cli.gateway_client import connect_gateway  # noqa: PLC0415
    from hermes_cli.gateway_runtime import discover_gateway_endpoint  # noqa: PLC0415

    call = _rpc_label(lead_id, subagent_id, profile)
    with _profile_scope(home):
        disc = discover_gateway_endpoint(home, timeout=5.0)
        ok = disc.state == "ready" and disc.endpoint is not None
        _check(
            ok, call, profile, "ready gateway endpoint", f"state={disc.state!r} reason={disc.reason_code!r}"
        )
        async with connect_gateway(endpoint=disc.endpoint) as client:
            sub_id: Any = None
            if resume:
                # Cold adoption belongs to session.resume (gateway/session_transcript_subagent.py).
                resumed = await client.rpc(
                    "session.resume", session_id=lead_id, omit_messages=True, profile=profile
                )
                sub_id = resumed.get("subscription_id") if isinstance(resumed, dict) else None
            try:
                kw = {"session_id": lead_id, "subagent_id": subagent_id, "cursor": None}
                return await client.rpc(
                    "session.transcript", **kw, limit=100, order="oldest", profile=profile
                )
            finally:
                if isinstance(sub_id, str) and sub_id:
                    with suppress(Exception):
                        await client.rpc(
                            "session.detach", session_id=lead_id, subscription_id=sub_id, profile=profile
                        )


async def _transcript_own(home: Path, lead_id: str, subagent_id: str, expected_msgs: list[str]) -> str:
    from hermes_cli.gateway_client import GatewayClientError  # noqa: PLC0415

    profile, call = "beta", _rpc_label(lead_id, subagent_id, "beta")
    try:
        res = await _transcript_rpc(home, profile, lead_id, subagent_id, resume=True)
    except GatewayClientError as exc:
        expected = f"{len(expected_msgs)} transcript rows"
        raise AssertionError(f"{call} (profile={profile}): expected {expected}, got {exc!r}") from exc
    _check(isinstance(res, dict), call, profile, "JSON dict result", repr(res))
    assert isinstance(res, dict)
    _check(res.get("available") is True, call, profile, "available=True", repr(res.get("available")))
    rows, n = res.get("rows"), len(expected_msgs)
    _check(isinstance(rows, list) and len(rows) == n, call, profile, f"{n} rows", repr(rows))
    assert isinstance(rows, list)
    texts = [_row_text(row) for row in rows]
    _check(texts == expected_msgs, call, profile, repr(expected_msgs), repr(texts))
    return f"available=True rows={len(rows)} subagent_id={subagent_id}"


async def _transcript_foreign(tmp: Path, home: Path, lead_id: str, subagent_id: str) -> str:
    from hermes_cli.gateway_client import GatewayClientError, GatewayRPCError  # noqa: PLC0415

    profile, call = "default", _rpc_label(lead_id, subagent_id, "default")
    expected = f"GatewayRPCError reason in {sorted(ALLOWED_REFUSALS)}"
    try:
        res = await _transcript_rpc(home, profile, lead_id, subagent_id, resume=False)
    except GatewayRPCError as exc:
        data = exc.data if isinstance(exc.data, dict) else {}
        raw_reason = data.get("reason")
        reason = raw_reason if isinstance(raw_reason, str) and raw_reason else str(exc)
        actual = f"reason={reason!r} str={str(exc)!r} code={exc.code!r} data={data!r}"
        _check(reason in ALLOWED_REFUSALS, call, profile, expected, actual)
        _check(exc.code == 4001, call, profile, "GatewayRPCError code=4001", actual)
        _check("rows" not in data, call, profile, "no rows in error.data", repr(data))
        gateway.merge_result(tmp, {"transcript_refusal_reason": reason})
        return f"refused reason={reason} code={exc.code} rows=0"
    except GatewayClientError as exc:
        raise AssertionError(f"{call} (profile={profile}): expected {expected}, got {exc!r}") from exc
    rows = res.get("rows") if isinstance(res, dict) else None
    avail = res.get("available") if isinstance(res, dict) else None
    raise AssertionError(
        f"{call} (profile={profile}): expected {expected}, got available={avail!r} rows={rows!r}"
    )


async def _run_check(tmp: Path, results: dict[str, bool], name: str, fn: CheckFn) -> None:
    try:
        out = fn()
        detail = await out if asyncio.iscoroutine(out) else out
        assert isinstance(detail, str)
        passed = True
    except Exception as exc:
        passed, detail = False, str(exc)
    gateway.record_check(tmp, name, passed, detail)
    results[name] = passed
    print(f"{'ok   ' if passed else 'FAIL '} {name}: {detail}", file=sys.stdout if passed else sys.stderr)


async def run_isolation(tmp: Path, port: int) -> int:
    paths, fx = gateway.sandbox_paths(tmp), _load_fixture(tmp)
    alpha, beta = fx["alpha"], fx["beta"]
    lead, sub, msgs = fx["beta_lead"], fx["beta_b1_subagent"], fx["beta_b1_messages"]
    b_home, d_home = paths["beta_home"], paths["home"]
    cases: tuple[tuple[str, CheckFn], ...] = (
        ("isolation_list_default", lambda: _check_list(tmp, port, "default", alpha["id"], beta["id"])),
        ("isolation_list_beta", lambda: _check_list(tmp, port, "beta", beta["id"], alpha["id"])),
        ("isolation_detail_beta_own", lambda: _check_detail(tmp, port, "beta", beta, own=True)),
        ("isolation_detail_beta_in_default", lambda: _check_detail(tmp, port, "default", beta, own=False)),
        ("isolation_detail_alpha_own", lambda: _check_detail(tmp, port, "default", alpha, own=True)),
        ("isolation_detail_alpha_in_beta", lambda: _check_detail(tmp, port, "beta", alpha, own=False)),
        ("isolation_transcript_beta_own", lambda: _transcript_own(b_home, lead, sub, msgs)),
        ("isolation_transcript_beta_in_default", lambda: _transcript_foreign(tmp, d_home, lead, sub)),
    )
    results: dict[str, bool] = {}
    for name, fn in cases:
        await _run_check(tmp, results, name, fn)
    return 0 if results and all(results.values()) else 1


def main(argv: Sequence[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Cross-profile Swarm Board isolation checks")
    ap.add_argument("--tmp", type=Path, required=True)
    ap.add_argument("--port", type=int, required=True)
    args = ap.parse_args(argv)
    return asyncio.run(run_isolation(args.tmp, args.port))


if __name__ == "__main__":
    raise SystemExit(main())
