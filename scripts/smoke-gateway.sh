#!/usr/bin/env bash
# Isolated /var/tmp Hermes gateway integration suite for swarm-board.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd -P)"
REAL_HOME="$HOME"
REAL_CONFIG="$REAL_HOME/.hermes/config.yaml"
XDG_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
NODE_BIN="${SWARM_BOARD_NODE:-/usr/local/bin/node}"
DESKTOP_DIR="${SWARM_BOARD_DESKTOP_DIR:-/usr/local/lib/hermes-agent/apps/desktop}"
INT="$REPO/tests/integration"
TMP_ROOT=""  # this run's own mktemp child of SWARM_BOARD_SMOKE_TMP; empty until created
smoke_ok=0

die() { echo "FAIL  $1" >&2; exit 1; }
run_scoped() { local s="$1"; shift; XDG_RUNTIME_DIR="$XDG_DIR" timeout "$s" systemd-run --user --scope -q -p MemoryMax=3G -p MemorySwapMax=0 "$@"; }
run_clean() { local s="$1"; shift; run_scoped "$s" sh "$TMP_ROOT/clean" "$@"; }
gw() { local s="$1"; shift; run_clean "$s" "$SWARM_BOARD_HERMES_PY" -B "$INT/gateway.py" "$@"; }

on_exit() {
  local rc=$? cleanup_ok=1
  trap - EXIT INT TERM
  if [ -n "$TMP_ROOT" ] && [ -d "$TMP_ROOT" ]; then
    if [ -n "${SWARM_BOARD_SMOKE_OUT:-}" ] && [ -f "$TMP_ROOT/result.json" ]; then
      mkdir -p "$SWARM_BOARD_SMOKE_OUT"
      local dest="$SWARM_BOARD_SMOKE_OUT/result-$(date -u +%Y%m%dT%H%M%SZ).json"
      cp "$TMP_ROOT/result.json" "$dest"
      echo "result: $dest"
    fi
    if [ -n "${SWARM_BOARD_SMOKE_CAPTURE_OUT:-}" ] && [ -d "$TMP_ROOT/captures" ]; then
      if mkdir -p "$SWARM_BOARD_SMOKE_CAPTURE_OUT" && cp -R "$TMP_ROOT/captures/." "$SWARM_BOARD_SMOKE_CAPTURE_OUT/"; then
        echo "captures: $SWARM_BOARD_SMOKE_CAPTURE_OUT"
      else
        cleanup_ok=0
      fi
    fi
    if [ -x "${SWARM_BOARD_HERMES_PY:-}" ] && [ -n "${SWARM_BOARD_SMOKE_UNIT:-}" ]; then
      # 200 s: `systemctl stop` can block two TimeoutStopSec periods (90 s default) before the 30 s check.
      run_scoped 200 "$SWARM_BOARD_HERMES_PY" -B "$INT/gateway.py" \
        cleanup "$TMP_ROOT" "$SWARM_BOARD_SMOKE_UNIT" || cleanup_ok=0
    fi
  fi
  if [ "$smoke_ok" -eq 1 ] && [ "$rc" -eq 0 ] && [ "$cleanup_ok" -eq 1 ]; then
    echo "SMOKE OK"
    exit 0
  fi
  echo "SMOKE FAILED"
  exit 1
}
trap on_exit EXIT INT TERM

[ -n "${SWARM_BOARD_SMOKE_TMP:-}" ] || die "SWARM_BOARD_SMOKE_TMP is required"
[ -n "${SWARM_BOARD_SMOKE_PORT:-}" ] || die "SWARM_BOARD_SMOKE_PORT is required"
[ -n "${SWARM_BOARD_SMOKE_UNIT:-}" ] || die "SWARM_BOARD_SMOKE_UNIT is required"
[ -n "${SWARM_BOARD_HERMES_PY:-}" ] || die "SWARM_BOARD_HERMES_PY is required"
[ -x "$SWARM_BOARD_HERMES_PY" ] || die "SWARM_BOARD_HERMES_PY is not executable: $SWARM_BOARD_HERMES_PY"
[[ "$SWARM_BOARD_SMOKE_PORT" =~ ^[0-9]+$ ]] || die "SWARM_BOARD_SMOKE_PORT must be numeric"
if ss -ltn | grep -Eq "[:.]${SWARM_BOARD_SMOKE_PORT}[[:space:]]"; then
  die "SWARM_BOARD_SMOKE_PORT ${SWARM_BOARD_SMOKE_PORT} is already listening"
fi

# SWARM_BOARD_SMOKE_TMP is a parent folder that is never removed or emptied; this run works in its
# own mktemp child (run.XXXXXX), and the EXIT trap removes only that child.
raw_tmp="$SWARM_BOARD_SMOKE_TMP"
while [ "${raw_tmp%/}" != "$raw_tmp" ]; do raw_tmp="${raw_tmp%/}"; done
case "$raw_tmp" in ""|/|"$REAL_HOME"/.hermes*) die "SWARM_BOARD_SMOKE_TMP rejected: $SWARM_BOARD_SMOKE_TMP" ;; esac
mkdir -p "$raw_tmp"
parent="$(cd "$raw_tmp" && pwd -P)"
case "$parent" in /var/tmp/?*) ;; *) die "SWARM_BOARD_SMOKE_TMP must resolve under /var/tmp/" ;; esac
case "$parent" in "$REAL_HOME"/.hermes*) die "SWARM_BOARD_SMOKE_TMP inside ~/.hermes" ;; esac
TMP_ROOT="$(mktemp -d "$parent/run.XXXXXX")"
echo "run root: $TMP_ROOT"

CHROMIUM="${SWARM_BOARD_CHROMIUM:-}"
if [ -z "$CHROMIUM" ] && [ -n "${PLAYWRIGHT_BROWSERS_PATH:-}" ]; then
  CHROMIUM="$(find "$PLAYWRIGHT_BROWSERS_PATH" -maxdepth 3 -path '*/chromium-*/chrome-linux64/chrome' -type f 2>/dev/null | sort -V | tail -1 || true)"
fi
[ -n "$CHROMIUM" ] && [ -x "$CHROMIUM" ] || die "Chromium executable not found"
echo "chromium: $CHROMIUM"

run_scoped 60 "$SWARM_BOARD_HERMES_PY" -B "$INT/gateway.py" \
  setup "$TMP_ROOT" "$SWARM_BOARD_SMOKE_PORT" "$REPO" "$DESKTOP_DIR" "$REAL_CONFIG"
run_clean 60 "$SWARM_BOARD_HERMES_PY" -B "$INT/seed.py" seed "$TMP_ROOT"
gw 120 start "$TMP_ROOT" "$SWARM_BOARD_SMOKE_PORT" "$SWARM_BOARD_SMOKE_UNIT" "$SWARM_BOARD_HERMES_PY" 1
gw 30 sample-peers "$TMP_ROOT" after_ready
run_clean 180 "$NODE_BIN" "$INT/smoke.mjs" --tmp "$TMP_ROOT" --port "$SWARM_BOARD_SMOKE_PORT" \
  --chromium "$CHROMIUM" --desktop-dir "$DESKTOP_DIR" --hermes-py "$SWARM_BOARD_HERMES_PY"
gw 30 sample-peers "$TMP_ROOT" after_j

ran_k=0
if [ -f "$INT/isolation.py" ]; then
  run_clean 120 "$SWARM_BOARD_HERMES_PY" -B "$INT/isolation.py" --tmp "$TMP_ROOT" --port "$SWARM_BOARD_SMOKE_PORT"
  ran_k=1
fi
if [ -f "$INT/restart.py" ]; then
  run_clean 180 "$SWARM_BOARD_HERMES_PY" -B "$INT/restart.py" --tmp "$TMP_ROOT" --port "$SWARM_BOARD_SMOKE_PORT" \
    --unit "$SWARM_BOARD_SMOKE_UNIT" --hermes-py "$SWARM_BOARD_HERMES_PY"
  gw 30 sample-peers "$TMP_ROOT" after_restart
  ran_k=1
fi
if [ -f "$INT/delegation.py" ]; then
  run_clean 120 "$SWARM_BOARD_HERMES_PY" -B "$INT/delegation.py" --tmp "$TMP_ROOT" --port "$SWARM_BOARD_SMOKE_PORT"
  ran_k=1
fi
if [ -f "$INT/pane.mjs" ]; then
  run_clean 300 "$NODE_BIN" "$INT/pane.mjs" --tmp "$TMP_ROOT" --port "$SWARM_BOARD_SMOKE_PORT" \
    --chromium "$CHROMIUM" --desktop-dir "$DESKTOP_DIR" --hermes-py "$SWARM_BOARD_HERMES_PY"
  gw 30 sample-peers "$TMP_ROOT" after_pane
fi
[ "$ran_k" -eq 1 ] && gw 30 sample-peers "$TMP_ROOT" after_k

gw 60 finish "$TMP_ROOT"
smoke_ok=1
