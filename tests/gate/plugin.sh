#!/usr/bin/env bash
# Gate test suite for Slice D: isolated plugin check (scripts/check-plugin.sh).
#
# Runs on throwaway copies of this repository under $TMPDIR (must be under /var/tmp/).
# Output: ok    <case> / FAIL  <case>, ending with "<n> passed, <m> failed".
set -u

if [ -z "${TMPDIR:-}" ]; then
  echo "FAIL  TMPDIR must be set under /var/tmp/" >&2
  exit 1
fi
case "$TMPDIR" in
  /var/tmp/*) ;;
  *)
    echo "FAIL  TMPDIR must be under /var/tmp/ (got: $TMPDIR)" >&2
    exit 1
    ;;
esac
if [ ! -d "$TMPDIR" ]; then
  echo "FAIL  TMPDIR does not exist: $TMPDIR" >&2
  exit 1
fi
TMPDIR_REAL="$(cd "$TMPDIR" && pwd -P)"
case "$TMPDIR_REAL" in
  /var/tmp/?*) ;;
  *)
    echo "FAIL  TMPDIR must resolve under /var/tmp/ (got: $TMPDIR_REAL)" >&2
    exit 1
    ;;
esac

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd -P)"
scratch="$(mktemp -d "$TMPDIR_REAL/plugin-gate.XXXXXX")"
active_child=""
other_check=""

descendants() {
  local child
  for child in $(pgrep -P "$1"); do
    printf '%s\n' "$child"
    descendants "$child"
  done
}

# Stop a check: SIGTERM lets it clean up for 10 s, then its whole process tree is killed.
# The tree is read first, because a child in its own session loses its parent on the way.
stop_check() {
  local pid="$1" tree waited=0
  kill -0 "$pid" 2>/dev/null || return 0
  tree="$(descendants "$pid")"
  kill -TERM "$pid" 2>/dev/null || true
  while kill -0 "$pid" 2>/dev/null && [ "$waited" -lt 100 ]; do
    sleep 0.1
    waited=$(( waited + 1 ))
  done
  # shellcheck disable=SC2046,SC2086
  kill -KILL $tree $(descendants "$pid") "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
}

# Wait for a running check to write a marker file. A check that does not write it in time is stopped.
await_marker() {
  local pid="$1" marker="$2" tenths="$3" waited=0
  while [ ! -f "$marker" ] && kill -0 "$pid" 2>/dev/null && [ "$waited" -lt "$tenths" ]; do
    sleep 0.1
    waited=$(( waited + 1 ))
  done
  [ -f "$marker" ] && return 0
  stop_check "$pid"
  return 1
}

cleanup() {
  if [ -n "$other_check" ]; then
    kill -TERM "$other_check" 2>/dev/null || true
    wait "$other_check" 2>/dev/null || true
  fi
  if [ -n "$active_child" ]; then
    stop_check "$active_child"
  fi
  if [ -n "${scratch:-}" ]; then
    case "$scratch" in
      /var/tmp/?*) rm -rf "$scratch" ;;
    esac
  fi
}

on_signal() {
  local sig="$1"
  local code="$2"
  trap - EXIT INT TERM
  cleanup
  exit "$(( 128 + code ))"
}

trap cleanup EXIT
trap 'on_signal INT 2' INT
trap 'on_signal TERM 15' TERM

passed=0
failed=0

pass_case() {
  echo "ok    $1"
  passed=$(( passed + 1 ))
}

fail_case() {
  local name="$1"
  local reason="$2"
  local detail="${3:-}"
  echo "FAIL  $name"
  printf '      %s\n' "$reason"
  if [ -n "$detail" ]; then
    printf '%s\n' "$detail" | tail -25 | sed 's/^/      | /'
  fi
  failed=$(( failed + 1 ))
}

# Copy the tracked tree plus Slice D files from the worktree if present on disk.
make_plugin_copy() {
  local dest="$1"
  mkdir -p "$dest"
  git -C "$REPO_ROOT" ls-files -z | tar -C "$REPO_ROOT" --null -T - -cf - | tar -C "$dest" -xf -
  local extra
  for extra in scripts/check-plugin.sh scripts/gate-rules.sh tests/integration/plugin_check.py; do
    if [ -f "$REPO_ROOT/$extra" ]; then
      mkdir -p "$dest/$(dirname "$extra")"
      cp -p "$REPO_ROOT/$extra" "$dest/$extra"
    fi
  done
}

# A mktemp that records every path it creates, so a case judges only the folders of its own run.
mktemp_bin="$scratch/mktemp-bin"
mktemp_log="$scratch/mktemp.log"
mkdir -p "$mktemp_bin"
{
  printf '%s\n' '#!/bin/sh'
  printf 'made="$(%q "$@")" || exit $?\n' "$(command -v mktemp)"
  printf 'printf "%%s\\n" "$made" | tee -a %q\n' "$mktemp_log"
} > "$mktemp_bin/mktemp"
chmod +x "$mktemp_bin/mktemp"

# Print the recorded paths that still exist.
recorded_left() {
  local made
  while IFS= read -r made; do
    [ -e "$made" ] && printf '%s\n' "$made"
  done < "$mktemp_log"
}

# Another standalone check on this host, for the whole suite: a process that names a default
# check folder, and a new folder every 0.3 s. No case may count either of them.
bash -c '
  trap "rm -rf \"\$folder\"; exit" TERM
  while kill -0 "$PPID" 2>/dev/null; do
    folder="$(mktemp -d /var/tmp/swarm-board-plugin-check.XXXXXX)"
    HERMES_HOME="$folder" sleep 0.3
    rm -rf "$folder"
  done
' &
other_check=$!

find_procs_referencing() {
  local needle="$1"
  [ -n "$needle" ] || return 0
  /usr/bin/python3 -I -B -c '
import os, sys

needle = sys.argv[1].encode("utf-8")
skip = {os.getpid(), os.getppid(), int(sys.argv[2])}
cur = os.getppid()
while cur > 1:
    skip.add(cur)
    try:
        with open(f"/proc/{cur}/stat", "rb") as handle:
            stat_data = handle.read()
        after_comm = stat_data.rsplit(b")", 1)[1].split()
        nxt = int(after_comm[1])
    except (OSError, IndexError, ValueError):
        break
    if nxt in skip:
        break
    cur = nxt

matches = []
for entry in os.listdir("/proc"):
    if not entry.isdigit():
        continue
    pid = int(entry)
    if pid in skip:
        continue
    proc_dir = f"/proc/{pid}"
    try:
        with open(f"{proc_dir}/cmdline", "rb") as handle:
            cmdline = handle.read()
    except OSError:
        continue
    try:
        with open(f"{proc_dir}/environ", "rb") as handle:
            environ = handle.read()
    except OSError:
        environ = b""
    if needle in cmdline or needle in cmdline.replace(b"\x00", b" ") or needle in environ:
        parts = [p.decode("utf-8", "replace") for p in cmdline.split(b"\x00") if p]
        cmd_text = " ".join(parts)
        if not cmd_text:
            try:
                with open(f"{proc_dir}/comm", "rb") as handle:
                    comm = handle.read().decode("utf-8", "replace").strip()
                cmd_text = f"({comm})"
            except OSError:
                cmd_text = "(unknown)"
        matches.append((pid, cmd_text))

for pid, cmd_text in sorted(matches):
    print(f"{pid} {cmd_text}")
' "$needle" "$$"
}

last_line() {
  printf '%s\n' "$1" | tail -1
}

has_required_ok_lines() {
  local out="$1"
  local check
  for check in \
    "doctor" \
    "validate" \
    "security scan" \
    "desktop surface" \
    "no core override" \
    "capability probe"
  do
    if ! printf '%s\n' "$out" | grep -Fxq "ok    $check"; then
      printf 'missing line: ok    %s' "$check"
      return 1
    fi
  done
  return 0
}

dir_entries() {
  local dir="$1"
  find "$dir" -maxdepth 1 -mindepth 1 -printf '%f\n' 2>/dev/null | sort
}

exact_copy="$scratch/copy-exact"
make_plugin_copy "$exact_copy"

# ---------------------------------------------------------------------------
# Case 1: exact copy passes with default mktemp home and cleans it up
# ---------------------------------------------------------------------------
case1_ok=0
case1_cleanup_ok=0
case1_name="case 1: exact copy passes with default mktemp home"
if [ ! -x "$exact_copy/scripts/check-plugin.sh" ]; then
  fail_case "$case1_name" "scripts/check-plugin.sh is missing or not executable"
else
  : > "$mktemp_log"
  out="$(env -u SWARM_BOARD_CHECK_HOME -u HERMES_HOME PATH="$mktemp_bin:$PATH" "$exact_copy/scripts/check-plugin.sh" 2>&1)"
  rc=$?
  default_home="$(grep '^/var/tmp/swarm-board-plugin-check\.' "$mktemp_log")"
  leaked_now="$(recorded_left)"
  procs_now="$(find_procs_referencing "$default_home")"
  sleep 5
  leaked_later="$(recorded_left)"
  procs_later="$(find_procs_referencing "$default_home")"

  case1_issues=""
  case1_detail="$out"
  if [ "$(grep -c . <<< "$default_home")" -ne 1 ]; then
    case1_issues="expected one default mktemp home, got '$default_home'"
  fi
  if printf '%s\n' "$out" | grep -Fq "rm: cannot remove"; then
    case1_issues="${case1_issues:+${case1_issues}; }rm: cannot remove in output"
  fi
  if [ -n "$leaked_now" ] || [ -n "$leaked_later" ]; then
    case1_issues="${case1_issues:+${case1_issues}; }default mktemp dir remained"
    case1_detail="${case1_detail}
leaked (now): ${leaked_now:-<none>}
leaked (+5s): ${leaked_later:-<none>}"
  fi
  if [ -n "$procs_now" ] || [ -n "$procs_later" ]; then
    case1_issues="${case1_issues:+${case1_issues}; }live process references $default_home"
    case1_detail="${case1_detail}
procs (now):
${procs_now:-<none>}
procs (+5s):
${procs_later:-<none>}"
  fi

  if [ "$rc" -ne 0 ]; then
    fail_case "$case1_name" "expected exit 0, got rc=$rc" "$case1_detail"
  elif [ "$(last_line "$out")" != "PLUGIN CHECK OK" ]; then
    fail_case "$case1_name" "last line was not PLUGIN CHECK OK" "$case1_detail"
  elif ! missing_msg="$(has_required_ok_lines "$out")"; then
    fail_case "$case1_name" "$missing_msg" "$case1_detail"
  elif [ -n "$case1_issues" ]; then
    fail_case "$case1_name" "$case1_issues" "$case1_detail"
  else
    case1_ok=1
    case1_cleanup_ok=1
    pass_case "$case1_name"
  fi
fi

# ---------------------------------------------------------------------------
# Case 4: online provision into shared home, then offline unshare -n + HOME probe
# ---------------------------------------------------------------------------
shared_parent="$scratch/shared"
shared_home="$shared_parent/hermes-home"
mkdir -p "$shared_parent"
shared_provisioned=0
shared_cleanup_ok=1

case4_name="case 4: online provision then offline unshare -n and HOME probe"
if [ ! -x "$exact_copy/scripts/check-plugin.sh" ]; then
  shared_cleanup_ok=0
  fail_case "$case4_name" "scripts/check-plugin.sh is missing or not executable"
else
  online_out="$(env -u HERMES_HOME SWARM_BOARD_CHECK_HOME="$shared_home" "$exact_copy/scripts/check-plugin.sh" 2>&1)"
  online_rc=$?
  online_entries="$(dir_entries "$shared_parent")"
  online_procs_now="$(find_procs_referencing "$shared_home")"
  sleep 5
  online_procs_later="$(find_procs_referencing "$shared_home")"

  if [ "$online_rc" -eq 0 ] && [ "$(last_line "$online_out")" = "PLUGIN CHECK OK" ] && [ -d "$shared_home" ]; then
    shared_provisioned=1
  fi

  if [ "$online_rc" -ne 0 ] || [ "$(last_line "$online_out")" != "PLUGIN CHECK OK" ]; then
    shared_cleanup_ok=0
    fail_case "$case4_name" "online provisioning run failed (rc=$online_rc)" "$online_out"
  elif printf '%s\n' "$online_out" | grep -Fq "rm: cannot remove"; then
    shared_cleanup_ok=0
    fail_case "$case4_name" "rm: cannot remove in online provisioning output" "$online_out"
  elif [ ! -d "$shared_home" ] || [ "$online_entries" != "hermes-home" ]; then
    shared_cleanup_ok=0
    fail_case "$case4_name" "unexpected entries beside shared home after online run: $online_entries" "$online_out"
  elif [ -n "$online_procs_now" ] || [ -n "$online_procs_later" ]; then
    shared_cleanup_ok=0
    online_proc_detail="${online_out}
procs (now):
${online_procs_now:-<none>}
procs (+5s):
${online_procs_later:-<none>}"
    fail_case "$case4_name" "live process references fresh caller-named home after online run" "$online_proc_detail"
  else
    probe_home="$scratch/probe-home"
    mkdir -p "$probe_home"
    offline_out="$(
      env -u HERMES_HOME HOME="$probe_home" SWARM_BOARD_CHECK_HOME="$shared_home" \
        unshare -n "$exact_copy/scripts/check-plugin.sh" 2>&1
    )"
    offline_rc=$?
    offline_entries="$(dir_entries "$shared_parent")"
    offline_procs_now="$(find_procs_referencing "$shared_home")"
    if [ "$offline_rc" -ne 0 ]; then
      shared_cleanup_ok=0
      fail_case "$case4_name" "offline run failed (rc=$offline_rc)" "$offline_out"
    elif [ "$(last_line "$offline_out")" != "PLUGIN CHECK OK" ]; then
      shared_cleanup_ok=0
      fail_case "$case4_name" "offline run last line was not PLUGIN CHECK OK" "$offline_out"
    elif printf '%s\n' "$offline_out" | grep -Fq "rm: cannot remove"; then
      shared_cleanup_ok=0
      fail_case "$case4_name" "rm: cannot remove in offline output" "$offline_out"
    elif ! missing_msg="$(has_required_ok_lines "$offline_out")"; then
      shared_cleanup_ok=0
      fail_case "$case4_name" "offline run $missing_msg" "$offline_out"
    elif [ -e "$probe_home/.hermes" ]; then
      shared_cleanup_ok=0
      fail_case "$case4_name" "\$HOME/.hermes was created during offline run" "$offline_out"
    elif [ "$offline_entries" != "hermes-home" ]; then
      shared_cleanup_ok=0
      fail_case "$case4_name" "unexpected entries beside shared home after offline run: $offline_entries" "$offline_out"
    elif [ -n "$offline_procs_now" ]; then
      shared_cleanup_ok=0
      fail_case "$case4_name" "live process references shared home after offline run" "$offline_procs_now"
    else
      pass_case "$case4_name"
    fi
  fi
fi

# ---------------------------------------------------------------------------
# Case 2a: plugin.yaml omits a registered tool -> fails naming declared tools
# ---------------------------------------------------------------------------
case2a_name="case 2a: undeclared tool fails validate declared tools"
copy_2a="$scratch/copy-2a"
make_plugin_copy "$copy_2a"
if [ ! -x "$copy_2a/scripts/check-plugin.sh" ]; then
  shared_cleanup_ok=0
  fail_case "$case2a_name" "scripts/check-plugin.sh is missing or not executable"
elif [ "$shared_provisioned" -ne 1 ]; then
  shared_cleanup_ok=0
  fail_case "$case2a_name" "shared home was not provisioned by case 4"
else
  /usr/bin/python3 -I -c '
import pathlib, sys
p = pathlib.Path(sys.argv[1])
text = p.read_text(encoding="utf-8")
updated = text.replace("provides_tools: [swarm_admin, swarm_post, swarm_read]", "provides_tools: [swarm_admin, swarm_post]", 1)
if updated == text:
    sys.exit("expected provides_tools line not found in plugin.yaml")
p.write_text(updated, encoding="utf-8")
' "$copy_2a/plugin.yaml"
  mut_rc=$?
  if [ "$mut_rc" -ne 0 ]; then
    fail_case "$case2a_name" "failed to mutate copy plugin.yaml"
  else
    out_2a="$(env -u HERMES_HOME SWARM_BOARD_CHECK_HOME="$shared_home" "$copy_2a/scripts/check-plugin.sh" 2>&1)"
    rc_2a=$?
    entries_2a="$(dir_entries "$shared_parent")"
    if [ "$entries_2a" != "hermes-home" ]; then
      shared_cleanup_ok=0
    fi
    if [ "$rc_2a" -eq 0 ]; then
      fail_case "$case2a_name" "expected non-zero exit, got 0" "$out_2a"
    elif [ "$(last_line "$out_2a")" != "PLUGIN CHECK FAILED" ]; then
      fail_case "$case2a_name" "last line was not PLUGIN CHECK FAILED" "$out_2a"
    elif ! printf '%s\n' "$out_2a" | grep -Eq '^FAIL  declared tools($|:| )'; then
      fail_case "$case2a_name" "output did not name failing check 'declared tools'" "$out_2a"
    elif [ "$entries_2a" != "hermes-home" ]; then
      fail_case "$case2a_name" "temp dir remained beside shared home: $entries_2a" "$out_2a"
    else
      pass_case "$case2a_name"
    fi
  fi
fi

# ---------------------------------------------------------------------------
# Case 2b: __init__.py raises in register -> fails naming doctor
# ---------------------------------------------------------------------------
case2b_name="case 2b: register raising in __init__.py fails doctor"
copy_2b="$scratch/copy-2b"
make_plugin_copy "$copy_2b"
if [ ! -x "$copy_2b/scripts/check-plugin.sh" ]; then
  shared_cleanup_ok=0
  fail_case "$case2b_name" "scripts/check-plugin.sh is missing or not executable"
elif [ "$shared_provisioned" -ne 1 ]; then
  shared_cleanup_ok=0
  fail_case "$case2b_name" "shared home was not provisioned by case 4"
else
  cat > "$copy_2b/__init__.py" <<'EOF'
"""Broken plugin entry point for gate test."""


def register(ctx):
    raise RuntimeError("boom in register")
EOF
  out_2b="$(env -u HERMES_HOME SWARM_BOARD_CHECK_HOME="$shared_home" "$copy_2b/scripts/check-plugin.sh" 2>&1)"
  rc_2b=$?
  entries_2b="$(dir_entries "$shared_parent")"
  if [ "$entries_2b" != "hermes-home" ]; then
    shared_cleanup_ok=0
  fi
  if [ "$rc_2b" -eq 0 ]; then
    fail_case "$case2b_name" "expected non-zero exit, got 0" "$out_2b"
  elif [ "$(last_line "$out_2b")" != "PLUGIN CHECK FAILED" ]; then
    fail_case "$case2b_name" "last line was not PLUGIN CHECK FAILED" "$out_2b"
  elif ! printf '%s\n' "$out_2b" | grep -Eq '^FAIL  doctor($|:| )'; then
    fail_case "$case2b_name" "output did not name failing check 'doctor'" "$out_2b"
  elif [ "$entries_2b" != "hermes-home" ]; then
    fail_case "$case2b_name" "temp dir remained beside shared home: $entries_2b" "$out_2b"
  else
    pass_case "$case2b_name"
  fi
fi

# ---------------------------------------------------------------------------
# Case 3: refused homes ($HOME/.hermes, relative, /, empty, .. escape)
# ---------------------------------------------------------------------------
case3_name="case 3: invalid SWARM_BOARD_CHECK_HOME paths are refused"
if [ ! -x "$exact_copy/scripts/check-plugin.sh" ]; then
  fail_case "$case3_name" "scripts/check-plugin.sh is missing or not executable"
else
  case3_home="$scratch/case3-home"
  case3_cwd="$scratch/case3-cwd"
  mkdir -p "$case3_home" "$case3_cwd"
  case3_err=""
  : > "$mktemp_log"

  check_refused_home() {
    local label="$1"
    local bad_home="$2"
    local use_home="$3"
    local expected_line="FAIL  plugin check home: $bad_home"
    local out rc
    out="$(cd "$case3_cwd" && env -u HERMES_HOME HOME="$use_home" PATH="$mktemp_bin:$PATH" SWARM_BOARD_CHECK_HOME="$bad_home" "$exact_copy/scripts/check-plugin.sh" 2>&1)"
    rc=$?
    if [ "$rc" -ne 1 ]; then
      case3_err="$label: expected exit 1, got rc=$rc ($out)"
      return 1
    fi
    if ! printf '%s\n' "$out" | grep -Fxq "$expected_line"; then
      case3_err="$label: missing '$expected_line' ($out)"
      return 1
    fi
    return 0
  }

  check_refused_home 'HOME/.hermes' "$case3_home/.hermes" "$case3_home" \
    && check_refused_home 'HOME/.hermes/sub' "$case3_home/.hermes/sub" "$case3_home" \
    && check_refused_home 'relative' "rel-hermes-home" "$case3_home" \
    && check_refused_home 'root' "/" "$case3_home" \
    && check_refused_home 'empty' "" "$case3_home" \
    && check_refused_home 'dotdot' "/var/tmp/../swarm-board-escape" "$case3_home"

  made_c3="$(cat "$mktemp_log")"
  if [ -n "$case3_err" ]; then
    fail_case "$case3_name" "$case3_err"
  elif [ -e "$case3_home/.hermes" ]; then
    fail_case "$case3_name" "refused \$HOME/.hermes path was created"
  elif [ -e "$case3_cwd/rel-hermes-home" ] || [ -e "$exact_copy/rel-hermes-home" ]; then
    fail_case "$case3_name" "refused relative path was created"
  elif [ -n "$made_c3" ]; then
    fail_case "$case3_name" "refused run created temp dir: $made_c3"
  else
    pass_case "$case3_name"
  fi
fi

# ---------------------------------------------------------------------------
# Case 6: existing home with config.yaml is preserved unchanged
# ---------------------------------------------------------------------------
# Runs in-place on $shared_home because Hermes binds its dependency venv to
# the home's absolute path (copying a provisioned home to a new path breaks
# offline execution). Saves and restores $shared_home/config.yaml around the check.
case6_name="case 6: existing home config.yaml is preserved unchanged"
if [ ! -x "$exact_copy/scripts/check-plugin.sh" ]; then
  fail_case "$case6_name" "scripts/check-plugin.sh is missing or not executable"
elif [ "$shared_provisioned" -ne 1 ]; then
  fail_case "$case6_name" "shared home was not provisioned by case 4"
else
  saved_cfg="$scratch/shared-config.yaml.bak"
  had_saved_cfg=0
  if [ -f "$shared_home/config.yaml" ]; then
    cp -p "$shared_home/config.yaml" "$saved_cfg"
    had_saved_cfg=1
  fi
  expected_cfg="$scratch/existing-home-expected.yaml"
  printf '_config_version: 58\ncustom_sentinel: preserve_me\n' > "$expected_cfg"
  cp "$expected_cfg" "$shared_home/config.yaml"

  out_6="$(
    env -u HERMES_HOME SWARM_BOARD_CHECK_HOME="$shared_home" \
      unshare -n "$exact_copy/scripts/check-plugin.sh" 2>&1
  )"
  rc_6=$?
  entries_6="$(dir_entries "$shared_parent")"
  if [ "$entries_6" != "hermes-home" ]; then
    shared_cleanup_ok=0
  fi
  cfg_exists_6=0
  cfg_unchanged_6=0
  actual_cfg_text=""
  if [ -f "$shared_home/config.yaml" ]; then
    cfg_exists_6=1
    actual_cfg_text="$(cat "$shared_home/config.yaml" 2>/dev/null || true)"
    if cmp -s "$expected_cfg" "$shared_home/config.yaml"; then
      cfg_unchanged_6=1
    fi
  fi

  if [ "$had_saved_cfg" -eq 1 ]; then
    cp -p "$saved_cfg" "$shared_home/config.yaml"
  else
    rm -f "$shared_home/config.yaml"
  fi

  if [ "$rc_6" -ne 0 ]; then
    fail_case "$case6_name" "expected exit 0, got rc=$rc_6" "$out_6"
  elif [ "$(last_line "$out_6")" != "PLUGIN CHECK OK" ]; then
    fail_case "$case6_name" "last line was not PLUGIN CHECK OK" "$out_6"
  elif printf '%s\n' "$out_6" | grep -Fq "rm: cannot remove"; then
    fail_case "$case6_name" "rm: cannot remove in existing-home output" "$out_6"
  elif ! missing_msg="$(has_required_ok_lines "$out_6")"; then
    fail_case "$case6_name" "$missing_msg" "$out_6"
  elif [ "$entries_6" != "hermes-home" ]; then
    fail_case "$case6_name" "temp dir remained beside shared home: $entries_6" "$out_6"
  elif [ "$cfg_exists_6" -ne 1 ]; then
    fail_case "$case6_name" "config.yaml was removed from existing home" "$out_6"
  elif [ "$cfg_unchanged_6" -ne 1 ]; then
    fail_case "$case6_name" "existing home config.yaml was modified" "$actual_cfg_text"
  else
    pass_case "$case6_name"
  fi
fi

# ---------------------------------------------------------------------------
# Case 5: cleanup after normal runs and after SIGTERM while validate runs
# ---------------------------------------------------------------------------
case5_name="case 5: cleanup after runs and SIGTERM during validate"
copy_5="$scratch/copy-5-term"
make_plugin_copy "$copy_5"
if [ ! -x "$copy_5/scripts/check-plugin.sh" ]; then
  fail_case "$case5_name" "scripts/check-plugin.sh is missing or not executable"
elif [ "$case1_cleanup_ok" -ne 1 ] || [ "$shared_cleanup_ok" -ne 1 ] || [ "$shared_provisioned" -ne 1 ]; then
  fail_case "$case5_name" "prior cleanup or shared-home provisioning did not pass"
else
  marker_file="$scratch/validate-started"
  term_out="$scratch/term.out"
  /usr/bin/python3 -I -c '
import pathlib, sys
dst = pathlib.Path(sys.argv[1])
marker = sys.argv[2]
dst.write_text(
    "import os, time\n"
    "from pathlib import Path\n"
    "from .swarm_board import register as _real_register\n\n"
    "def register(ctx):\n"
    "    if os.path.basename(os.environ.get(\"HERMES_HOME\", \"\")).startswith(\"hermes-validate-\"):\n"
    f"        Path({marker!r}).write_text(\"started\\n\", encoding=\"utf-8\")\n"
    "        time.sleep(20)\n"
    "    return _real_register(ctx)\n",
    encoding="utf-8",
)
' "$copy_5/__init__.py" "$marker_file"

  env -u HERMES_HOME SWARM_BOARD_CHECK_HOME="$shared_home" \
    "$copy_5/scripts/check-plugin.sh" >"$term_out" 2>&1 &
  active_child=$!

  if ! await_marker "$active_child" "$marker_file" 600; then
    active_child=""
    fail_case "$case5_name" "validate probe did not start before exit/timeout" "$(cat "$term_out" 2>/dev/null || true)
processes left: $(find_procs_referencing "$shared_parent")"
  else
    entries_during="$(dir_entries "$shared_parent")"
    kill -TERM "$active_child" 2>/dev/null || true
    wait "$active_child"
    term_rc=$?
    active_child=""
    term_text="$(cat "$term_out" 2>/dev/null || true)"
    entries_after="$(dir_entries "$shared_parent")"
    strays_now="$(find_procs_referencing "$copy_5")"
    sleep 1
    entries_later="$(dir_entries "$shared_parent")"
    strays_later="$(find_procs_referencing "$copy_5")"

    if [ "$entries_during" = "hermes-home" ]; then
      fail_case "$case5_name" "expected temporary dir beside shared home while validate ran" "$term_text"
    elif [ "$term_rc" -ne 143 ]; then
      fail_case "$case5_name" "expected exit 143 on SIGTERM, got rc=$term_rc" "$term_text"
    elif [ "$(last_line "$term_text")" != "PLUGIN CHECK FAILED" ]; then
      fail_case "$case5_name" "last line after SIGTERM was not PLUGIN CHECK FAILED" "$term_text"
    elif [ "$entries_after" != "hermes-home" ] || [ "$entries_later" != "hermes-home" ]; then
      fail_case "$case5_name" "temp dir remained beside shared home after SIGTERM: $entries_after / $entries_later" "$term_text"
    elif [ -n "$strays_now" ] || [ -n "$strays_later" ]; then
      fail_case "$case5_name" "stray process remained after SIGTERM: $strays_now $strays_later" "$term_text"
    else
      rm_shared_procs_before="$(find_procs_referencing "$shared_home")"
      rm_shared_out="$(rm -rf "$shared_home" 2>&1)"
      rm_shared_rc=$?
      rm_shared_procs_after="$(find_procs_referencing "$shared_home")"
      if [ -n "$rm_shared_procs_before" ] || [ -n "$rm_shared_procs_after" ]; then
        fail_case "$case5_name" "live process referenced shared home during removal" "${rm_shared_procs_before}
${rm_shared_procs_after}"
      elif [ "$rm_shared_rc" -ne 0 ] || [ -n "$rm_shared_out" ] || [ -e "$shared_home" ]; then
        fail_case "$case5_name" "rm -rf on fresh caller-named home failed (rc=$rm_shared_rc)" "$rm_shared_out"
      else
        pass_case "$case5_name"
      fi
    fi
  fi
fi

# ---------------------------------------------------------------------------
# Case 7: a check that never reaches its probe is stopped with its whole process tree
# ---------------------------------------------------------------------------
case7_name="case 7: a stalled check is stopped with its process tree"
stall_dir="$scratch/stall"
stall_started="$scratch/stall-started"
mkdir -p "$stall_dir" "$scratch/stall-bin"
cat > "$scratch/stall-bin/hermes" <<EOF
#!/bin/bash
trap '' TERM
setsid sleep 300 &
echo started > "$stall_started"
wait
EOF
chmod +x "$scratch/stall-bin/hermes"
env -u HERMES_HOME PATH="$scratch/stall-bin:$PATH" SWARM_BOARD_CHECK_HOME="$stall_dir/hermes-home" \
  "$exact_copy/scripts/check-plugin.sh" >"$scratch/stall.out" 2>&1 &
active_child=$!
if ! await_marker "$active_child" "$stall_started" 600; then
  active_child=""
  fail_case "$case7_name" "the stand-in hermes never ran" "$(cat "$scratch/stall.out")"
else
  procs_before="$(find_procs_referencing "$stall_dir")"
  stop_from=$SECONDS
  await_marker "$active_child" "$scratch/never-written" 10
  stall_rc=$?
  stop_seconds=$(( SECONDS - stop_from ))
  active_child=""
  procs_after="$(find_procs_referencing "$stall_dir")"
  if [ "$(grep -c 'sleep 300' <<< "$procs_before")" -ne 1 ]; then
    fail_case "$case7_name" "expected one child in its own session before the stop" "$procs_before"
  elif [ "$stall_rc" -eq 0 ]; then
    fail_case "$case7_name" "a probe that never started was reported as started"
  elif [ "$stop_seconds" -gt 30 ]; then
    fail_case "$case7_name" "stopping took $stop_seconds s"
  elif [ -n "$procs_after" ]; then
    fail_case "$case7_name" "a process outlived the stop" "$procs_after"
  else
    pass_case "$case7_name"
  fi
fi

printf '%d passed, %d failed\n' "$passed" "$failed"
[ "$failed" -eq 0 ]
