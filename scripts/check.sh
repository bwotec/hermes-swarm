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
# Usage: scripts/check.sh            (all blocks)
#        scripts/check.sh --fast     (skip hermes plugins doctor/validate)
# Env:   SWARM_BOARD_BASE=<ref>      base ref to diff against (default: merge-base with origin/main)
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
elapsed_line() {
  local ms=$(( $(now_ms) - started_ms ))
  printf 'total %d.%d s\n' "$(( ms / 1000 ))" "$(( (ms % 1000) / 100 ))"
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
    -h|--help) sed -n '2,15p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) fail_setup "unknown option: $arg" ;;
  esac
done

if ! validate_node_memory_mb "${SWARM_BOARD_NODE_TEST_MEMORY_MB:-}"; then
  fail_setup "invalid SWARM_BOARD_NODE_TEST_MEMORY_MB: ${SWARM_BOARD_NODE_TEST_MEMORY_MB}"
fi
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

DEV_ENV="${SWARM_BOARD_DEV_ENV:-swarm-board-dev}"
DEV_PY="$(cd /var/tmp && hermes pm environment "$DEV_ENV" --requirement 'ruff>=0.8,<1' --requirement 'mypy>=1.13,<2' 2>/dev/null | tail -1)"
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
step_pid=""
handling_signal=0

pid_alive() {
  local pid="$1" stat_line state
  [ -r "/proc/$pid/stat" ] || return 1
  stat_line="$(< "/proc/$pid/stat")" || return 1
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

terminate_step_tree() {
  local pid="$1"
  [ -n "$pid" ] || return 0
  local desc="" p waited=0
  desc="$(collect_descendants "$pid")"
  kill -TERM "$pid" 2>/dev/null || true
  for p in $desc; do
    kill -TERM "$p" 2>/dev/null || true
  done
  while [ "$waited" -lt 50 ]; do
    local alive=0
    if pid_alive "$pid"; then
      alive=1
    else
      for p in $desc; do
        if pid_alive "$p"; then
          alive=1
          break
        fi
      done
    fi
    [ "$alive" -eq 0 ] && break
    sleep 0.1
    waited=$((waited + 1))
  done
  desc="$(collect_descendants "$pid") $desc"
  for p in $desc; do
    kill -KILL "$p" 2>/dev/null || true
  done
  kill -KILL "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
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
  trap - INT TERM HUP
  if [ -n "$step_pid" ]; then
    terminate_step_tree "$step_pid"
    step_pid=""
  fi
  cleanup_run_tmp
  elapsed_line
  echo "GATE FAILED"
  exit "$((128 + sig))"
}

trap cleanup_run_tmp EXIT
trap 'handle_signal 1' HUP
trap 'handle_signal 2' INT
trap 'handle_signal 15' TERM

step() {
  local name="$1"; shift
  local step_out="$run_tmp/step.out"
  local out rc=0
  "$@" >"$step_out" 2>&1 &
  step_pid=$!
  wait "$step_pid" || rc=$?
  step_pid=""
  out="$(cat "$step_out" 2>/dev/null || true)"
  rm -f "$step_out"
  if [ "$rc" -eq 0 ]; then
    echo "ok    $name"
  else
    echo "FAIL  $name (rc=$rc)"
    printf '%s\n' "$out" | tail -40 | sed 's/^/      /'
    failed=1
  fi
  LAST_OUT="$out"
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

if ! run_tmp="$(mktemp -d "$GATE_TMP/run.XXXXXX" 2>/dev/null)" || [ -z "$run_tmp" ] || [ ! -d "$run_tmp" ]; then
  run_tmp=""
  fail_setup "run directory setup"
fi
case "$run_tmp" in
  "$GATE_TMP"/?*) ;;
  *) run_tmp=""; fail_setup "run directory setup" ;;
esac
mkdir -p "$run_tmp/tmp" "$run_tmp/hermes-home" || fail_setup "run directory setup"
seed_isolated_hermes_home "$run_tmp/hermes-home" || fail_setup "run directory setup"
export TMPDIR="$run_tmp/tmp"

DEV_BIN="$(dirname "$DEV_PY")"
step "ruff check" "$DEV_BIN/ruff" check .
step "ruff format --check" "$DEV_BIN/ruff" format --check .
step "mypy --strict" "$DEV_BIN/mypy"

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

step "unit tests (python3)" env PATH="$tripwire:$PATH" SWARM_BOARD_TRIPWIRE_LOG="$tripwire_log" \
  /usr/bin/python3 -I -m unittest discover -s tests -t . -v
count="$(printf '%s\n' "$LAST_OUT" | sed -n 's/^Ran \([0-9]*\) tests\?.*/\1/p' | tail -1)"
if [ -z "$count" ] || [ "$count" -eq 0 ]; then
  echo "FAIL  unit tests ran 0 tests"
  failed=1
else
  echo "      $count tests"
fi

step "unit tests (hermes runtime)" env HERMES_HOME="$run_tmp/hermes-home" PATH="$tripwire:$PATH" SWARM_BOARD_TRIPWIRE_LOG="$tripwire_log" \
  hermes --run-module unittest discover -s tests -t . -v
count="$(printf '%s\n' "$LAST_OUT" | sed -n 's/^Ran \([0-9]*\) tests\?.*/\1/p' | tail -1)"
if [ -z "$count" ] || [ "$count" -eq 0 ]; then
  echo "FAIL  unit tests (hermes runtime) ran 0 tests"
  failed=1
else
  echo "      $count tests"
fi

node_check_desktop() {
  local files=(desktop/*.js) file
  [ -e "${files[0]}" ] || { echo "no desktop/*.js to check"; return 1; }
  for file in "${files[@]}"; do
    "$NODE_BIN" --check "$file" || return 1
  done
}
step "node --check desktop/*.js" node_check_desktop
node_test_env=(-u HERMES_HOME "PATH=$tripwire:$PATH" "SWARM_BOARD_TRIPWIRE_LOG=$tripwire_log")
if [ -n "${SWARM_BOARD_NODE_TEST_MEMORY_MB:-}" ]; then
  node_test_env+=("NODE_OPTIONS=${NODE_OPTIONS:+${NODE_OPTIONS} }--max-old-space-size=${SWARM_BOARD_NODE_TEST_MEMORY_MB}")
fi
step "node --test tests/desktop" env "${node_test_env[@]}" \
  "$NODE_BIN" --test --test-reporter=spec --test-timeout=60000 tests/desktop/*.test.mjs
count="$(printf '%s\n' "$LAST_OUT" | desktop_test_count)"
if [ -z "$count" ] || [ "$count" -eq 0 ]; then
  echo "FAIL  desktop tests ran 0 tests"
  failed=1
else
  echo "      $count desktop tests"
fi

if [ ! -r "$tripwire_log" ]; then
  echo "FAIL  unit tests do not reach network commands (tripwire log missing)"
  failed=1
else
  rule "unit tests do not reach network commands" "$(< "$tripwire_log")"
fi

if [ "$FAST" -eq 0 ]; then
  step "plugin check (discovery, doctor, validate)" env SWARM_BOARD_CHECK_HOME="$run_tmp/hermes-home" \
    scripts/check-plugin.sh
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
