"""Isolated /var/tmp Hermes gateway harness (stdlib only) for swarm-board integration checks."""

from __future__ import annotations

import hashlib
import importlib
import io
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tarfile
import time
from pathlib import Path
from typing import Any
from urllib.error import HTTPError
from urllib.request import Request, urlopen

_XDG = os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}"
_CFG = (
    "plugins: {enabled: [swarm-board],"
    " entries: {swarm-board: {settings: {language: en, stall_minutes: 10}}}}\n"
    "model: {default: qa-local-no-provider, provider: custom, base_url: 'http://127.0.0.1:1/v1',"
    " context_length: 65536}\nauxiliary: {title_generation: {enabled: false}}\n"
    "model_catalog: {enabled: false}\nmodels_dev: {url: 'http://127.0.0.1:1/api.json'}\n"
)


def _run(cmd: list[str], *, check: bool = True, env: dict[str, str] | None = None) -> str:
    return subprocess.run(cmd, check=check, capture_output=True, text=True, env=env).stdout.strip()


def sandbox_paths(root: str | Path, *, real_home: Path | None = None) -> dict[str, Path]:
    res, vt = Path(root).resolve(), Path("/var/tmp").resolve()
    rh = (real_home or Path.home()).resolve() / ".hermes"
    if res in (vt, rh) or vt not in res.parents or rh in res.parents:
        raise ValueError(f"Invalid sandbox root (under /var/tmp, outside {rh}): {res}")
    h = res / "C/home"
    return {"root": res, "home": h, "beta_home": h / "profiles/beta", "clean": res / "clean"}


def merge_result(root: Path, patch: dict[str, Any]) -> dict[str, Any]:
    path = sandbox_paths(root)["root"] / "result.json"
    cur: dict[str, Any] = json.loads(path.read_text("utf-8")) if path.is_file() else {}
    for k, v in patch.items():
        cur[k] = {**cur[k], **v} if isinstance(v, dict) and isinstance(cur.get(k), dict) else v
    stage = path.with_suffix(".json.tmp")
    stage.write_text(json.dumps(cur, indent=2, sort_keys=True) + "\n", "utf-8")
    stage.replace(path)
    return cur


def record_check(root: Path, name: str, passed: bool, detail: str = "") -> None:
    merge_result(root, {"checks": {name: {"pass": passed, "detail": detail}}})


def setup_sandbox(
    root: Path, port: int, repo: Path, *, desktop: Path | None = None, real_cfg: Path | None = None
) -> dict[str, Path]:
    p = sandbox_paths(root)
    for rel in ("home", "home/profiles/beta", "user/.config", "user/.local/share", "tmp", "cache", "chrome"):
        (p["root"] / "C" / rel).mkdir(parents=True, mode=0o700, exist_ok=True)
    usr = shlex.quote(os.environ.get("USER") or os.environ.get("LOGNAME") or str(os.getuid()))
    dist = shlex.quote(str((desktop or Path("/usr/local/lib/hermes-agent/apps/desktop")) / "dist-webapp"))
    clean = (
        f'#!/bin/sh\nset -eu\nr={shlex.quote(str(p["root"]))}\ns="$r/C"\ncd "$r"\nexec env -i HOME="$s/user"'
        f" USER={usr} LOGNAME={usr} PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 TZ=UTC"
        f' XDG_RUNTIME_DIR={shlex.quote(_XDG)} XDG_CONFIG_HOME="$s/user/.config" XDG_CACHE_HOME="$s/cache"'
        f' XDG_DATA_HOME="$s/user/.local/share" TMPDIR="$s/tmp" TMP="$s/tmp" TEMP="$s/tmp"'
        f' HERMES_HOME="$s/home" HERMES_WEBAPP_DIST={dist} HERMES_DISABLE_LAZY_INSTALLS=1'
        ' HERMES_IGNORE_RULES=1 PYTHONDONTWRITEBYTECODE=1 "$@"\n'
    )
    p["clean"].write_text(clean, "utf-8")
    p["clean"].chmod(0o755)
    gw = f"gateway: {{multiplex_profiles: true}}\nwebapp: {{enabled: true, host: 127.0.0.1, port: {port}}}\n"
    commit = _run(["git", "-C", str(repo), "rev-parse", "HEAD"])
    arc = subprocess.run(["git", "-C", str(repo), "archive", "HEAD"], check=True, capture_output=True).stdout
    for ph, extra in ((p["home"], gw), (p["beta_home"], "")):
        (ph / "config.yaml").write_text(_CFG + extra, "utf-8")
        for sub in ("cache", "plugins/swarm-board"):
            (ph / sub).mkdir(parents=True, mode=0o700, exist_ok=True)
        (ph / "cache/plugin-catalog.json").write_text('{"entries":[],"removed":[]}\n', "utf-8")
        with tarfile.open(fileobj=io.BytesIO(arc), mode="r:") as tf:
            tf.extractall(ph / "plugins/swarm-board", filter="data")
    cfg = real_cfg or (Path.home() / ".hermes/config.yaml")
    digest = hashlib.sha256(cfg.read_bytes()).hexdigest() if cfg.is_file() else None
    init = {"commit": commit, "port": port, "profiles": [], "checks": {}, "errors": {}, "pids": {}}
    merge_result(p["root"], init | {"peers": {}, "config_path": str(cfg), "config_sha256_before": digest})
    return p


def verify_process_ownership(pid: int, root: Path) -> bool:
    base = sandbox_paths(root)["root"]
    try:
        raw = Path(f"/proc/{pid}/environ").read_bytes().decode("utf-8", "replace")
    except OSError:
        return False
    env = dict(x.split("=", 1) for x in raw.split("\0") if "=" in x)
    vals = (env.get("HERMES_HOME"), env.get("HOME"))
    return all(v and (Path(v).resolve() == base or base in Path(v).resolve().parents) for v in vals)


def api_request(
    root: Path, port: int, path: str, *, method: str = "GET", body: dict[str, Any] | None = None
) -> tuple[int, Any, str]:
    tok = (sandbox_paths(root)["home"] / "webapp/session-token").read_text("utf-8").strip()
    hdrs = {"X-Hermes-Session-Token": tok} | ({"Content-Type": "application/json"} if body else {})
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = Request(f"http://127.0.0.1:{port}{path}", data=data, headers=hdrs, method=method)
    try:
        with urlopen(req, timeout=15) as r:
            st, raw = int(r.status), r.read().decode("utf-8", "replace")
    except HTTPError as e:
        st, raw = int(e.code), e.read().decode("utf-8", "replace")
    try:
        return st, json.loads(raw), raw
    except ValueError:
        return st, None, raw


def start_gateway(
    root: Path, port: int, prefix: str, py: Path, *, gen: int = 1, timeout: float = 90.0
) -> dict[str, Any]:
    p, unit = sandbox_paths(root), f"{prefix}gw-{gen}"
    head = shlex.split(f"systemd-run --user --scope -q --unit={unit} -p MemoryMax=6G -p MemorySwapMax=0")
    tail = ["-B", "-u", "-m", "hermes_cli.main", "gateway", "run", "--no-supervise"]
    cmd = [*head, "sh", str(p["clean"]), str(py), *tail]
    with (p["root"] / f"gateway-{gen}.log").open("ab") as fh:
        kw: dict[str, Any] = {"stdin": subprocess.DEVNULL, "stdout": fh, "stderr": subprocess.STDOUT}
        env = {**os.environ, "XDG_RUNTIME_DIR": _XDG}
        proc = subprocess.Popen(cmd, start_new_session=True, env=env, **kw)
    disc: Any = importlib.import_module("hermes_cli.gateway_runtime_discovery")
    wanted, tok = {p["home"].resolve(), p["beta_home"].resolve()}, p["home"] / "webapp/session-token"
    deadline, last, info = time.monotonic() + timeout, "init", None
    while time.monotonic() < deadline and info is None:
        if proc.poll() is not None:
            raise RuntimeError(f"Gateway exited early with code {proc.poll()}")
        try:
            c: dict[str, Any] = disc.query_identify(p["home"], timeout=2.0)
            sp = [x for x in (c.get("served_profiles") or []) if isinstance(x, dict) and "home" in x]
            s = {Path(str(x["home"])).resolve() for x in sp}
            ok = c.get("state") == "ready" and bool(c.get("api_origin")) and wanted <= s and tok.is_file()
            if ok and tok.read_text().strip() and api_request(root, port, "/api/status")[0] == 200:
                info = c
            last = f"state={c.get('state')} served={len(s)}"
        except (OSError, ValueError) as exc:
            last = f"{type(exc).__name__}: {exc}"
        if info is None:
            time.sleep(0.25)
    if info is None:
        raise RuntimeError(f"Gateway readiness timed out on port {port}: {last}")
    pid = int(info.get("pid") or proc.pid)
    if not verify_process_ownership(pid, p["root"]):
        raise RuntimeError(f"Gateway PID {pid} failed /proc/environ ownership check")
    if gen == 1 and (p["root"] / "fixture.json").is_file():
        # The seeded Runs began before this gateway did, which would read as a restart that cut them. In their
        # story it was up all along; a later generation keeps its own time and is a real restart.
        since = int(json.loads((p["root"] / "fixture.json").read_text("utf-8"))["now"]) - 3600
        for home in wanted:
            os.utime(home / "gateway.lock", (since, since))
    labels = {p["home"].resolve(): "default", p["beta_home"].resolve(): "beta"}
    sp = [x for x in info.get("served_profiles", []) if isinstance(x, dict) and "home" in x]
    profs = [labels.get(Path(str(x["home"])).resolve(), "") for x in sp]
    state: dict[str, Any] = {"unit": unit, "pid": pid, "gen": gen, "port": port, "profiles": profs}
    state["api_origin"] = info.get("api_origin")
    (p["root"] / "gateway_state.json").write_text(json.dumps(state, indent=2) + "\n", encoding="utf-8")
    ver = _run(["sh", str(p["clean"]), str(py), "-B", "-m", "hermes_cli.main", "--version"]).splitlines()[0]
    merge_result(p["root"], {"hermes_version": ver, "profiles": profs, "pids": {f"gw_{gen}": pid}})
    return state


def stop_gateway(root: Path, prefix: str, *, timeout: float = 30.0) -> bool:
    st_f = sandbox_paths(root)["root"] / "gateway_state.json"
    if not st_f.is_file():
        return False
    state: dict[str, Any] = json.loads(st_f.read_text("utf-8"))
    unit, pid = str(state.get("unit", "")), int(state.get("pid", 0))
    alive = pid > 0 and Path(f"/proc/{pid}").exists()
    if not unit.startswith(prefix) or (alive and not verify_process_ownership(pid, root)):
        raise RuntimeError(f"Refusing to stop unit={unit!r} pid={pid} outside prefix={prefix!r}")
    env, scope = {**os.environ, "XDG_RUNTIME_DIR": _XDG}, f"{unit}.scope"
    deadline, busy = time.monotonic() + timeout, {"active", "deactivating", "activating"}
    _run(["systemctl", "--user", "stop", scope], check=False, env=env)
    while True:
        gone = pid <= 0 or not Path(f"/proc/{pid}").exists()
        if gone and _run(["systemctl", "--user", "is-active", scope], check=False, env=env) not in busy:
            break
        if time.monotonic() >= deadline:
            raise RuntimeError(f"Gateway unit={unit!r} pid={pid} did not stop within {timeout:g}s")
        time.sleep(0.2)
    _run(["systemctl", "--user", "reset-failed", scope], check=False, env=env)
    return True


def restart_gateway(root: Path, port: int, prefix: str, py: Path, *, gen: int = 2) -> dict[str, Any]:
    st_f = sandbox_paths(root)["root"] / "gateway_state.json"
    old_pid = int(json.loads(st_f.read_text("utf-8"))["pid"]) if st_f.is_file() else 0
    stop_gateway(root, prefix)
    state = start_gateway(root, port, prefix, py, gen=gen)
    if old_pid and int(state["pid"]) == old_pid:
        raise AssertionError(f"Restart did not produce a new PID (still {old_pid})")
    return state


def sample_peers(root: Path, phase: str) -> list[dict[str, str]]:
    base = sandbox_paths(root)["root"]
    pid = int(json.loads((base / "gateway_state.json").read_text("utf-8"))["pid"])
    loop, lpeers, rows = {"127.0.0.1", "::1", "[::1]"}, {"0.0.0.0", "*", "::", "[::]", "[::ffff:0.0.0.0]"}, []
    for line in _run(["ss", "-Htanp"]).splitlines():
        parts = line.split()
        if str(pid) in re.findall(r"pid=(\d+)", line) and len(parts) >= 5:
            st, local, peer = parts[0], parts[3], parts[4]
            rows.append({"state": st, "local": local, "peer": peer})
            lh, ph = local.rsplit(":", 1)[0], peer.rsplit(":", 1)[0]
            if lh not in loop or ph not in ((lpeers | loop) if st == "LISTEN" else loop):
                raise AssertionError(f"phase={phase}: non-loopback socket {st} {local} -> {peer} (PID {pid})")
    merge_result(base, {"peers": {phase: rows}})
    return rows


def cleanup_sandbox(root: Path, prefix: str) -> None:
    base = sandbox_paths(root)["root"]
    if not base.name.startswith("run.") or base.parent == Path("/var/tmp").resolve():
        raise ValueError(f"Refusing to remove {base}: not a run.* folder inside a /var/tmp/ parent")
    try:
        stop_gateway(base, prefix)
    except Exception:
        state = json.loads((base / "gateway_state.json").read_text("utf-8"))
        print(f"leftover: unit={state.get('unit')} pid={state.get('pid')}", flush=True)
        raise
    finally:
        shutil.rmtree(base, ignore_errors=True)


def main(argv: list[str] | None = None) -> int:
    a = sys.argv[1:] if argv is None else argv
    cmd, r = a[0], Path(a[1])
    if cmd == "setup":
        setup_sandbox(r, int(a[2]), Path(a[3]), desktop=Path(a[4]), real_cfg=Path(a[5]))
    elif cmd == "start":
        print(json.dumps(start_gateway(r, int(a[2]), a[3], Path(a[4]), gen=int(a[5]))))
    elif cmd == "sample-peers":
        print(json.dumps({"phase": a[2], "peers": sample_peers(r, a[2])}))
    elif cmd in {"stop", "cleanup"}:
        (stop_gateway if cmd == "stop" else cleanup_sandbox)(r, a[2])
    elif cmd == "finish":
        d: dict[str, Any] = json.loads((sandbox_paths(r)["root"] / "result.json").read_text("utf-8"))
        cp = Path(str(d["config_path"]))
        after = hashlib.sha256(cp.read_bytes()).hexdigest() if cp.is_file() else None
        ok = after == d.get("config_sha256_before")
        chk = {"pass": ok, "detail": "" if ok else f"before={d.get('config_sha256_before')} after={after}"}
        fin = merge_result(r, {"config_sha256_after": after, "checks": {"config_unchanged": chk}})
        if failed := [k for k, v in fin.get("checks", {}).items() if not v.get("pass")]:
            raise AssertionError(f"Failed checks: {', '.join(failed)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
