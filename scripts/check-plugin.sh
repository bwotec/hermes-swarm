#!/usr/bin/env bash
# Standalone isolated plugin check for Swarm Board.
#
# Runs Hermes' own plugin discovery, doctor --ci, and validate --json inside
# a /var/tmp HERMES_HOME and removes every temporary directory it creates.
#
# Usage: scripts/check-plugin.sh
# Env:   SWARM_BOARD_CHECK_HOME=<path>  optional caller-owned HERMES_HOME under /var/tmp/
set -u

if [ "$#" -gt 0 ]; then
  case "$1" in
    -h|--help)
      sed -n '2,8p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "FAIL  unexpected arguments: $*"
      echo "PLUGIN CHECK FAILED"
      exit 1
      ;;
  esac
fi

cd "$(dirname "$0")/.." || {
  echo "FAIL  could not change to repository root"
  echo "PLUGIN CHECK FAILED"
  exit 1
}
# shellcheck source=scripts/gate-rules.sh
source scripts/gate-rules.sh || {
  echo "FAIL  could not load scripts/gate-rules.sh"
  echo "PLUGIN CHECK FAILED"
  exit 1
}

own_dir=""
check_tmp=""
child_pid=""

cleanup_dirs() {
  if [ -n "$check_tmp" ]; then
    case "$check_tmp" in
      /var/tmp/?*) rm -rf "$check_tmp" ;;
    esac
    check_tmp=""
  fi
  if [ -n "$own_dir" ]; then
    case "$own_dir" in
      /var/tmp/?*) rm -rf "$own_dir" ;;
    esac
    own_dir=""
  fi
}

on_signal() {
  local sig="$1"
  local signum="$2"
  trap - EXIT INT TERM HUP
  if [ -n "$child_pid" ] && kill -0 "$child_pid" 2>/dev/null; then
    kill "-$sig" "$child_pid" 2>/dev/null || true
    wait "$child_pid" 2>/dev/null || true
  fi
  child_pid=""
  cleanup_dirs
  echo "PLUGIN CHECK FAILED"
  exit "$(( 128 + signum ))"
}

trap cleanup_dirs EXIT
trap 'on_signal INT 2' INT
trap 'on_signal TERM 15' TERM
trap 'on_signal HUP 1' HUP

validate_check_home() {
  /usr/bin/python3 -I -B -c '
import os, pathlib, sys

raw = sys.argv[1]
if not raw or not os.path.isabs(raw):
    sys.exit(1)
if ".." in pathlib.PurePosixPath(raw).parts:
    sys.exit(1)

var_tmp = os.path.realpath("/var/tmp")
real = os.path.realpath(raw)
if real == "/" or not real.startswith(var_tmp + "/"):
    sys.exit(1)

home_env = os.environ.get("HOME", "")
if home_env:
    raw_hermes = os.path.normpath(os.path.join(home_env, ".hermes"))
    real_hermes = os.path.realpath(raw_hermes)
    norm_raw = os.path.normpath(raw)
    if (
        real == real_hermes
        or real.startswith(real_hermes + "/")
        or norm_raw == raw_hermes
        or norm_raw.startswith(raw_hermes + "/")
    ):
        sys.exit(1)

print(real)
' "$1"
}

if [ "${SWARM_BOARD_CHECK_HOME+x}" = "x" ]; then
  raw_home="$SWARM_BOARD_CHECK_HOME"
  if ! hermes_home="$(validate_check_home "$raw_home" 2>/dev/null)" || [ -z "$hermes_home" ]; then
    printf 'FAIL  plugin check home: %s\n' "$raw_home"
    echo "PLUGIN CHECK FAILED"
    exit 1
  fi
  home_existed=0
  [ -e "$hermes_home" ] && home_existed=1
  if ! mkdir -p "$hermes_home" 2>/dev/null; then
    printf 'FAIL  plugin check home: %s\n' "$raw_home"
    echo "PLUGIN CHECK FAILED"
    exit 1
  fi
  if [ "$home_existed" -eq 0 ]; then
    if ! seed_isolated_hermes_home "$hermes_home"; then
      printf 'FAIL  plugin check home: %s\n' "$raw_home"
      echo "PLUGIN CHECK FAILED"
      exit 1
    fi
  fi
  home_parent="$(dirname "$hermes_home")"
  if ! check_tmp="$(mktemp -d "${home_parent}/swarm-board-plugin-check-tmp.XXXXXX" 2>/dev/null)" || [ ! -d "$check_tmp" ]; then
    check_tmp=""
    echo "FAIL  temporary directory setup"
    echo "PLUGIN CHECK FAILED"
    exit 1
  fi
else
  if ! own_dir="$(mktemp -d /var/tmp/swarm-board-plugin-check.XXXXXX 2>/dev/null)" || [ ! -d "$own_dir" ]; then
    own_dir=""
    echo "FAIL  temporary directory setup"
    echo "PLUGIN CHECK FAILED"
    exit 1
  fi
  hermes_home="$own_dir/hermes-home"
  check_tmp="$own_dir/tmp"
  if ! mkdir -p "$hermes_home" "$check_tmp" 2>/dev/null; then
    echo "FAIL  temporary directory setup"
    echo "PLUGIN CHECK FAILED"
    exit 1
  fi
  if ! seed_isolated_hermes_home "$hermes_home"; then
    echo "FAIL  temporary directory setup"
    echo "PLUGIN CHECK FAILED"
    exit 1
  fi
fi

env HERMES_HOME="$hermes_home" TMPDIR="$check_tmp" \
  /usr/bin/python3 -I -B tests/integration/plugin_check.py &
child_pid=$!
wait "$child_pid"
rc=$?
child_pid=""

cleanup_dirs

if [ "$rc" -eq 0 ]; then
  echo "PLUGIN CHECK OK"
  exit 0
fi
echo "PLUGIN CHECK FAILED"
exit 1
