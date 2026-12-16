"""Part K non-Swarm delegation hook and middleware controls (in-process on runtime Python)."""

from __future__ import annotations

import argparse
import importlib.util
import json
import sqlite3
import sys
from contextlib import closing, suppress
from pathlib import Path
from typing import Any

_HERE = Path(__file__).resolve().parent
sys.path[:] = [p for p in sys.path if Path(p or ".").resolve() != _HERE]
_SPEC = importlib.util.spec_from_file_location("_swarm_board_gateway_harness", _HERE / "gateway.py")
assert _SPEC is not None and _SPEC.loader is not None
gateway: Any = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(gateway)
PROFILES, SWARMS_API = ("default", "beta"), "/api/plugins/swarm-board/swarms"
NON_SWARM_IDS = ("20261212_125000_000901", "20261212_125001_000902", "20261212_125002_000903")
Dump = dict[str, list[dict[str, Any]]]
Check = tuple[bool, str]
Revs = dict[str, tuple[int, str | None]]
Case = tuple[str, str, dict[str, Any], str, str, str, str]  # label, sid, args, res, child, sa, goal


def dump_swarm_db(db_path: Path) -> Dump:
    """Read-only ordered dict-row dump of every non-sqlite_ table in ``db_path``."""
    with closing(sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)) as conn:
        q_sql = "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY 1"
        out: Dump = {}
        for (raw,) in conn.execute(q_sql).fetchall():
            t, q = str(raw), '"' + str(raw).replace('"', '""') + '"'
            cols = [str(c[1]) for c in conn.execute(f"PRAGMA table_info({q})").fetchall()]
            ord_by = f" ORDER BY {', '.join(str(i) for i in range(1, len(cols) + 1))}" if cols else ""
            out[t] = [dict(zip(cols, r, strict=True)) for r in conn.execute(f"SELECT * FROM {q}{ord_by}")]
        return out


def _diff_dumps(before: dict[str, Dump], after: dict[str, Dump]) -> list[str]:
    return [
        f"{p}.{t}(rows {-1 if bp.get(t) is None else len(bp[t])}->{-1 if ap.get(t) is None else len(ap[t])})"
        for p in sorted(set(before) | set(after))
        for bp, ap in ((before.get(p, {}), after.get(p, {})),)
        for t in sorted(set(bp) | set(ap))
        if bp.get(t) != ap.get(t)
    ]


def _revs(root: Path, port: int, *, req: bool = False) -> Revs:
    out: Revs = {}
    for p in PROFILES:
        st, body, raw = gateway.api_request(root, port, f"{SWARMS_API}?profile={p}")
        rev = body.get("rev") if isinstance(body, dict) and isinstance(body.get("rev"), str) else None
        if req and (st != 200 or rev is None):
            raise AssertionError(f"GET {SWARMS_API}?profile={p}: exp 200 rev, got {st} {raw[:80]!r}")
        out[p] = (st, rev)
    return out


def _check_revs(label: str, before: Revs, after: Revs, *, d_chg: bool) -> Check:
    errs: list[str] = []
    for p in PROFILES:
        b_rev, (a_st, a_rev), chg = before[p][1], after[p], d_chg and p == "default"
        if a_st != 200 or b_rev is None or a_rev is None or (a_rev == b_rev if chg else a_rev != b_rev):
            op = "!=" if chg else "=="
            errs.append(f"GET {SWARMS_API}?profile={p}: exp 200 rev{op}{b_rev!r}, got {a_st} {a_rev!r}")
    d0, d1, b1 = before["default"][1], after["default"][1], after["beta"][1]
    ok_m = f"default={d0}->{d1} beta={b1}" if d_chg else f"default={d1} beta={b1}"
    return (False, f"{label}: " + "; ".join(errs)) if errs else (True, ok_m)


def _discover() -> tuple[Any, Any]:
    from hermes_cli import plugins as hp  # noqa: PLC0415
    from hermes_cli.middleware import apply_tool_request_middleware  # noqa: PLC0415

    hp.discover_plugins()
    ent = next((x for x in hp.get_plugin_manager().list_plugins() if x.get("name") == "swarm-board"), None)
    req_hooks = ("post_tool_call", "subagent_start", "subagent_stop", "pre_llm_call")
    miss = [n for n in req_hooks if not hp.has_hook(n)]
    if not ent or not ent.get("enabled") or ent.get("error") or miss:
        raise AssertionError(f"discover_plugins() (default): entry={ent!r} missing_hooks={miss}")
    return hp.invoke_hook, apply_tool_request_middleware


def _start_kw(c: Case, sa: str | None = None) -> dict[str, Any]:
    a: dict[str, Any] = {"parent_session_id": c[1], "parent_turn_id": f"turn-{c[0]}"}
    a |= {"parent_subagent_id": None, "child_session_id": c[4], "child_subagent_id": sa or c[5]}
    return a | {"child_role": "leaf", "child_goal": c[6]}


def _run_case(inv: Any, mw_fn: Any, c: Case, pre: dict[str, Any] | None = None) -> tuple[Check, Check]:
    lbl, sid, args, res_s, child = c[:5]
    p: dict[str, Any] = {"tool_name": "delegate_task", "args": args, "result": res_s, "duration_ms": 12}
    p |= {"task_id": f"task-{lbl}", "session_id": sid, "tool_call_id": f"call-{lbl}"}
    p |= {"turn_id": f"turn-{lbl}", "api_request_id": f"req-{lbl}", "conversation_id": sid, "status": "ok"}
    p |= {"error_type": None, "error_message": None, "middleware_trace": []}
    s: dict[str, Any] = {"parent_session_id": sid, "parent_turn_id": f"turn-{lbl}", "child_session_id": child}
    s |= {"child_role": "leaf", "child_summary": "Finished.", "child_status": "completed"}
    s |= {"tool_call_history": [], "duration_ms": 250}
    hooks = [
        (f"{lbl}.post_tool_call", inv("post_tool_call", **p)),
        (f"{lbl}.subagent_start", inv("subagent_start", **_start_kw(c))),
        (f"{lbl}.subagent_stop", inv("subagent_stop", **s)),
    ]
    if pre is not None:
        hooks.append(("case_c.pre_llm_call", inv("pre_llm_call", **pre)))
    bad, tag = {k: v for k, v in hooks if v != []}, ("case_acd" if pre is not None else lbl)
    h_m = f"{tag} invoke_hook (default): exp [], got {bad!r}" if bad else f"all {len(hooks)} hooks []"
    return (not bad, h_m), _check_mw(mw_fn, lbl, sid, args)


def _check_mw(mw_fn: Any, lbl: str, sid: str, args: dict[str, Any]) -> Check:
    mw_kw = {"task_id": f"task-mw-{lbl}", "session_id": sid, "tool_call_id": f"call-mw-{lbl}"}
    mw_kw |= {"turn_id": f"turn-mw-{lbl}", "api_request_id": f"req-mw-{lbl}", "conversation_id": sid}
    mw = mw_fn("delegate_task", args, **mw_kw)
    exp, got = json.dumps(args, sort_keys=True), json.dumps(mw.payload, sort_keys=True)
    if got == exp and mw.trace == [] and not mw.changed:
        return True, f"{lbl} args unchanged trace=[] changed=False"
    m = f"apply_tool_request_middleware({lbl}) (profile=default): exp args={exp} trace=[] changed=False"
    return False, f"{m}, got args={got} trace={mw.trace!r} changed={mw.changed!r}"


def _check_b_swarms(b_sw: list[dict[str, Any]], a_sw: list[dict[str, Any]], aid: str) -> list[str]:
    if len(a_sw) != len(b_sw):
        return [f"default.swarms rows {len(b_sw)}->{len(a_sw)}"]
    errs, seen = [], False
    for br, ar in zip(b_sw, a_sw, strict=True):
        if br.get("id") != aid and ar != br:
            errs.append(f"default.swarms[{br.get('id')!r}] changed")
        elif br.get("id") == aid:
            seen, brv, arv = True, br.get("rev"), ar.get("rev")
            same = all(br.get(k) == ar.get(k) for k in (br.keys() | ar.keys()) - {"rev", "updated_at"})
            if not same or type(brv) is not int or type(arv) is not int or arv != brv + 1:
                errs.append(f"default.swarms[{aid}] exp rev={brv!r}+1, got {arv!r} rest_eq={same}")
    return errs if seen else [*errs, f"default.swarms missing {aid!r}"]


def _check_b_db(before: dict[str, Dump], after: dict[str, Dump], aid: str, c: Case) -> Check:
    bd, ad, sa, child = before["default"], after["default"], c[5], c[4]
    errs = [f"beta diffs={d}" for d in (_diff_dumps({"beta": before["beta"]}, {"beta": after["beta"]}),) if d]
    if set(bd) != set(ad):
        errs.append(f"default tables exp={sorted(bd)} got={sorted(ad)}")
    for t in sorted((set(bd) | set(ad)) - {"audit_events", "swarms"}):
        if bd.get(t) != ad.get(t):
            errs.append(f"default.{t} {len(bd.get(t, []))}->{len(ad.get(t, []))}")
    ba, aa = bd.get("audit_events", []), ad.get("audit_events", [])
    if len(aa) != len(ba) + 1 or aa[:-1] != ba:
        errs.append(f"default.audit_events exp len={len(ba) + 1} prefix eq, got {len(aa)}")
    else:
        r, det = aa[-1], aa[-1].get("detail_redacted_json")
        with suppress(ValueError):
            det = json.loads(str(det))
        exp = ("lead_child", "coordinator", aid, {"subagent_id": sa, "child_session_id": child})
        if (got := (r.get("action"), r.get("actor"), r.get("swarm_id"), det)) != exp:
            errs.append(f"default.audit_events[-1] exp={exp!r} got={got!r}")
    errs.extend(_check_b_swarms(bd.get("swarms", []), ad.get("swarms", []), aid))
    err_m = "case_b dump_swarm_db (profile=default,beta): " + "; ".join(errs)
    return (False, err_m) if errs else (True, f"default +1 lead_child ({sa}/{child}), alpha rev +1")


def _check_b_detail(root: Path, port: int, path: str, body0: dict[str, Any], c: Case) -> Check:
    st1, b1, _ = gateway.api_request(root, port, path)
    d0 = [json.dumps(body0.get(k), sort_keys=True) for k in ("members", "runs")]
    d1 = [json.dumps(b1.get(k), sort_keys=True) if isinstance(b1, dict) else "" for k in ("members", "runs")]
    absent = all(tok not in s for tok in (c[5], c[4]) for s in d1)
    if st1 == 200 and d1 == d0 and absent:
        return True, f"status=200 members={len(body0['members'])} runs={len(body0.get('runs', []))} unchanged"
    hdr = f"case_b GET {path} (profile=default): exp 200 unchanged members/runs without ({c[5]!r}, {c[4]!r})"
    return False, f"{hdr}, got status={st1} mem_eq={d1[0] == d0[0]} runs_eq={d1[1] == d0[1]} absent={absent}"


def _build_cases(alpha_lead: str, case_b_goal: str | None) -> tuple[Case, Case]:
    ga = ["Inspect README without swarm marker.", "Summarize changelog without swarm marker."]
    gb = "Check standalone docs outside swarm." if case_b_goal is None else case_b_goal
    b: dict[str, Any] = {"status": "dispatched", "mode": "background", "note": "Subagent running."}
    sa_a, sa_b, db_id = ["sa-non-swarm-a1", "sa-non-swarm-a2"], ["sa-non-swarm-b1"], "deleg-non-swarm-b"
    ra = json.dumps(b | {"count": 2, "delegation_id": "deleg-non-swarm-a", "goals": ga, "subagent_ids": sa_a})
    rb = json.dumps(b | {"count": 1, "delegation_id": db_id, "goals": [gb], "subagent_ids": sa_b})
    a_args: dict[str, Any] = {"tasks": [{"goal": g} for g in ga], "background": True}
    c_a: Case = ("case_a", NON_SWARM_IDS[0], a_args, ra, NON_SWARM_IDS[1], "sa-non-swarm-a1", ga[0])
    c_b: Case = ("case_b", alpha_lead, {"goal": gb, "background": True}, rb, NON_SWARM_IDS[2], sa_b[0], gb)
    return c_a, c_b


def run_checks(
    tmp_root: Path, port: int, *, case_b_goal: str | None = None, dedupe_subagent_id: str | None = None
) -> dict[str, Check]:
    """Run Part K non-Swarm delegation checks (cases a/c/d, case b, and case b dedupe)."""
    root = gateway.sandbox_paths(tmp_root)["root"]
    profs: dict[str, Any] = json.loads((root / "fixture.json").read_text("utf-8"))["profiles"]
    db_paths = {p: Path(str(profs[p]["swarm_db"])) for p in PROFILES}
    lead, alpha_id = str(profs["default"]["lead_session_id"]), str(profs["default"]["swarm"]["id"])
    if not (lead and alpha_id):
        raise AssertionError("fixture.json (profile=default): expected alpha lead_session_id and swarm.id")
    det_path, checks = f"{SWARMS_API}/{alpha_id}?profile=default", {}

    def snap() -> dict[str, Dump]:
        return {p: dump_swarm_db(db_paths[p]) for p in PROFILES}

    def add(name: str, chk: Check) -> None:
        checks[name] = chk
        gateway.record_check(root, name, chk[0], chk[1])
        print(f"{'ok   ' if chk[0] else 'FAIL '} {name}: {chk[1]}", file=sys.stdout if chk[0] else sys.stderr)

    invoke, apply_mw = _discover()
    case_a, case_b = _build_cases(lead, case_b_goal)
    d0, r0, msg = snap(), _revs(root, port, req=True), "Continue non-swarm task."
    pre_kw: dict[str, Any] = {"session_id": NON_SWARM_IDS[0], "task_id": "task-c", "turn_id": "turn-c"}
    pre_kw |= {"user_message": msg, "conversation_history": [{"role": "user", "content": msg}]}
    pre_kw |= {"is_first_turn": False, "model": "qa-local-no-provider", "platform": "gui"}
    pre_kw |= {"parent_session_id": "", "sender_id": ""}
    acd_h, mw_a = _run_case(invoke, apply_mw, case_a, pre_kw)
    add("delegation_case_acd_hooks_empty", acd_h)
    add("delegation_case_a_middleware_noop", mw_a)
    d1, r1 = snap(), _revs(root, port)
    acd_df = _diff_dumps(d0, d1)
    acd_m = f"case_acd dump_swarm_db (default,beta): diffs={acd_df}" if acd_df else "default & beta identical"
    add("delegation_case_acd_db_unchanged", (not acd_df, acd_m))
    add("delegation_case_acd_list_rev_unchanged", _check_revs("case_acd", r0, r1, d_chg=False))
    st0, b0, _ = gateway.api_request(root, port, det_path)
    if st0 != 200 or not isinstance(b0, dict) or {type(b0.get(k)) for k in ("members", "runs")} != {list}:
        raise AssertionError(f"GET {det_path} (profile=default): expected 200 detail, got status={st0}")
    add("delegation_case_b_middleware_before_child", _check_mw(apply_mw, "case_b_pre", lead, case_b[2]))
    b_h, mw_b = _run_case(invoke, apply_mw, case_b)
    add("delegation_case_b_hooks_empty", b_h)
    add("delegation_case_b_middleware_noop", mw_b)
    d2, r2 = snap(), _revs(root, port)
    add("delegation_case_b_db", _check_b_db(d1, d2, alpha_id, case_b))
    add("delegation_case_b_detail_unchanged", _check_b_detail(root, port, det_path, b0, case_b))
    add("delegation_case_b_list_rev", _check_revs("case_b", r1, r2, d_chg=True))
    dup_res = invoke("subagent_start", **_start_kw(case_b, dedupe_subagent_id))
    d3, r3 = snap(), _revs(root, port)
    dup_df, (dup_ok, dup_rm) = _diff_dumps(d2, d3), _check_revs("case_b_dedupe", r2, r3, d_chg=False)
    e1 = [] if dup_res == [] else [f"case_b_dedupe.subagent_start (default): exp [], got {dup_res!r}"]
    e2 = [] if not dup_df else [f"case_b_dedupe dump_swarm_db (default,beta): diffs={dup_df}"]
    dup_e = [*e1, *e2, *([] if dup_ok else [dup_rm])]
    dup_m = "; ".join(dup_e) if dup_e else f"second subagent_start [], DB & revs unchanged ({dup_rm})"
    add("delegation_case_b_dedupe", (not dup_e, dup_m))
    return checks


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Part K non-Swarm delegation controls")
    ap.add_argument("--tmp", required=True, type=Path)
    ap.add_argument("--port", required=True, type=int)
    a = ap.parse_args(argv)
    return 0 if all(ok for ok, _ in run_checks(a.tmp, a.port).values()) else 1


if __name__ == "__main__":
    raise SystemExit(main())
