#!/usr/bin/env bash
# Gate runtime, Node discovery/overrides/memory cap, and cleanup tests (Slice E).
# Usage: TMPDIR=/var/tmp/... bash tests/gate/runtime.sh
set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd -P)"
GATE_LOCK="${SWARM_BOARD_GATE_LOCK:-/var/tmp/swarm-board-gate.lock}"

fail_env() {
  printf 'FAIL  %s\n' "$1" >&2
  printf '0 passed, 1 failed\n'
  exit 1
}

# Validate TMPDIR strictly under /var/tmp/ (CHOICE 20).
if [ -z "${TMPDIR:-}" ]; then
  fail_env "TMPDIR must be set under /var/tmp/"
fi
case "$TMPDIR" in
  /*) ;;
  *) fail_env "TMPDIR must be an absolute path under /var/tmp/ (got: $TMPDIR)" ;;
esac
if [ ! -d "$TMPDIR" ]; then
  fail_env "TMPDIR directory does not exist: $TMPDIR"
fi
TMPDIR_REAL="$(cd "$TMPDIR" 2>/dev/null && pwd -P)" || fail_env "cannot resolve TMPDIR: $TMPDIR"
case "$TMPDIR_REAL" in
  /var/tmp|/var/tmp/*) ;;
  *) fail_env "TMPDIR must resolve under /var/tmp/ (got: $TMPDIR_REAL)" ;;
esac
case "$TMPDIR_REAL" in
  "$HOME"/.hermes|"$HOME"/.hermes/*) fail_env "TMPDIR must not be under \$HOME/.hermes" ;;
esac

REAL_NODE="$(command -v node 2>/dev/null || true)"
REAL_HERMES="$(command -v hermes 2>/dev/null || true)"
[ -n "$REAL_NODE" ] && [ -x "$REAL_NODE" ] || fail_env "node command not found on PATH"
[ -n "$REAL_HERMES" ] && [ -x "$REAL_HERMES" ] || fail_env "hermes command not found on PATH"

SCRATCH="$(mktemp -d "$TMPDIR_REAL/swarm-board-runtime-test.XXXXXX")" || fail_env "mktemp failed"
ACTIVE_PGIDS=()

cleanup_scratch() {
  local pgid
  for pgid in "${ACTIVE_PGIDS[@]:-}"; do
    [ -n "$pgid" ] || continue
    kill -KILL -- "-$pgid" 2>/dev/null || true
  done
  if [ -n "${SCRATCH:-}" ]; then
    case "$SCRATCH" in
      /var/tmp/?*) rm -rf "$SCRATCH" ;;
    esac
  fi
}

handle_test_signal() {
  local sig="$1"
  trap - INT TERM
  cleanup_scratch
  exit "$((128 + sig))"
}

trap cleanup_scratch EXIT
trap 'handle_test_signal 2' INT
trap 'handle_test_signal 15' TERM

# Lock helper: acquire GATE_LOCK per scenario unless an ancestor already holds it.
gate_lock_held() {
  local target fd link
  target="$(readlink -m "$GATE_LOCK" 2>/dev/null || printf '%s' "$GATE_LOCK")"
  for fd in /proc/$$/fd/*; do
    [ -L "$fd" ] || continue
    link="$(readlink -f "$fd" 2>/dev/null || true)"
    if [ "$link" = "$target" ]; then
      return 0
    fi
  done
  return 1
}

run_with_gate_lock() {
  if gate_lock_held; then
    "$@"
    return $?
  fi
  local lock_fd rc=0
  exec {lock_fd}>>"$GATE_LOCK" || fail_env "cannot open gate lock: $GATE_LOCK"
  flock -x "$lock_fd" || fail_env "cannot take gate lock with flock: $GATE_LOCK"
  "$@" || rc=$?
  flock -u "$lock_fd" 2>/dev/null || true
  exec {lock_fd}>&-
  return "$rc"
}

passed=0
failed=0

record_ok() {
  printf 'ok    %s\n' "$1"
  passed=$((passed + 1))
}

record_fail() {
  local name="$1"
  shift
  printf 'FAIL  %s\n' "$name"
  local line
  for line in "$@"; do
    printf '      %s\n' "$line"
  done
  failed=$((failed + 1))
}

pid_running() {
  local pid="$1" stat_line state
  [ -r "/proc/$pid/stat" ] || return 1
  stat_line="$(< "/proc/$pid/stat")" || return 1
  state="${stat_line##*) }"
  state="${state%% *}"
  [ "$state" != "Z" ] && [ "$state" != "X" ]
}

# The run folder <gate>/run.XXXXXX that holds the TMPDIR of a test.
run_dir_of() {
  local rest="${2#"$1"/}"
  printf '%s/%s' "$1" "${rest%%/*}"
}

# Print PATH with only node hidden. A folder that has node often has bash and the core tools too,
# so a folder of links to everything else in it takes its place.
path_without_node() {
  local IFS=':'
  local dir links out=""
  for dir in $PATH; do
    [ -n "$dir" ] || continue
    if [ -x "$dir/node" ]; then
      links="$(mktemp -d "$SCRATCH/no-node.XXXXXX")" || return 1
      find "$(readlink -f "$dir")" -mindepth 1 -maxdepth 1 ! -name node -exec ln -s -t "$links" {} + || return 1
      dir="$links"
    fi
    out="${out:+$out:}$dir"
  done
  printf '%s' "$out"
}

# Build the minimal throwaway repository from this worktree's gate scripts and pyproject.toml.
REPO="$SCRATCH/repo"
mkdir -p "$REPO/scripts" "$REPO/desktop" "$REPO/tests/desktop"
cp -p "$REPO_ROOT/scripts/check.sh" "$REPO/scripts/check.sh"
cp -p "$REPO_ROOT/scripts/gate-rules.sh" "$REPO/scripts/gate-rules.sh"
cp -p "$REPO_ROOT/scripts/unit_test_parts.py" "$REPO/scripts/unit_test_parts.py"
cp -p "$REPO_ROOT/pyproject.toml" "$REPO/pyproject.toml"

cat > "$REPO/desktop/plugin.js" <<'EOF'
export default function register() {}
EOF

: > "$REPO/tests/__init__.py"
cat > "$REPO/tests/test_probe.py" <<'EOF'
import os
import sys
import time
import unittest


def _can_import(name: str) -> bool:
    try:
        __import__(name)
    except ImportError:
        return False
    return True


class TestProbe(unittest.TestCase):
    def test_probe(self) -> None:
        tmpdir_log = os.environ.get("PROBE_TMPDIR_LOG")
        if tmpdir_log:
            with open(tmpdir_log, "a", encoding="utf-8") as handle:
                handle.write(f"{os.environ.get('TMPDIR', '')}\n")
        started_file = os.environ.get("PROBE_STARTED_FILE")
        if started_file:
            with open(started_file, "w", encoding="utf-8") as handle:
                handle.write(f"{os.getpid()}\n")
        sleep_raw = os.environ.get("PROBE_SLEEP_SECONDS")
        if sleep_raw:
            time.sleep(float(sleep_raw))
        log_path = os.environ.get("PROBE_PY_LOG")
        if log_path:
            fastapi = _can_import("fastapi")
            httpx = _can_import("httpx")
            hermes_cli = _can_import("hermes_cli")
            line = f"exe={sys.executable} fastapi={fastapi} httpx={httpx} hermes_cli={hermes_cli}\n"
            with open(log_path, "a", encoding="utf-8") as handle:
                handle.write(line)
        self.assertTrue(True)
EOF

cat > "$REPO/tests/desktop/probe.test.mjs" <<'EOF'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

test('probe', () => {
  if (process.env.PROBE_NODE_OPTS_LOG) {
    fs.writeFileSync(process.env.PROBE_NODE_OPTS_LOG, `${process.env.NODE_OPTIONS ?? ''}\n`)
  }
  if (process.env.PROBE_CHECK_OVERRIDES === '1') {
    const desktopDir = process.env.SWARM_BOARD_DESKTOP_DIR
    const desktopMods = process.env.SWARM_BOARD_DESKTOP_NODE_MODULES
    assert.equal(typeof desktopDir, 'string')
    assert.equal(typeof desktopMods, 'string')
    assert.ok(path.isAbsolute(desktopDir), `expected absolute DESKTOP_DIR, got ${desktopDir}`)
    assert.ok(path.isAbsolute(desktopMods), `expected absolute DESKTOP_NODE_MODULES, got ${desktopMods}`)
    if (process.env.PROBE_EXPECT_DESKTOP_DIR) {
      assert.equal(desktopDir, process.env.PROBE_EXPECT_DESKTOP_DIR)
    }
    if (process.env.PROBE_EXPECT_DESKTOP_NODE_MODULES) {
      assert.equal(desktopMods, process.env.PROBE_EXPECT_DESKTOP_NODE_MODULES)
    }
  }
  if (process.env.PROBE_CHECK_UNSET_OVERRIDES === '1') {
    assert.equal(process.env.SWARM_BOARD_DESKTOP_DIR, undefined)
    assert.equal(process.env.SWARM_BOARD_DESKTOP_NODE_MODULES, undefined)
  }
  if (process.env.PROBE_ALLOC_MB) {
    const targetMb = Number(process.env.PROBE_ALLOC_MB)
    const chunks = []
    for (let i = 0; i < targetMb; i += 1) {
      const arr = new Array(131072)
      for (let j = 0; j < arr.length; j += 1) arr[j] = i + j * 0.5
      chunks.push(arr)
    }
    assert.equal(chunks.length, targetMb)
    assert.ok(chunks[0][0] + chunks[chunks.length - 1][0] >= 0)
  }
})
EOF

git -C "$REPO" init -q
git -C "$REPO" config user.name "Gate Test"
git -C "$REPO" config user.email "gate-test@example.invalid"
git -C "$REPO" add scripts pyproject.toml desktop tests
git -C "$REPO" commit -q -m "init minimal probe repo"
REPO_BASE="$(git -C "$REPO" rev-parse HEAD)"

SHARED_GATE_TMP="$SCRATCH/gate-shared"
mkdir -p "$SHARED_GATE_TMP"

# Case 1: Desktop test count under LC_ALL=C.
case_1_lc_all_c() {
  local name="LC_ALL=C desktop test count"
  local tree
  tree="$(git -C "$REPO" rev-parse HEAD^{tree})" || fail_env "cannot read probe tree"
  local out
  out="$(
    env -u SWARM_BOARD_NODE \
      -u SWARM_BOARD_DESKTOP_DIR \
      -u SWARM_BOARD_DESKTOP_NODE_MODULES \
      -u SWARM_BOARD_NODE_TEST_MEMORY_MB \
      LC_ALL=C \
      SWARM_BOARD_GATE_TMP="$SHARED_GATE_TMP" \
      SWARM_BOARD_BASE="$REPO_BASE" \
      PROBE_CHECK_UNSET_OVERRIDES=1 \
      "$REPO/scripts/check.sh" --fast 2>&1 || true
  )"
  local errs=()
  if ! printf '%s\n' "$out" | grep -Fxq 'ok    node --test tests/desktop'; then
    errs+=("missing 'ok    node --test tests/desktop'")
  fi
  if ! printf '%s\n' "$out" | grep -Fxq '      1 desktop tests'; then
    errs+=("missing '      1 desktop tests'")
  fi
  if ! grep -Eq "^      tree=$tree toolchain=[0-9a-f]{64}$" <<< "$out"; then
    errs+=("missing clean tree and toolchain fingerprint")
  fi
  if printf '%s\n' "$out" | grep -Fq 'ran 0 tests'; then
    errs+=("unexpected 'ran 0 tests' failure")
  fi
  if [ "${#errs[@]}" -eq 0 ]; then
    record_ok "$name"
  else
    local sample
    sample="$(printf '%s\n' "$out" | grep -E 'desktop|node --test' | head -5 || true)"
    [ -n "$sample" ] && errs+=("desktop lines: $sample")
    record_fail "$name" "${errs[@]}"
  fi
}

# Case 2: Relative SWARM_BOARD_NODE, SWARM_BOARD_DESKTOP_DIR, SWARM_BOARD_DESKTOP_NODE_MODULES from another cwd.
case_2_relative_overrides() {
  local name="relative harness overrides from another folder"
  local caller="$SCRATCH/caller"
  mkdir -p "$caller/bin" "$caller/rel-desktop" "$caller/rel-mods"
  ln -s "$REAL_NODE" "$caller/bin/node"
  printf '# tracked change\n' >> "$REPO/tests/__init__.py"

  local out
  out="$(
    cd "$caller" && \
    env -u SWARM_BOARD_NODE_TEST_MEMORY_MB \
      SWARM_BOARD_GATE_TMP="$SHARED_GATE_TMP" \
      SWARM_BOARD_BASE="$REPO_BASE" \
      SWARM_BOARD_NODE="bin/node" \
      SWARM_BOARD_DESKTOP_DIR="rel-desktop" \
      SWARM_BOARD_DESKTOP_NODE_MODULES="rel-mods" \
      PROBE_CHECK_OVERRIDES=1 \
      PROBE_EXPECT_DESKTOP_DIR="$caller/rel-desktop" \
      PROBE_EXPECT_DESKTOP_NODE_MODULES="$caller/rel-mods" \
      "$REPO/scripts/check.sh" --fast 2>&1 || true
  )"
  git -C "$REPO" restore tests/__init__.py || fail_env "cannot restore probe"
  local errs=()
  if ! grep -Eq '^      tree=dirty toolchain=[0-9a-f]{64}$' <<< "$out"; then
    errs+=("tracked change did not mark tree dirty")
  fi
  if ! printf '%s\n' "$out" | grep -Fxq 'ok    node --check desktop/*.js'; then
    errs+=("missing 'ok    node --check desktop/*.js'")
  fi
  if ! printf '%s\n' "$out" | grep -Fxq 'ok    node --test tests/desktop'; then
    errs+=("missing 'ok    node --test tests/desktop'")
  fi
  if ! printf '%s\n' "$out" | grep -Fxq '      1 desktop tests'; then
    errs+=("missing '      1 desktop tests'")
  fi
  if [ "${#errs[@]}" -eq 0 ]; then
    record_ok "$name"
  else
    local sample
    sample="$(printf '%s\n' "$out" | grep -E 'node --|desktop|FAIL' | head -8 || true)"
    [ -n "$sample" ] && errs+=("output: $sample")
    record_fail "$name" "${errs[@]}"
  fi
}

# Case 3: Node discovery via PATH, missing node setup fail, non-executable SWARM_BOARD_NODE setup fail.
case_3_node_discovery() {
  local name="node discovery on PATH and missing/non-executable node setup failure"
  local hermes_dir="$SCRATCH/hermes-only-bin"
  local node_dir="$SCRATCH/node-wrapper-bin"
  local wrapper_log="$SCRATCH/node-wrapper.log"
  local non_exec="$SCRATCH/non-exec-node"
  local path_no_node
  path_no_node="$(path_without_node)" || fail_env "cannot build a PATH without node"

  mkdir -p "$hermes_dir" "$node_dir"
  ln -s "$REAL_HERMES" "$hermes_dir/hermes"
  {
    printf '%s\n' '#!/bin/sh'
    printf '%s\n' 'printf "used\n" >> "$NODE_WRAPPER_LOG"'
    printf 'exec %q "$@"\n' "$REAL_NODE"
  } > "$node_dir/node"
  chmod +x "$node_dir/node"
  : > "$wrapper_log"
  : > "$non_exec"
  chmod 0644 "$non_exec"

  local errs=()

  # 3a: SWARM_BOARD_NODE unset, PATH provides wrapper node.
  local out_path
  out_path="$(
    env -u SWARM_BOARD_NODE \
      -u SWARM_BOARD_NODE_TEST_MEMORY_MB \
      PATH="$node_dir:$hermes_dir:$path_no_node" \
      NODE_WRAPPER_LOG="$wrapper_log" \
      SWARM_BOARD_GATE_TMP="$SHARED_GATE_TMP" \
      SWARM_BOARD_BASE="$REPO_BASE" \
      "$REPO/scripts/check.sh" --fast 2>&1 || true
  )"
  if ! printf '%s\n' "$out_path" | grep -Fxq 'ok    node --check desktop/*.js'; then
    errs+=("3a: missing 'ok    node --check desktop/*.js'")
  fi
  if ! printf '%s\n' "$out_path" | grep -Fxq 'ok    node --test tests/desktop'; then
    errs+=("3a: missing 'ok    node --test tests/desktop'")
  fi
  if [ ! -s "$wrapper_log" ]; then
    errs+=("3a: PATH node wrapper was not invoked (hardcoded node used instead)")
  fi

  # 3b: SWARM_BOARD_NODE unset, no node anywhere on PATH -> setup failure with exact CHOICE 9 message.
  local out_missing rc_missing=0
  out_missing="$(
    env -u SWARM_BOARD_NODE \
      -u SWARM_BOARD_NODE_TEST_MEMORY_MB \
      PATH="$hermes_dir:$path_no_node" \
      SWARM_BOARD_GATE_TMP="$SHARED_GATE_TMP" \
      SWARM_BOARD_BASE="$REPO_BASE" \
      "$REPO/scripts/check.sh" --fast 2>&1
  )" || rc_missing=$?
  if [ "$rc_missing" -eq 0 ]; then
    errs+=("3b: expected non-zero exit when node is missing")
  fi
  if ! printf '%s\n' "$out_missing" | grep -Fxq 'FAIL  node not found (set SWARM_BOARD_NODE)'; then
    errs+=("3b: missing 'FAIL  node not found (set SWARM_BOARD_NODE)'")
  fi
  if [ "$(printf '%s\n' "$out_missing" | tail -1)" != "GATE FAILED" ]; then
    errs+=("3b: last line was not GATE FAILED")
  fi

  # 3c: SWARM_BOARD_NODE set to a non-executable file -> fails setup before repo checks.
  local out_nonexec rc_nonexec=0
  out_nonexec="$(
    env -u SWARM_BOARD_NODE_TEST_MEMORY_MB \
      SWARM_BOARD_NODE="$non_exec" \
      SWARM_BOARD_GATE_TMP="$SHARED_GATE_TMP" \
      SWARM_BOARD_BASE="$REPO_BASE" \
      "$REPO/scripts/check.sh" --fast 2>&1
  )" || rc_nonexec=$?
  if [ "$rc_nonexec" -eq 0 ]; then
    errs+=("3c: expected non-zero exit for non-executable SWARM_BOARD_NODE")
  fi
  if printf '%s\n' "$out_nonexec" | grep -Fxq 'ok    ruff check'; then
    errs+=("3c: non-executable SWARM_BOARD_NODE did not fail during setup")
  fi
  if ! printf '%s\n' "$out_nonexec" | grep -Eq '^FAIL  '; then
    errs+=("3c: missing FAIL line for non-executable SWARM_BOARD_NODE")
  fi
  if [ "$(printf '%s\n' "$out_nonexec" | tail -1)" != "GATE FAILED" ]; then
    errs+=("3c: last line was not GATE FAILED")
  fi

  # 3d: node shares its folder with bash and the core tools; hiding node must keep them.
  local shared="$SCRATCH/shared-bin" tool path_shared out_shared
  mkdir -p "$shared"
  for tool in bash dirname env find ln mktemp readlink; do
    ln -s "$(command -v "$tool")" "$shared/$tool" || fail_env "cannot link $tool"
  done
  ln -s "$REAL_NODE" "$shared/node"
  path_shared="$(PATH="$shared" path_without_node)" || fail_env "cannot hide node from a shared folder"
  out_shared="$(
    env -u SWARM_BOARD_NODE \
      -u SWARM_BOARD_NODE_TEST_MEMORY_MB \
      PATH="$path_shared" \
      SWARM_BOARD_GATE_TMP="$SHARED_GATE_TMP" \
      SWARM_BOARD_BASE="$REPO_BASE" \
      "$REPO/scripts/check.sh" --fast 2>&1 || true
  )"
  if ! printf '%s\n' "$out_shared" | grep -Fxq 'FAIL  node not found (set SWARM_BOARD_NODE)'; then
    errs+=("3d: the gate did not run up to its node check: $(printf '%s\n' "$out_shared" | head -1)")
  fi

  if [ "${#errs[@]}" -eq 0 ]; then
    record_ok "$name"
  else
    record_fail "$name" "${errs[@]}"
  fi
}

# Case 4: Optional memory cap for node --test (64 MB fails allocation, unset passes, abc/0 fails setup).
case_4_memory_cap() {
  local name="optional node --test memory cap"
  local opts_capped="$SCRATCH/node-opts-capped.log"
  local opts_unset="$SCRATCH/node-opts-unset.log"
  local errs=()

  # 4a: Capped at 64 MB with pre-existing NODE_OPTIONS -> node --test OOMs, existing NODE_OPTIONS kept.
  local out_cap
  out_cap="$(
    env -u SWARM_BOARD_NODE \
      SWARM_BOARD_NODE_TEST_MEMORY_MB=64 \
      NODE_OPTIONS="--no-warnings" \
      PROBE_ALLOC_MB=160 \
      PROBE_NODE_OPTS_LOG="$opts_capped" \
      SWARM_BOARD_GATE_TMP="$SHARED_GATE_TMP" \
      SWARM_BOARD_BASE="$REPO_BASE" \
      "$REPO/scripts/check.sh" --fast 2>&1 || true
  )"
  if ! printf '%s\n' "$out_cap" | grep -Fxq 'ok    node --check desktop/*.js'; then
    errs+=("4a: expected 'ok    node --check desktop/*.js'")
  fi
  if ! printf '%s\n' "$out_cap" | grep -Fq 'FAIL  node --test tests/desktop'; then
    errs+=("4a: expected 'FAIL  node --test tests/desktop' under 64 MB cap")
  fi
  if [ ! -r "$opts_capped" ] || ! grep -Fq -- '--max-old-space-size=64' "$opts_capped"; then
    errs+=("4a: NODE_OPTIONS did not include --max-old-space-size=64")
  fi
  if [ ! -r "$opts_capped" ] || ! grep -Fq -- '--no-warnings' "$opts_capped"; then
    errs+=("4a: pre-existing NODE_OPTIONS (--no-warnings) was not preserved")
  fi

  # 4b: Unset -> same 160 MB allocation passes and NODE_OPTIONS has no --max-old-space-size.
  local out_unset
  out_unset="$(
    env -u SWARM_BOARD_NODE \
      -u SWARM_BOARD_NODE_TEST_MEMORY_MB \
      -u NODE_OPTIONS \
      PROBE_ALLOC_MB=160 \
      PROBE_NODE_OPTS_LOG="$opts_unset" \
      SWARM_BOARD_GATE_TMP="$SHARED_GATE_TMP" \
      SWARM_BOARD_BASE="$REPO_BASE" \
      "$REPO/scripts/check.sh" --fast 2>&1 || true
  )"
  if ! printf '%s\n' "$out_unset" | grep -Fxq 'ok    node --test tests/desktop'; then
    errs+=("4b: expected 'ok    node --test tests/desktop' when memory cap is unset")
  fi
  if ! printf '%s\n' "$out_unset" | grep -Fxq '      1 desktop tests'; then
    errs+=("4b: missing '      1 desktop tests' when memory cap is unset")
  fi
  if [ -r "$opts_unset" ] && grep -Fq -- '--max-old-space-size' "$opts_unset"; then
    errs+=("4b: unexpected --max-old-space-size in NODE_OPTIONS when cap is unset")
  fi

  # 4c: Invalid values ('abc' and '0') fail setup fast.
  local bad out_bad rc_bad
  for bad in abc 0; do
    rc_bad=0
    out_bad="$(
      env -u SWARM_BOARD_NODE \
        SWARM_BOARD_NODE_TEST_MEMORY_MB="$bad" \
        SWARM_BOARD_GATE_TMP="$SHARED_GATE_TMP" \
        SWARM_BOARD_BASE="$REPO_BASE" \
        "$REPO/scripts/check.sh" --fast 2>&1
    )" || rc_bad=$?
    if [ "$rc_bad" -eq 0 ]; then
      errs+=("4c ($bad): expected non-zero exit")
    fi
    if printf '%s\n' "$out_bad" | grep -Fxq 'ok    ruff check'; then
      errs+=("4c ($bad): invalid memory cap did not fail during setup")
    fi
    if ! printf '%s\n' "$out_bad" | grep -Eq '^FAIL  '; then
      errs+=("4c ($bad): missing FAIL line")
    fi
    if [ "$(printf '%s\n' "$out_bad" | tail -1)" != "GATE FAILED" ]; then
      errs+=("4c ($bad): last line was not GATE FAILED")
    fi
  done

  if [ "${#errs[@]}" -eq 0 ]; then
    record_ok "$name"
  else
    record_fail "$name" "${errs[@]}"
  fi
}

# Case 5: each unit step runs on its own interpreter, and the Hermes one imports fastapi, httpx, hermes_cli.
case_5_hermes_runtime() {
  local name="Hermes runtime unit step imports fastapi, httpx, hermes_cli"
  local py_log="$SCRATCH/py-imports.log"
  : > "$py_log"

  local out
  out="$(
    env -u SWARM_BOARD_NODE \
      -u SWARM_BOARD_NODE_TEST_MEMORY_MB \
      PROBE_PY_LOG="$py_log" \
      SWARM_BOARD_GATE_TMP="$SHARED_GATE_TMP" \
      SWARM_BOARD_BASE="$REPO_BASE" \
      "$REPO/scripts/check.sh" --fast 2>&1 || true
  )"
  local errs=()
  if ! printf '%s\n' "$out" | grep -Fxq 'ok    unit tests (python3)'; then
    errs+=("missing 'ok    unit tests (python3)'")
  fi
  if ! printf '%s\n' "$out" | grep -Fxq 'ok    unit tests (hermes runtime)'; then
    errs+=("missing 'ok    unit tests (hermes runtime)'")
  fi

  # Imports cannot tell the two apart: a system Python may have the Hermes packages too.
  local want_system want_hermes
  mkdir -p "$SCRATCH/runtime-home"
  want_system="$(/usr/bin/python3 -I -c 'import sys; print(sys.executable)')"
  want_hermes="$(HERMES_HOME="$SCRATCH/runtime-home" hermes --print-runtime-command \
    | /usr/bin/python3 -I -c 'import json, sys; print(json.load(sys.stdin)[0])')"
  [ -n "$want_system" ] || errs+=("cannot read the system interpreter")
  [ -n "$want_hermes" ] || errs+=("cannot read the Hermes interpreter")

  # The two steps run side by side, so either line can come first.
  local line_count line1 line2
  line_count="$(wc -l < "$py_log")"
  if [ "$line_count" -ne 2 ]; then
    errs+=("expected 2 probe log lines (python3 + hermes runtime), got $line_count")
  else
    line1="$(grep -F "exe=$want_system fastapi=" "$py_log")"
    line2="$(grep -vF "exe=$want_system fastapi=" "$py_log")"
    if [ "${line1%% fastapi=*}" != "exe=$want_system" ]; then
      errs+=("python3 step did not run on $want_system: $line1")
    fi
    if [ "${line2%% fastapi=*}" != "exe=$want_hermes" ]; then
      errs+=("hermes runtime step did not run on $want_hermes: $line2")
    fi
    if ! printf '%s\n' "$line2" | grep -Fq 'fastapi=True httpx=True hermes_cli=True'; then
      errs+=("hermes runtime step did not import all three: $line2")
    fi
  fi

  if [ "${#errs[@]}" -eq 0 ]; then
    record_ok "$name"
  else
    record_fail "$name" "${errs[@]}"
  fi
}

# Scan /proc for live processes whose cmdline or environ contains the needle.
find_procs_referencing() {
  local needle="$1"
  [ -n "$needle" ] || return 0
  /usr/bin/python3 -I -B -c '
import os, sys

needle = os.fsencode(sys.argv[1])
skip = {os.getpid(), os.getppid()}
for raw in sys.argv[2:]:
    if raw.isdigit():
        skip.add(int(raw))

def read_bytes(path):
    try:
        with open(path, "rb") as handle:
            return handle.read()
    except OSError:
        return b""

pids = sorted(int(entry) for entry in os.listdir("/proc") if entry.isdigit())
for pid in pids:
    if pid in skip:
        continue
    stat = read_bytes(f"/proc/{pid}/stat")
    if not stat:
        continue
    after = stat.rsplit(b") ", 1)
    if len(after) == 2 and after[1][:1] in (b"Z", b"X"):
        continue
    cmdline = read_bytes(f"/proc/{pid}/cmdline")
    environ = read_bytes(f"/proc/{pid}/environ")
    in_cmd = needle in cmdline
    in_env = needle in environ
    if in_cmd or in_env:
        sources = []
        if in_cmd:
            sources.append("cmdline")
        if in_env:
            sources.append("environ")
        where = ",".join(sources)
        cmd_text = cmdline.replace(b"\x00", b" ").decode("utf-8", "replace").strip()
        if not cmd_text:
            cmd_text = stat.decode("utf-8", "replace").strip()
        print(f"{pid} [{where}] {cmd_text}")
' "$needle" "$$" "$BASHPID"
}

# Cleanup assertion helper for Cases 6 and 7 (immediately and again 5 seconds later).
verify_clean_gate_tmp() {
  local label="$1" gdir="$2" run_dir="$3"
  local -n verify_errs="$4"
  local phase pg_pattern pg_out proc_needle proc_out proc_line
  pg_pattern="${run_dir:-$gdir/run\.}"
  proc_needle="${run_dir:-$gdir/run.}"

  for phase in immediate "after 5s"; do
    if [ "$phase" = "after 5s" ]; then
      sleep 5
    fi
    if compgen -G "$gdir/run.*" >/dev/null; then
      verify_errs+=("$label ($phase): lingering run.* in $gdir")
    fi
    if [ -e "$gdir/tmp" ]; then
      verify_errs+=("$label ($phase): lingering tmp directory in $gdir")
    fi
    if [ -n "$run_dir" ] && [ -e "$run_dir" ]; then
      verify_errs+=("$label ($phase): run directory still exists: $run_dir")
    fi
    pg_out="$(pgrep -af -- "$pg_pattern" 2>/dev/null || true)"
    if [ -n "$pg_out" ]; then
      verify_errs+=("$label ($phase): process still references run dir: $pg_out")
    fi
    if ! proc_out="$(find_procs_referencing "$proc_needle" 2>&1)"; then
      verify_errs+=("$label ($phase): /proc scan failed: $proc_out")
    elif [ -n "$proc_out" ]; then
      while IFS= read -r proc_line; do
        [ -n "$proc_line" ] && verify_errs+=("$label ($phase): process references run dir in /proc: $proc_line")
      done <<< "$proc_out"
    fi
  done
}

run_signal_subcase() {
  local sig="$1" expected_rc="$2" gdir="$3" err_var="$4"
  local -n sig_errs="$err_var"
  local label="6-$sig"
  local started_file="$SCRATCH/started-$sig.pid"
  local out_file="$SCRATCH/out-$sig.log"
  mkdir -p "$gdir"

  # Enable job control for the launch so SIGINT is not ignored in the background job.
  set -m
  env -u SWARM_BOARD_NODE \
    -u SWARM_BOARD_NODE_TEST_MEMORY_MB \
    SWARM_BOARD_GATE_TMP="$gdir" \
    SWARM_BOARD_BASE="$REPO_BASE" \
    PROBE_SLEEP_SECONDS=15 \
    PROBE_STARTED_FILE="$started_file" \
    "$REPO/scripts/check.sh" --fast >"$out_file" 2>&1 &
  local gate_pid=$!
  set +m
  ACTIVE_PGIDS+=("$gate_pid")

  # Wait until both run.* exists in gdir and the probe child has started.
  local run_dir="" probe_pid="" waited=0
  while [ "$waited" -lt 300 ]; do
    if [ -z "$run_dir" ]; then
      local matches=("$gdir"/run.*)
      if [ -e "${matches[0]}" ]; then
        run_dir="${matches[0]}"
      fi
    fi
    if [ -s "$started_file" ]; then
      probe_pid="$(head -1 "$started_file" 2>/dev/null || true)"
    fi
    if [ -n "$run_dir" ] && [ -n "$probe_pid" ]; then
      break
    fi
    if ! pid_running "$gate_pid"; then
      break
    fi
    sleep 0.1
    waited=$((waited + 1))
  done

  if [ -z "$run_dir" ] || ! pid_running "$gate_pid"; then
    sig_errs+=("$label: gate exited before SIG$sig could be delivered (run_dir='$run_dir', probe_pid='$probe_pid')")
    kill -KILL -- "-$gate_pid" 2>/dev/null || true
    wait "$gate_pid" 2>/dev/null || true
    return
  fi

  kill "-$sig" "$gate_pid" 2>/dev/null || true

  local wait_exit=0 timed_out=0
  while [ "$wait_exit" -lt 250 ]; do
    if ! pid_running "$gate_pid"; then
      break
    fi
    sleep 0.1
    wait_exit=$((wait_exit + 1))
  done
  local rc=0
  if pid_running "$gate_pid"; then
    timed_out=1
    sig_errs+=("$label: gate did not exit within 25s after SIG$sig")
  else
    wait "$gate_pid" || rc=$?
  fi

  if [ "$timed_out" -eq 0 ] && [ "$rc" -ne "$expected_rc" ]; then
    sig_errs+=("$label: expected exit $expected_rc, got $rc")
  fi
  local last_line=""
  if [ -r "$out_file" ]; then
    last_line="$(tail -1 "$out_file")"
  fi
  if [ "$last_line" != "GATE FAILED" ]; then
    sig_errs+=("$label: expected last line 'GATE FAILED', got '$last_line'")
  fi
  if [ -n "$probe_pid" ] && pid_running "$probe_pid"; then
    sig_errs+=("$label: child probe process $probe_pid still running after gate exit")
  fi

  verify_clean_gate_tmp "$label" "$gdir" "$run_dir" "$err_var"

  # Reap any leftovers (e.g., during RED on base) so no stray process survives the test.
  kill -KILL -- "-$gate_pid" 2>/dev/null || true
  [ -n "$probe_pid" ] && kill -KILL "$probe_pid" 2>/dev/null || true
  wait "$gate_pid" 2>/dev/null || true
}

# Case 6: Run-folder cleanup on failing run, INT, and TERM (immediately and 5s later).
case_6_cleanup() {
  local name="run-folder cleanup on failure, INT, and TERM"
  local errs=()

  # 6a: Failing run (minimal repo fails mypy).
  local gate_fail="$SCRATCH/gate-fail"
  local tmpdir_log="$SCRATCH/fail-tmpdir.log"
  mkdir -p "$gate_fail"
  : > "$tmpdir_log"

  local out_fail rc_fail=0
  out_fail="$(
    env -u SWARM_BOARD_NODE \
      -u SWARM_BOARD_NODE_TEST_MEMORY_MB \
      SWARM_BOARD_GATE_TMP="$gate_fail" \
      SWARM_BOARD_BASE="$REPO_BASE" \
      PROBE_TMPDIR_LOG="$tmpdir_log" \
      "$REPO/scripts/check.sh" --fast 2>&1
  )" || rc_fail=$?
  if [ "$rc_fail" -eq 0 ]; then
    errs+=("6a: expected non-zero exit on failing run")
  fi
  if [ "$(printf '%s\n' "$out_fail" | tail -1)" != "GATE FAILED" ]; then
    errs+=("6a: last line was not GATE FAILED")
  fi
  local seen_tmpdir="" run_dir_fail=""
  seen_tmpdir="$(head -1 "$tmpdir_log" 2>/dev/null || true)"
  case "$seen_tmpdir" in
    "$gate_fail"/run.*/tmp)
      run_dir_fail="$(run_dir_of "$gate_fail" "$seen_tmpdir")"
      ;;
    *)
      errs+=("6a: expected TMPDIR under $gate_fail/run.*/tmp, got '$seen_tmpdir'")
      ;;
  esac
  verify_clean_gate_tmp "6a" "$gate_fail" "$run_dir_fail" errs

  # 6b: INT signal cleanup.
  run_signal_subcase INT 130 "$SCRATCH/gate-int" errs

  # 6c: TERM signal cleanup.
  run_signal_subcase TERM 143 "$SCRATCH/gate-term" errs

  if [ "${#errs[@]}" -eq 0 ]; then
    record_ok "$name"
  else
    record_fail "$name" "${errs[@]}"
  fi
}

# Case 7: Full (non---fast) run cleans up its run folder with no lingering process.
case_7_full_cleanup() {
  local name="full (non---fast) run cleans up run folder with no detached process"
  local repo_full="$SCRATCH/repo-full"
  local gate_full="$SCRATCH/gate-full"
  local tmpdir_log="$SCRATCH/full-tmpdir.log"
  local errs=()

  mkdir -p "$repo_full/scripts" "$repo_full/desktop" "$repo_full/tests/desktop" \
    "$repo_full/tests/integration" "$gate_full"
  cp -p "$REPO_ROOT/scripts/check.sh" "$repo_full/scripts/check.sh"
  cp -p "$REPO_ROOT/scripts/gate-rules.sh" "$repo_full/scripts/gate-rules.sh"
  cp -p "$REPO_ROOT/scripts/unit_test_parts.py" "$repo_full/scripts/unit_test_parts.py"
  cp -p "$REPO_ROOT/scripts/check-plugin.sh" "$repo_full/scripts/check-plugin.sh"
  cp -p "$REPO_ROOT/tests/integration/plugin_check.py" "$repo_full/tests/integration/plugin_check.py"
  cp -p "$REPO_ROOT/pyproject.toml" "$repo_full/pyproject.toml"
  cp -p "$REPO/desktop/plugin.js" "$repo_full/desktop/plugin.js"
  cp -p "$REPO/tests/desktop/probe.test.mjs" "$repo_full/tests/desktop/probe.test.mjs"
  cp -p "$REPO/tests/__init__.py" "$repo_full/tests/__init__.py"
  cp -p "$REPO/tests/test_probe.py" "$repo_full/tests/test_probe.py"

  cat > "$repo_full/plugin.yaml" <<'EOF'
manifest_version: 2
name: probe-plugin
version: "0.1.0"
description: "Probe"
kind: standalone
platforms: [linux, macos]
requires_hermes: ">=1.0.0"
provides_tools: []
provides_hooks: []
provides_middleware: []
requires_env: []
python_dependencies: []
capabilities: []
EOF

  cat > "$repo_full/__init__.py" <<'EOF'
def register(_ctx: object) -> None:
    return None
EOF

  git -C "$repo_full" init -q
  git -C "$repo_full" config user.name "Gate Test"
  git -C "$repo_full" config user.email "gate-test@example.invalid"
  git -C "$repo_full" add scripts pyproject.toml desktop tests plugin.yaml __init__.py
  git -C "$repo_full" commit -q -m "init minimal full-gate probe repo"
  local repo_full_base
  repo_full_base="$(git -C "$repo_full" rev-parse HEAD)"

  : > "$tmpdir_log"

  local out_full=""
  out_full="$(
    env -u SWARM_BOARD_NODE \
      -u SWARM_BOARD_NODE_TEST_MEMORY_MB \
      SWARM_BOARD_GATE_TMP="$gate_full" \
      SWARM_BOARD_BASE="$repo_full_base" \
      PROBE_TMPDIR_LOG="$tmpdir_log" \
      "$repo_full/scripts/check.sh" 2>&1 || true
  )"

  local detail_line
  if ! printf '%s\n' "$out_full" | grep -Fxq 'ok    unit tests (hermes runtime)'; then
    errs+=("7: missing 'ok    unit tests (hermes runtime)'")
    while IFS= read -r detail_line; do
      [ -n "$detail_line" ] && errs+=("7: $detail_line")
    done < <(printf '%s\n' "$out_full" | grep -A 5 -F 'FAIL  unit tests (hermes runtime)' | head -6)
  fi
  if ! printf '%s\n' "$out_full" | grep -Fxq 'ok    plugin check (discovery, doctor, validate)'; then
    errs+=("7: missing 'ok    plugin check (discovery, doctor, validate)'")
    while IFS= read -r detail_line; do
      [ -n "$detail_line" ] && errs+=("7: $detail_line")
    done < <(printf '%s\n' "$out_full" | grep -A 10 -F 'FAIL  plugin check (discovery, doctor, validate)' | head -12)
  fi
  if printf '%s\n' "$out_full" | grep -Fq 'rm: cannot remove'; then
    while IFS= read -r detail_line; do
      [ -n "$detail_line" ] && errs+=("7: unexpected cleanup error: $detail_line")
    done < <(printf '%s\n' "$out_full" | grep -F 'rm: cannot remove' | head -5)
  fi

  local seen_tmpdir="" run_dir_full=""
  seen_tmpdir="$(head -1 "$tmpdir_log" 2>/dev/null || true)"
  case "$seen_tmpdir" in
    "$gate_full"/run.*/tmp)
      run_dir_full="$(run_dir_of "$gate_full" "$seen_tmpdir")"
      ;;
    *)
      errs+=("7: expected TMPDIR under $gate_full/run.*/tmp, got '$seen_tmpdir'")
      ;;
  esac

  verify_clean_gate_tmp "7" "$gate_full" "$run_dir_full" errs

  if [ "${#errs[@]}" -eq 0 ]; then
    record_ok "$name"
  else
    record_fail "$name" "${errs[@]}"
  fi
}

# Case 8: Setup and every step print indented timing lines right after exact ok/FAIL lines.
case_8_step_timings() {
  local name="step timing lines follow exact ok/FAIL lines"
  : > "$REPO/untracked"
  local out
  out="$(
    env -u SWARM_BOARD_NODE \
      -u SWARM_BOARD_NODE_TEST_MEMORY_MB \
      SWARM_BOARD_GATE_TMP="$SHARED_GATE_TMP" \
      SWARM_BOARD_BASE="$REPO_BASE" \
      "$REPO/scripts/check.sh" --fast 2>&1 || true
  )"
  local errs=()
  local check_out
  check_out="$(/usr/bin/python3 -I -B -c '
import re, sys

lines = sys.stdin.read().splitlines()
took_re = re.compile(r"^      took [0-9]+\.[0-9] s$")
dev_env_re = re.compile(r"^      dev env setup took [0-9]+\.[0-9] s$")
setup_re = re.compile(r"^      setup took [0-9]+\.[0-9] s$")
errs = []

try:
    repo_idx = lines.index("== Repo checks")
except ValueError:
    print("missing == Repo checks header")
    sys.exit(0)

try:
    first_step_idx = lines.index("ok    ruff check")
except ValueError:
    print("missing exact line: ok    ruff check")
    sys.exit(0)

header_slice = lines[repo_idx + 1 : first_step_idx]
provenance = [line for line in lines if line.startswith("      tree=")]
if len(provenance) != 1 or not re.fullmatch(r"      tree=dirty toolchain=[0-9a-f]{64}", provenance[0]):
    errs.append(f"expected one dirty provenance line for untracked file, got {provenance!r}")
if not any(dev_env_re.match(line) for line in header_slice):
    errs.append("missing dev env setup timing line before first step")
if not any(setup_re.match(line) for line in header_slice):
    errs.append("missing setup timing line before first step")

ok_steps = [
    "ruff check",
    "ruff format --check",
    "unit tests (python3)",
    "unit tests (hermes runtime)",
    "node --check desktop/*.js",
    "node --test tests/desktop",
]
for step_name in ok_steps:
    exact = f"ok    {step_name}"
    if exact not in lines:
        errs.append(f"missing exact line: {exact}")
        continue
    idx = lines.index(exact)
    nxt = lines[idx + 1] if idx + 1 < len(lines) else ""
    if not took_re.match(nxt):
        errs.append(f"expected timing line after {exact!r}, got {nxt!r}")

fail_indices = [
    i for i, line in enumerate(lines)
    if re.match(r"^FAIL  mypy --strict \(rc=[0-9]+\)$", line)
]
if not fail_indices:
    errs.append("missing FAIL  mypy --strict (rc=N) line")
else:
    idx = fail_indices[0]
    nxt = lines[idx + 1] if idx + 1 < len(lines) else ""
    if not took_re.match(nxt):
        errs.append(f"expected timing line after {lines[idx]!r}, got {nxt!r}")

for err in errs:
    print(err)
' <<< "$out" 2>&1)" || errs+=("timing verifier failed (rc=$?)")

  local line
  while IFS= read -r line; do
    [ -n "$line" ] && errs+=("$line")
  done <<< "$check_out"

  if [ "${#errs[@]}" -eq 0 ]; then
    record_ok "$name"
  else
    record_fail "$name" "${errs[@]}"
  fi
}

# Case 9: even on a cold cache, provenance reads the install, not the caller's profile.
case_9_offline_provenance() {
  local name="cold provenance stays offline and inside the gate"
  local caller="$SCRATCH/cold-caller" bin="$SCRATCH/cold-bin" gate="$SCRATCH/cold-gate"
  local install="$SCRATCH/cold-install" errs=() out first stamp tool
  mkdir -p "$caller/.hermes" "$bin" "$gate" "$install" || fail_env "cold probe setup"
  for tool in python ruff mypy; do ln -s /bin/true "$bin/$tool"; done
  cat > "$bin/hermes" <<'EOF'
#!/bin/sh
case "$1" in
  pm) echo "${0%/*}/python" ;;
  --version) echo 'TRIPWIRE: version can check for updates' >&2; exit 97 ;;
  *) exit 1 ;;
esac
EOF
  chmod +x "$bin/hermes"
  for stamp in first second missing; do
    if [ "$stamp" = missing ]; then
      rm "$install/install-stamp.json"
    else
      printf '{"displayVersion":"1.2.3","commit":"%s"}\n' "$stamp" > "$install/install-stamp.json"
    fi
    out="$(env HOME="$caller" HERMES_HOME="$caller/.hermes" PATH="$bin:$PATH" \
      HERMES_INSTALL_DIR="$install" SWARM_BOARD_GATE_TMP="$gate" SWARM_BOARD_BASE="$REPO_BASE" \
      "$REPO/scripts/check.sh" --fast 2>&1 || true)"
    if grep -Fq 'TRIPWIRE: version' <<< "$out"; then
      errs+=("provenance launched hermes --version on a cold cache")
      break
    fi
    if [ "$stamp" = missing ]; then
      grep -Fxq 'FAIL  gate provenance' <<< "$out" || errs+=("missing stamp did not fail setup")
      if grep -q '^      tree=' <<< "$out"; then errs+=("missing stamp yielded a fingerprint"); fi
    else
      local identity
      identity="$(grep -E '^      tree=.* toolchain=[0-9a-f]{64}$' <<< "$out")"
      [ -n "$identity" ] || errs+=("missing provenance for $stamp stamp")
      if [ "$stamp" = first ]; then
        first="$identity"
      elif [ "$first" = "$identity" ]; then
        errs+=("stamp change did not alter fingerprint")
      fi
    fi
  done
  [ -z "$(ls -A "$caller/.hermes")" ] || errs+=("caller profile changed")
  if [ "${#errs[@]}" -eq 0 ]; then
    record_ok "$name"
  else
    record_fail "$name" "${errs[@]}"
  fi
}

# Case 10: a scenario never runs unlocked. Uses its own lock file and no gate step.
case_10_lock_required() {
  local name="a failing or missing flock stops the scenario"
  local bin="$SCRATCH/flock-bin" ran="$SCRATCH/flock-ran" errs=() kind out rc
  mkdir -p "$bin/failing" "$bin/missing"
  printf '#!/bin/sh\nexit 1\n' > "$bin/failing/flock"
  chmod +x "$bin/failing/flock"
  for kind in failing missing; do
    rc=0
    out="$(
      GATE_LOCK="$SCRATCH/flock.lock"
      PATH="$bin/$kind"
      run_with_gate_lock eval ': > "$ran"' 2>&1
    )" || rc=$?
    [ "$rc" -ne 0 ] || errs+=("$kind flock: expected non-zero exit")
    [ ! -e "$ran" ] || errs+=("$kind flock: the scenario ran without the lock")
    [[ "$out" == *"FAIL  cannot take gate lock"* ]] || errs+=("$kind flock: missing setup failure, got '$out'")
    rm -f "$ran"
  done
  (GATE_LOCK="$SCRATCH/flock.lock"; run_with_gate_lock eval ': > "$ran"') || errs+=("working flock: scenario failed")
  [ -e "$ran" ] || errs+=("working flock: the scenario did not run")
  if [ "${#errs[@]}" -eq 0 ]; then
    record_ok "$name"
  else
    record_fail "$name" "${errs[@]}"
  fi
}

run_with_gate_lock case_1_lc_all_c
run_with_gate_lock case_2_relative_overrides
run_with_gate_lock case_3_node_discovery
run_with_gate_lock case_4_memory_cap
run_with_gate_lock case_5_hermes_runtime
run_with_gate_lock case_6_cleanup
run_with_gate_lock case_7_full_cleanup
run_with_gate_lock case_8_step_timings
run_with_gate_lock case_9_offline_provenance
case_10_lock_required

printf '%d passed, %d failed\n' "$passed" "$failed"
[ "$failed" -eq 0 ]
