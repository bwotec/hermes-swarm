#!/usr/bin/env bash
# Pre-PR gate for Swarm Board.
#
# Blocks:
#   1. Repo checks      ruff check, ruff format --check, mypy --strict,
#                       unit tests (system Python + Hermes runtime; fails on 0 tests),
#                       node --check desktop/*.js + node --test tests/desktop (fails on 0 tests),
#                       hermes plugins doctor --ci + hermes plugins validate in a /var/tmp home
#   2. AGENTS.md rules  checked on the diff against the base branch
#   3. Files changed    what the PR will contain
#
# Every step prints ok/FAIL; any step that cannot run counts as a failure.
# The slow steps run side by side and print in a fixed order.
# Usage: scripts/check.sh            (all blocks)
#        scripts/check.sh --fast     (skip hermes plugins doctor/validate)
# Env:   SWARM_BOARD_BASE=<ref>      base ref to diff against (default: merge-base with origin/main)
#        SWARM_BOARD_GATE_JOBS=<n>   use fewer CPUs than this process may use (1: one check at a time)
set -u
CALLER_PWD="$PWD"
cd "$(dirname "$0")/.."
# shellcheck source=scripts/gate-rules.sh
source scripts/gate-rules.sh

now_ms() {
  if [ -n "${EPOCHREALTIME:-}" ]; then
    local digits="${EPOCHREALTIME//[!0-9]/}"
    printf '%s' "$(( 10#$digits / 1000 ))"
  else
    printf '%s' "$(( $(date +%s%N) / 1000000 ))"
  fi
}
started_ms="$(now_ms)"
format_ms() {
  local ms="$1"
  [ "$ms" -lt 0 ] && ms=0
  printf '%d.%d s' "$(( ms / 1000 ))" "$(( (ms % 1000) / 100 ))"
}
elapsed_line() {
  printf 'total %s\n' "$(format_ms "$(( $(now_ms) - started_ms ))")"
}

fail_setup() {
  echo "FAIL  $1"
  elapsed_line
  echo "GATE FAILED"
  exit 1
}

FAST=0
for arg in "$@"; do
  case "$arg" in
    --fast) FAST=1 ;;
    -h|--help) sed -n '2,17p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) fail_setup "unknown option: $arg" ;;
  esac
done

if ! validate_positive_int "${SWARM_BOARD_NODE_TEST_MEMORY_MB:-}"; then
  fail_setup "invalid SWARM_BOARD_NODE_TEST_MEMORY_MB: ${SWARM_BOARD_NODE_TEST_MEMORY_MB}"
fi
if ! validate_positive_int "${SWARM_BOARD_GATE_JOBS:-}"; then
  fail_setup "invalid SWARM_BOARD_GATE_JOBS: ${SWARM_BOARD_GATE_JOBS}"
fi
JOBS="$(/usr/bin/python3 -I -c 'import os, sys
cpus = len(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else os.cpu_count() or 1
print(min(cpus, int(sys.argv[1] or cpus)))' "${SWARM_BOARD_GATE_JOBS:-}")" || fail_setup "number of CPUs"
if [ -n "${SWARM_BOARD_NODE:-}" ]; then
  NODE_BIN="$(resolve_node_bin "$CALLER_PWD" "$SWARM_BOARD_NODE")" \
    || fail_setup "node not executable: $SWARM_BOARD_NODE"
else
  NODE_BIN="$(resolve_node_bin "$CALLER_PWD")" \
    || fail_setup "node not found (set SWARM_BOARD_NODE)"
fi
if [ -n "${SWARM_BOARD_DESKTOP_DIR:-}" ]; then
  export SWARM_BOARD_DESKTOP_DIR="$(resolve_caller_path "$CALLER_PWD" "$SWARM_BOARD_DESKTOP_DIR")"
fi
if [ -n "${SWARM_BOARD_DESKTOP_NODE_MODULES:-}" ]; then
  export SWARM_BOARD_DESKTOP_NODE_MODULES="$(resolve_caller_path "$CALLER_PWD" "$SWARM_BOARD_DESKTOP_NODE_MODULES")"
fi

dev_env_started_ms="$(now_ms)"
DEV_ENV="${SWARM_BOARD_DEV_ENV:-swarm-board-dev}"
DEV_PY="$(cd /var/tmp && hermes pm environment "$DEV_ENV" --requirement 'ruff>=0.8,<1' --requirement 'mypy>=1.13,<2' 2>/dev/null | tail -1)"
dev_env_ms=$(( $(now_ms) - dev_env_started_ms ))
GATE_TMP="${SWARM_BOARD_GATE_TMP:-/var/tmp/swarm-board-gate}"
while [ "${GATE_TMP%/}" != "$GATE_TMP" ]; do GATE_TMP="${GATE_TMP%/}"; done
case "$GATE_TMP" in
  ""|"$HOME"/.hermes*) fail_setup "gate temp directory setup" ;;
esac
if ! mkdir -p "$GATE_TMP" 2>/dev/null || ! GATE_TMP="$(cd "$GATE_TMP" && pwd -P)"; then
  fail_setup "gate temp directory setup"
fi
case "$GATE_TMP" in
  /|"$HOME"/.hermes*) fail_setup "gate temp directory setup" ;;
esac
export RUFF_CACHE_DIR="$GATE_TMP/ruff-cache"
export MYPY_CACHE_DIR="$GATE_TMP/mypy-cache"
export PYTHONPYCACHEPREFIX="$GATE_TMP/pycache"

failed=0
LAST_OUT=""
run_tmp=""
declare -A step_pids=()
handling_signal=0

pid_alive() {
  local pid="$1" stat_line state
  [ -r "/proc/$pid/stat" ] || return 1
  { stat_line="$(< "/proc/$pid/stat")"; } 2>/dev/null || return 1
  state="${stat_line##*) }"
  state="${state%% *}"
  [ "$state" != "Z" ] && [ "$state" != "X" ]
}

collect_descendants() {
  local pid="$1" child
  for child in $(pgrep -P "$pid" 2>/dev/null || true); do
    collect_descendants "$child"
    printf '%s\n' "$child"
  done
}

terminate_steps() {
  local pids=("$@") desc=() p waited=0 alive=1
  [ "${#pids[@]}" -gt 0 ] || return 0
  mapfile -t desc < <(for p in "${pids[@]}"; do collect_descendants "$p"; done)
  kill -TERM "${pids[@]}" ${desc[@]+"${desc[@]}"} 2>/dev/null || true
  while [ "$alive" -eq 1 ] && [ "$waited" -lt 50 ]; do
    alive=0
    for p in "${pids[@]}" ${desc[@]+"${desc[@]}"}; do
      if pid_alive "$p"; then
        alive=1
        sleep 0.1
        break
      fi
    done
    waited=$((waited + 1))
  done
  mapfile -t -O "${#desc[@]}" desc < <(for p in "${pids[@]}"; do collect_descendants "$p"; done)
  kill -KILL "${pids[@]}" ${desc[@]+"${desc[@]}"} 2>/dev/null || true
  wait "${pids[@]}" 2>/dev/null || true
}

cleanup_run_tmp() {
  if [ -n "$run_tmp" ]; then
    case "$run_tmp" in
      "$GATE_TMP"/?*)
        chmod -R u+w "$run_tmp" 2>/dev/null || true
        rm -rf "$run_tmp"
        ;;
    esac
    run_tmp=""
  fi
}

handle_signal() {
  local sig="$1"
  [ "$handling_signal" -eq 0 ] || return 0
  handling_signal=1
  trap '' INT TERM HUP
  terminate_steps ${step_pids[@]+"${step_pids[@]}"}
  step_pids=()
  cleanup_run_tmp
  elapsed_line
  echo "GATE FAILED"
  exit "$((128 + sig))"
}

# Setup can fail while steps run, so every exit ends them before the folder goes.
trap 'terminate_steps ${step_pids[@]+"${step_pids[@]}"}; cleanup_run_tmp' EXIT
trap 'handle_signal 1' HUP
trap 'handle_signal 2' INT
trap 'handle_signal 15' TERM

# start <name> <command>...: run a step in the background, when fewer than JOBS steps run.
# The step has a folder of its own with its output, its time and its TMPDIR.
start() {
  local name="$1" running pid; shift
  local dir="$run_tmp/${name//[^a-z0-9]/-}"
  while :; do
    running=0
    for pid in ${step_pids[@]+"${step_pids[@]}"}; do
      if pid_alive "$pid"; then running=$((running + 1)); fi
    done
    [ "$running" -ge "$JOBS" ] || break
    sleep 0.05
  done
  mkdir -p "$dir/tmp" || fail_setup "step directory setup"
  (
    step_started_ms="$(now_ms)"
    rc=0
    TMPDIR="$dir/tmp" "$@" >"$dir/out" 2>&1 || rc=$?
    printf '%s' "$(( $(now_ms) - step_started_ms ))" > "$dir/ms"
    exit "$rc"
  ) &
  step_pids[$name]=$!
}

# finish <name>: wait for a started step and print its result.
finish() {
  local name="$1" rc=0
  local dir="$run_tmp/${name//[^a-z0-9]/-}"
  wait "${step_pids[$name]}" || rc=$?
  unset "step_pids[$name]"
  LAST_OUT="$(cat "$dir/out" 2>/dev/null || true)"
  if [ "$rc" -eq 0 ]; then
    echo "ok    $name"
  else
    echo "FAIL  $name (rc=$rc)"
    failed=1
  fi
  printf '      took %s\n' "$(format_ms "$(cat "$dir/ms" 2>/dev/null || echo 0)")"
  if [ "$rc" -ne 0 ]; then
    printf '%s\n' "$LAST_OUT" | tail -40 | sed 's/^/      /'
  fi
}

step() {
  start "$@"
  finish "$1"
}

rule() {
  if [ -z "$2" ]; then
    echo "ok    $1"
  else
    echo "FAIL  $1"
    printf '%s\n' "$2" | sed 's/^/      /'
    failed=1
  fi
}

echo "== Repo checks"
if [ ! -x "$DEV_PY" ]; then
  fail_setup "dev environment ($DEV_ENV) could not be prepared"
fi

setup_started_ms="$(now_ms)"
if ! run_tmp="$(mktemp -d "$GATE_TMP/run.XXXXXX" 2>/dev/null)" || [ -z "$run_tmp" ] || [ ! -d "$run_tmp" ]; then
  run_tmp=""
  fail_setup "run directory setup"
fi
case "$run_tmp" in
  "$GATE_TMP"/?*) ;;
  *) run_tmp=""; fail_setup "run directory setup" ;;
esac
mkdir -p "$run_tmp/tmp" "$run_tmp/hermes-home" "$run_tmp/python3-home" || fail_setup "run directory setup"
seed_isolated_hermes_home "$run_tmp/hermes-home" || fail_setup "run directory setup"
seed_isolated_hermes_home "$run_tmp/python3-home" || fail_setup "run directory setup"
export TMPDIR="$run_tmp/tmp"
setup_ms=$(( $(now_ms) - setup_started_ms ))
printf '      dev env setup took %s\n' "$(format_ms "$dev_env_ms")"
printf '      setup took %s\n' "$(format_ms "$setup_ms")"

DEV_BIN="$(dirname "$DEV_PY")"
/usr/bin/python3 -I -B - "$NODE_BIN" "$DEV_BIN" <<'PY' || fail_setup "gate provenance"
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys


def output(*argv):
    return subprocess.check_output(argv).rstrip(b"\n")


tree = "dirty"
if not output("git", "status", "--porcelain", "--untracked-files=normal"):
    tree = output("git", "rev-parse", "HEAD^{tree}").decode("ascii")

node, dev_bin = sys.argv[1], Path(sys.argv[2])
desktop = Path(os.environ.get("SWARM_BOARD_DESKTOP_DIR") or "/usr/local/lib/hermes-agent/apps/desktop")
# `hermes --version` also checks for updates and writes a profile cache.
install = Path(os.environ.get("HERMES_INSTALL_DIR") or "/usr/local/lib/hermes-agent").resolve()
stamp = (install / "install-stamp.json").read_bytes()
version = json.loads(stamp)["displayVersion"]
if not isinstance(version, str) or not version.strip():
    raise ValueError("invalid Hermes displayVersion")
hermes = version.encode()
stamp_hash = hashlib.sha256(stamp).hexdigest().encode()

inputs = [
    output(sys.executable, "--version"), hermes, stamp_hash, output(node, "--version"),
    os.fsencode(desktop.resolve()), output(dev_bin / "ruff", "--version"), output(dev_bin / "mypy", "--version"),
]
fingerprint = hashlib.sha256(b"\0".join(inputs)).hexdigest()
print(f"      tree={tree} toolchain={fingerprint}")
PY
step "ruff check" "$DEV_BIN/ruff" check .
step "ruff format --check" "$DEV_BIN/ruff" format --check .
tripwire="$run_tmp/tripwire"
tripwire_log="$run_tmp/tripwire.log"
mkdir -p "$tripwire" || fail_setup "tripwire directory setup"
for tool in gh ssh curl; do
  {
    printf '%s\n' '#!/bin/sh' \
      'message="TRIPWIRE ${0##*/}: network command forbidden during unit tests"' \
      'printf "%s\n" "$message" >&2' \
      'printf "%s\n" "$message" >> "$SWARM_BOARD_TRIPWIRE_LOG"' \
      'exit 97' > "$tripwire/$tool" && chmod +x "$tripwire/$tool"
  } 2>/dev/null || fail_setup "tripwire directory setup"
done
: > "$tripwire_log" || fail_setup "tripwire log setup"

node_check_desktop() {
  local files=(desktop/*.js) file
  [ -e "${files[0]}" ] || { echo "no desktop/*.js to check"; return 1; }
  for file in "${files[@]}"; do
    "$NODE_BIN" --check "$file" || return 1
  done
}
node_test_env=(-u HERMES_HOME "PATH=$tripwire:$PATH" "SWARM_BOARD_TRIPWIRE_LOG=$tripwire_log")
if [ -n "${SWARM_BOARD_NODE_TEST_MEMORY_MB:-}" ]; then
  node_test_env+=("NODE_OPTIONS=${NODE_OPTIONS:+${NODE_OPTIONS} }--max-old-space-size=${SWARM_BOARD_NODE_TEST_MEMORY_MB}")
fi

# The Desktop tests are most of the work, so they get all CPUs but one, as node --test does by itself.
# A quarter of the CPUs for each Python ends both before them. That is more processes than CPUs for a
# while; a lower priority for the Desktop tests would put them behind all other work of a busy host.
start "node --test tests/desktop" env "${node_test_env[@]}" \
  "$NODE_BIN" --test --test-concurrency="$(( JOBS > 1 ? JOBS - 1 : 1 ))" --test-reporter=spec --test-timeout=60000 \
  tests/desktop/*.test.mjs
# start_unit_tests <step name> <Hermes home> <python command>...
start_unit_tests() {
  local name="$1" home="$2"; shift 2
  start "$name" env HERMES_HOME="$home" PATH="$tripwire:$PATH" SWARM_BOARD_TRIPWIRE_LOG="$tripwire_log" \
    SWARM_BOARD_TEST_PARTS_AT_ONCE="$(( JOBS > 4 ? JOBS / 4 : 1 ))" SWARM_BOARD_TEST_FOLDER="$home-parts" \
    "$@" unittest discover -s scripts -p unit_test_parts.py
}
start_unit_tests "unit tests (hermes runtime)" "$run_tmp/hermes-home" hermes --run-module
start_unit_tests "unit tests (python3)" "$run_tmp/python3-home" /usr/bin/python3 -I -m
start "mypy --strict" "$DEV_BIN/mypy"
start "node --check desktop/*.js" node_check_desktop

# finish_tests <step name> <function that reads the count> <words after the count> <name in the 0 tests line>
finish_tests() {
  local name="$1" counter="$2" words="$3" label="$4" count
  finish "$name"
  count="$(printf '%s\n' "$LAST_OUT" | "$counter")"
  if [ -z "$count" ] || [ "$count" -eq 0 ]; then
    echo "FAIL  $label ran 0 tests"
    failed=1
  else
    echo "      $count $words"
  fi
}
finish "mypy --strict"
finish_tests "unit tests (python3)" unit_test_count "tests" "unit tests"
finish_tests "unit tests (hermes runtime)" unit_test_count "tests" "unit tests (hermes runtime)"
# The plugin check uses the Hermes home of the step above, because a new one costs 23 s and the network.
# So it starts only now, when no other step uses that home.
if [ "$FAST" -eq 0 ]; then
  start "plugin check (discovery, doctor, validate)" env SWARM_BOARD_CHECK_HOME="$run_tmp/hermes-home" \
    scripts/check-plugin.sh
fi
finish "node --check desktop/*.js"
finish_tests "node --test tests/desktop" desktop_test_count "desktop tests" "desktop tests"

if [ ! -r "$tripwire_log" ]; then
  echo "FAIL  unit tests do not reach network commands (tripwire log missing)"
  failed=1
else
  rule "unit tests do not reach network commands" "$(< "$tripwire_log")"
fi

if [ "$FAST" -eq 0 ]; then
  finish "plugin check (discovery, doctor, validate)"
  plugin_warns="$(printf '%s\n' "$LAST_OUT" | grep -E '^warn  ' || true)"
  if [ -n "$plugin_warns" ]; then
    printf '%s\n' "$plugin_warns" | sed 's/^/      /'
  fi
fi

echo "== AGENTS.md rules"
base="${SWARM_BOARD_BASE:-$(git merge-base HEAD origin/main 2>/dev/null || true)}"
changed=""
all_files=0
run_diff_rules=0
if [ -z "$base" ]; then
  if ! git rev-parse --verify origin/main >/dev/null 2>&1; then
    echo "ok    no origin/main yet (checking tracked and untracked files)"
    changed="$( { git ls-files; git ls-files --others --exclude-standard; } | sort -u )"
    all_files=1
    run_diff_rules=1
  else
    echo "FAIL  no base to diff against (fetch origin or set SWARM_BOARD_BASE)"
    failed=1
  fi
elif ! verify_diff_base "$base"; then
  echo "FAIL  base '$base' does not resolve"
  base=""
  failed=1
else
  changed="$( { git diff --name-only "$base"; git ls-files --others --exclude-standard; } | sort -u )"
  run_diff_rules=1
fi

if [ "$run_diff_rules" -eq 1 ]; then
  rule "TDD: plugin code changes come with test changes" \
    "$(printf '%s\n' "$changed" | tdd_violations)"
  rule "no secrets or local databases in the change" \
    "$(printf '%s\n' "$changed" | secret_paths)"
  rule "plugin code and desktop/plugin.js do not hard-code the real Hermes home" \
    "$(added_lines "$base" "$all_files" swarm_board __init__.py desktop/plugin.js | grep -E '/root/\.hermes|~/\.hermes' || true)"
  rule "unit tests do not call gh, ssh or curl" \
    "$(added_lines "$base" "$all_files" tests | grep -E "(subprocess|os\.system).*['\"](gh|ssh|curl)['\" ]" || true)"
  rule "behavior-only: no Antigravity sidecar_sdk imports or assets in plugin code, desktop/plugin.js, or skills" \
    "$(added_lines "$base" "$all_files" swarm_board __init__.py desktop/plugin.js skills | grep -iE 'sidecar_sdk|antigravity' || true)"
fi

echo "== Files changed${base:+ since ${base:0:7}}"
if [ -n "$changed" ]; then
  printf '%s\n' "$changed" | sed 's/^/      /'
else
  echo "      (none)"
fi

if [ "$failed" -ne 0 ]; then
  elapsed_line
  echo "GATE FAILED"
  exit 1
fi
elapsed_line
echo "GATE OK"
