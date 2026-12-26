#!/usr/bin/env bash
# Gate tests for the checks that run side by side (scripts/check.sh and scripts/unit_test_parts.py).
# Each case runs the real gate on a small throwaway repository with stubs for hermes, ruff and mypy,
# so it needs no network and takes seconds.
# Usage: TMPDIR=/var/tmp/... bash tests/gate/parallel.sh [case name]...
set -u

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"

fail_env() {
  printf 'FAIL  %s\n' "$1" >&2
  printf '0 passed, 1 failed\n'
  exit 1
}

TMPDIR_REAL="$(cd "${TMPDIR:-/nonexistent}" 2>/dev/null && pwd -P)" || fail_env "TMPDIR must be a folder under /var/tmp/"
case "$TMPDIR_REAL" in
  /var/tmp|/var/tmp/*) ;;
  *) fail_env "TMPDIR must resolve under /var/tmp/ (got: $TMPDIR_REAL)" ;;
esac
REAL_NODE="$(command -v node 2>/dev/null)" || fail_env "node command not found on PATH"
SCRATCH="$(mktemp -d "$TMPDIR_REAL/swarm-board-parallel-test.XXXXXX")" || fail_env "mktemp failed"
STUBS="$SCRATCH/stubs"
gate_group=""

cleanup_scratch() {
  [ -z "$gate_group" ] || kill -KILL -- "-$gate_group" 2>/dev/null
  case "$SCRATCH" in
    /var/tmp/?*) rm -rf "$SCRATCH" ;;
  esac
}
trap cleanup_scratch EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

passed=0
failed=0
errs=()

finish_case() {
  local line
  if [ "${#errs[@]}" -eq 0 ]; then
    printf 'ok    %s\n' "$1"
    passed=$((passed + 1))
  else
    printf 'FAIL  %s\n' "$1"
    while IFS= read -r line; do printf '      %s\n' "$line"; done < <(printf '%s\n' "${errs[@]}")
    failed=$((failed + 1))
  fi
  errs=()
}

# --- the throwaway repository ---

mkdir -p "$STUBS"
ln -s /bin/true "$STUBS/python"
ln -s /bin/true "$STUBS/ruff"
cat > "$STUBS/mypy" <<'EOF'
#!/bin/sh
[ "$1" != --version ] || exit 0
[ -z "${PROBE_MYPY:-}" ] || eval "$PROBE_MYPY"
EOF
cat > "$STUBS/hermes" <<'EOF'
#!/bin/sh
case "$1" in
  pm) echo "${0%/*}/python" ;;
  --run-module) shift; PROBE_RUNTIME=hermes exec /usr/bin/python3 -I -B -m "$@" ;;
  *) exit 1 ;;
esac
EOF
chmod +x "$STUBS/mypy" "$STUBS/hermes"
mkdir "$STUBS/install"
printf '{"displayVersion":"1.2.3"}\n' > "$STUBS/install/install-stamp.json"

# new_repo: a repository with the gate scripts, one Desktop test and no Python test yet. Sets REPO, LOG, GATE.
new_repo() {
  REPO="$(mktemp -d "$SCRATCH/repo.XXXXXX")" || fail_env "mktemp failed"
  LOG="$REPO.log"
  GATE="$REPO.gate"
  mkdir -p "$REPO/scripts" "$REPO/desktop" "$REPO/tests/desktop" "$LOG" "$GATE"
  cp -p "$REPO_ROOT"/scripts/{check,gate-rules}.sh "$REPO/scripts/"
  cp -p "$REPO_ROOT"/scripts/*.py "$REPO/scripts/" 2>/dev/null
  cp -p "$REPO_ROOT/pyproject.toml" "$REPO/pyproject.toml"
  printf '__pycache__/\n' > "$REPO/.gitignore"
  printf 'export default function register() {}\n' > "$REPO/desktop/plugin.js"
  : > "$REPO/tests/__init__.py"
  cat > "$REPO/tests/helper.py" <<'EOF'
import os
import time
from pathlib import Path

LOG = Path(os.environ["PROBE_LOG"])
RUNTIME = os.environ.get("PROBE_RUNTIME", "python3")


def note(name, *words):
    with open(LOG / name, "a", encoding="utf-8") as handle:
        handle.write(" ".join([RUNTIME, *map(str, words)]) + "\n")


def meet(own, other, seconds=30):
    """Say that ``own`` is here and wait for ``other``: both must run at the same time."""
    (LOG / f"{own}.here").touch()
    end = time.monotonic() + seconds
    while not (LOG / f"{other}.here").exists():
        if time.monotonic() > end:
            raise AssertionError(f"{own} waited {seconds} s and {other} did not come")
        time.sleep(0.02)
EOF
  printf '#!/bin/sh\n%s\n' "printf '%s\n' \"\$SWARM_BOARD_CHECK_HOME\" >> \"\$PROBE_LOG/plugin\"" > "$REPO/scripts/check-plugin.sh"
  chmod +x "$REPO/scripts/check-plugin.sh"
  desktop_test "test('probe', () => {})"
}

desktop_test() {
  printf "import fs from 'node:fs'\nimport { spawn } from 'node:child_process'\nimport test from 'node:test'\n%s\n" "$1" \
    > "$REPO/tests/desktop/probe.test.mjs"
}

# python_test <file name without .py> <body of one test>: a file with the single test test_probe.
python_test() {
  {
    printf '%s\n' 'import atexit, os, signal, subprocess, sys, tempfile, time, unittest' \
      'from tests.helper import LOG, RUNTIME, meet, note' '' '' \
      'class Probe(unittest.TestCase):' '    def test_probe(self):'
    # shellcheck disable=SC2001
    sed 's/^/        /' <<< "$2"
  } > "$REPO/tests/$1.py"
}

commit_repo() {
  git -C "$REPO" init -q
  git -C "$REPO" config user.name "Gate Test"
  git -C "$REPO" config user.email "gate-test@example.invalid"
  git -C "$REPO" add -A
  git -C "$REPO" commit -q -m "probe repository"
}

GATE_ENV=(-u HERMES_HOME -u SWARM_BOARD_GATE_JOBS -u SWARM_BOARD_NODE_TEST_MEMORY_MB -u SWARM_BOARD_DEV_ENV
  "SWARM_BOARD_NODE=$REAL_NODE" "HERMES_INSTALL_DIR=$STUBS/install" "PATH=$STUBS:$PATH" SWARM_BOARD_BASE=HEAD)

# run_gate [NAME=value]... [-- command prefix...]: run the full gate on REPO. Sets OUT and RC.
run_gate() {
  local extra=() prefix=()
  while [ $# -gt 0 ] && [ "$1" != -- ]; do extra+=("$1"); shift; done
  [ $# -eq 0 ] || { shift; prefix=("$@"); }
  RC=0
  OUT="$(env "${GATE_ENV[@]}" SWARM_BOARD_GATE_TMP="$GATE" PROBE_LOG="$LOG" ${extra[@]+"${extra[@]}"} \
    ${prefix[@]+"${prefix[@]}"} "$REPO/scripts/check.sh" 2>&1)" || RC=$?
}

expect_ok() {
  [ "$RC" -eq 0 ] && [ "$(tail -1 <<< "$OUT")" = "GATE OK" ] && return
  errs+=("$1: expected GATE OK, got rc=$RC:" "$(tail -25 <<< "$OUT")")
}

# expect_failed <label> <text>...: the gate failed, and every text is in its output.
expect_failed() {
  local label="$1" text missing=0
  shift
  [ "$RC" -ne 0 ] && [ "$(tail -1 <<< "$OUT")" = "GATE FAILED" ] || { missing=1; errs+=("$label: the gate did not fail"); }
  for text in "$@"; do
    [[ "$OUT" == *"$text"* ]] || { missing=1; errs+=("$label: no '$text' in the output"); }
  done
  [ "$missing" -eq 0 ] || errs+=("$label: rc=$RC, output:" "$(tail -45 <<< "$OUT")")
}

# --- cases ---

# Both Pythons run every test that unittest's own discovery finds, once.
case_same_tests() {
  new_repo
  mkdir "$REPO/tests/deep"
  : > "$REPO/tests/deep/__init__.py"
  local file names name want
  for file in test_one test_two deep/test_three; do
    cat > "$REPO/tests/$file.py" <<'EOF'
import unittest

from tests.helper import note


class Probe(unittest.TestCase):
    def tearDown(self):
        note("ran", self.id())

    def test_a(self):
        pass

    def test_b(self):
        for number in range(3):
            with self.subTest(number=number):
                pass


@unittest.skip("not here")
class Skipped(unittest.TestCase):
    def test_c(self):
        pass
EOF
  done
  printf 'VALUE = 1\n' > "$REPO/tests/test_no_tests_inside.py"
  commit_repo
  names="$(cd "$REPO" && PROBE_LOG="$LOG" /usr/bin/python3 -I -B -m unittest discover -s tests -t . -v 2>&1 \
    | sed -n -E 's/^test_[ab] \((.*)\) \.\.\. ok$/\1/p' | sort)"
  [ "$(wc -l <<< "$names")" -eq 6 ] || fail_env "the probe repository does not have six named tests"
  rm "$LOG/ran"
  run_gate
  expect_ok "three files"
  [ "$(grep -Fxc '      9 tests' <<< "$OUT")" -eq 2 ] || errs+=("expected '      9 tests' for each Python")
  for name in python3 hermes; do
    want="$(sed "s/^/$name /" <<< "$names")"
    [ "$(grep "^$name " "$LOG/ran" | sort)" = "$want" ] || errs+=("$name ran: $(grep "^$name " "$LOG/ran" | sort)")
  done
  finish_case "each Python runs each discovered test once"
}

# The lines of the last gate that other tools read, without what changes from run to run.
printed_lines() {
  grep -vE '^      (took|tree=|setup|dev env)' <<< "$OUT" | sed -E 's/^total [0-9]+\.[0-9] s$/total N s/'
}

# mypy, both Pythons, two files of each Python and the Desktop tests wait for each other.
case_side_by_side() {
  new_repo
  python_test test_a 'meet(RUNTIME + "-a", RUNTIME + "-b")
meet("python", "desktop")'
  python_test test_b 'meet(RUNTIME + "-b", RUNTIME + "-a")
meet(RUNTIME, "hermes" if RUNTIME == "python3" else "python3")
time.sleep(0.5)'
  desktop_test "test('probe', async () => {
  fs.writeFileSync(process.env.PROBE_LOG + '/desktop.here', '')
  while (!fs.existsSync(process.env.PROBE_LOG + '/mypy.here')) await new Promise((done) => setTimeout(done, 20))
})"
  commit_repo
  run_gate PROBE_MYPY="touch \"$LOG/mypy.here\"; n=0; until [ -e \"$LOG/desktop.here\" ]; do sleep 0.1; n=\$((n+1)); [ \$n -lt 300 ] || exit 9; done; sleep 2"
  expect_ok "waiting for each other"
  local lines="== Repo checks
ok    ruff check
ok    ruff format --check
ok    mypy --strict
ok    unit tests (python3)
      2 tests
ok    unit tests (hermes runtime)
      2 tests
ok    node --check desktop/*.js
ok    node --test tests/desktop
      1 desktop tests
ok    unit tests do not reach network commands
ok    plugin check (discovery, doctor, validate)
== AGENTS.md rules
ok    TDD: plugin code changes come with test changes
ok    no secrets or local databases in the change
ok    plugin code and desktop/plugin.js do not hard-code the real Hermes home
ok    unit tests do not call gh, ssh or curl
ok    behavior-only: no Antigravity sidecar_sdk imports or assets in plugin code, desktop/plugin.js, or skills
== Files changed since HEAD
      (none)
total N s
GATE OK"
  [ "$(printed_lines)" = "$lines" ] || errs+=("lines or their order changed:" "$(printed_lines)")
  [ "$(grep -cE '^      took [0-9]+\.[0-9] s$' <<< "$OUT")" -eq 8 ] || errs+=("expected a time for each of the 8 steps")

  # Red control: the comparison sees a gate that does not print its total.
  sed -i 's/^elapsed_line$/:/' "$REPO/scripts/check.sh"
  python_test test_a 'pass'
  python_test test_b 'pass'
  desktop_test "test('probe', () => {})"
  git -C "$REPO" commit -qam "no total"
  run_gate
  [ "$(printed_lines)" = "${lines/total N s$'\n'/}" ] || errs+=("red control: expected all lines but the total:" "$(printed_lines)")
  finish_case "the steps run side by side and print in a fixed order"
}

# Three files that note their folders, one of them made by a module that all three import.
folders_repo() {
  new_repo
  printf '%s\n' 'import tempfile' "MADE_AT_IMPORT = tempfile.mkdtemp(prefix='probe-', dir='/var/tmp')" > "$REPO/tests/shared.py"
  local file
  for file in test_a test_b test_c; do
    python_test "$file" "from tests.shared import MADE_AT_IMPORT
made = tempfile.mkdtemp(prefix='probe-', dir='/var/tmp')
note('folders', os.environ['TMPDIR'], os.environ['HERMES_HOME'], made, MADE_AT_IMPORT, tempfile.gettempdir())
self.assertTrue(os.path.isfile(os.environ['HERMES_HOME'] + '/config.yaml'))
note('ended', '$file')"
    sed -i "1i from tests import shared as _imported_before_the_test" "$REPO/tests/$file.py"
  done
}

# Prints each column of the folders that two parts share.
shared_folders() {
  local column
  for column in 2 3 4 5 6; do
    [ "$(cut -d' ' -f"$column" "$LOG/folders" | sort -u | wc -l)" -eq 6 ] || printf 'column %s ' "$column"
  done
}

# Each part has its own TMPDIR and Hermes home, also for a folder that a test asks for in /var/tmp
# and for one that a module makes when it is imported.
case_own_folders() {
  local line
  folders_repo
  printf '%s\n' "[ \"\$(wc -l < \"\$PROBE_LOG/ended\")\" -eq 6 ] || { echo 'unit tests still run'; exit 1; }" >> "$REPO/scripts/check-plugin.sh"
  commit_repo
  run_gate
  expect_ok "three parts"
  [ -z "$(shared_folders)" ] || errs+=("shared: $(shared_folders)" "$(cat "$LOG/folders")")
  while IFS= read -r line; do
    case "$line" in
      *" $GATE/run."*" $GATE/run."*" $GATE/run."*" $GATE/run."*) ;;
      *) errs+=("a folder is outside the run folder: $line") ;;
    esac
    [ "$(cut -d' ' -f2 <<< "$line")" = "$(cut -d' ' -f6 <<< "$line")" ] || errs+=("tempfile does not use TMPDIR: $line")
  done < "$LOG/folders"
  ! cut -d' ' -f3 "$LOG/folders" | grep -Fxq "$(cat "$LOG/plugin")" || errs+=("the plugin check has the Hermes home of a part")
  ! compgen -G "$GATE/run.*" > /dev/null || errs+=("the run folder is still there")

  # Red control: a runner that imports the tests before it forks shares what they make at import.
  folders_repo
  change_runner 'runner.start("discovery", _find)' 'unittest.TestLoader().discover("tests", top_level_dir="."); runner.start("discovery", _find)' \
    || errs+=("red control: the line to change is not there")
  commit_repo
  run_gate
  [ "$(shared_folders)" = "column 5 " ] || errs+=("red control: expected column 5 to be shared, got '$(shared_folders)'")
  local left=()
  mapfile -t left < <(cut -d' ' -f5 "$LOG/folders" | grep '^/var/tmp/probe-' | sort -u)
  [ "${#left[@]}" -eq 2 ] || errs+=("red control: expected one shared folder for each Python, got: ${left[*]}")
  for line in ${left[@]+"${left[@]}"}; do
    rmdir "$line" || errs+=("red control: cannot remove $line")
  done
  finish_case "each part has its own temporary folder and Hermes home"
}

case_tripwire() {
  new_repo
  python_test test_a 'pass'
  python_test test_b "subprocess.run(['cu' + 'rl', RUNTIME], check=False)"
  commit_repo
  run_gate
  expect_failed "a part that calls the network" "FAIL  unit tests do not reach network commands"
  [ "$(grep -c '^      TRIPWIRE curl' <<< "$OUT")" -eq 2 ] || errs+=("expected one tripwire line for each Python")
  finish_case "the network tripwire sees the parts"
}

# broken <label> <body> <text>...: one broken file beside a good one fails both Pythons with these texts.
broken() {
  local label="$1" body="$2"
  shift 2
  new_repo
  python_test test_good 'pass'
  if [[ "$body" == file:* ]]; then
    printf '%s\n' "${body#file:}" > "$REPO/tests/test_broken.py"
  else
    python_test test_broken "$body"
  fi
  commit_repo
  run_gate
  expect_failed "$label" "FAIL  unit tests (python3) (rc=" "FAIL  unit tests (hermes runtime) (rc=" "ok    node --test tests/desktop" "$@"
}

case_broken_parts() {
  broken "failing assertion" 'self.assertEqual(1, 2)' \
    "FAIL: test_probe (tests.test_broken.Probe.test_probe)" "Traceback (most recent call last)" "AssertionError: 1 != 2" "      2 tests"
  broken "import error" "file:import no_such_module_here" "tests.test_broken" "Traceback" "ModuleNotFoundError: No module named 'no_such_module_here'"
  broken "killed" 'os.kill(os.getpid(), signal.SIGKILL)' "tests.test_broken: ended by SIGKILL" "did not run to its end: tests.test_broken.Probe.test_probe"
  broken "the runner is killed" 'os.kill(os.getppid(), signal.SIGKILL); time.sleep(60)' "FAIL  unit tests ran 0 tests"
  [ -z "$(probe_processes)" ] || errs+=("the runner is killed: still running:" "$(probe_processes)")
  broken "quiet exit" 'os._exit(0)' "tests.test_broken: " "did not run to its end: tests.test_broken.Probe.test_probe"
  broken "exit code after the tests" 'atexit.register(os._exit, 3)' "tests.test_broken: exit code 3"
  broken "KeyboardInterrupt" 'raise KeyboardInterrupt' "tests.test_broken: exit code 1" "did not run to its end: tests.test_broken.Probe.test_probe"
  broken "the same test twice" "file:import unittest
class Probe(unittest.TestCase):
    def test_probe(self): pass
    def run(self, result=None):
        super().run(result)
        return super().run(result)" "ran more than once: tests.test_broken.Probe.test_probe"
  broken "0 tests" "file:import unittest
class Probe(unittest.TestCase):
    def test_probe(self): pass
    def run(self, result=None): return result" "tests.test_broken: ran 0 tests" "did not run to its end: tests.test_broken.Probe.test_probe"
  broken "the search for tests ends" "file:import os
os._exit(0)" "FAIL  unit tests ran 0 tests" "FAIL  unit tests (hermes runtime) ran 0 tests"
  finish_case "a broken part fails the gate and is named"
}

# change_runner <old> <new>: change one line of the runner of REPO; fails when it is not there once.
change_runner() {
  /usr/bin/python3 -I - "$REPO/scripts/unit_test_parts.py" "$1" "$2" <<'EOF'
import pathlib, sys
path, old, new = pathlib.Path(sys.argv[1]), sys.argv[2], sys.argv[3]
text = path.read_text() if path.exists() else ""
if text.count(old) != 1:
    sys.exit(1)
path.write_text(text.replace(old, new))
EOF
}

# mutant <label> <old> <new> <text>...: the gate notices a runner that divides the tests wrongly.
mutant() {
  local label="$1" old="$2" new="$3"
  shift 3
  new_repo
  python_test test_a 'pass'
  python_test test_b 'pass'
  change_runner "$old" "$new" || { errs+=("$label: the line to change is not there"); return; }
  commit_repo
  run_gate
  expect_failed "$label" "FAIL  unit tests (python3) (rc=" "FAIL  unit tests (hermes runtime) (rc=" "$@"
}

case_wrong_division() {
  local line='waiting = list(plan["modules"])'
  mutant "a file left out" "$line" "${line}[1:]" "did not run to its end: tests.test_a.Probe.test_probe"
  mutant "a file given twice" "$line" "$line + plan['modules'][:1]" "ran more than once: tests.test_a.Probe.test_probe"
  mutant "nothing given" "$line" "${line}[:0]" "did not run to its end: tests.test_b.Probe.test_probe"
  mutant "an error while dividing" "$line" "$line + undefined_name" "NameError"
  finish_case "a wrong division of the files fails the gate"
}

pid_running() {
  local stat_line state
  stat_line="$(cat "/proc/$1/stat" 2>/dev/null)" || return 1
  state="${stat_line##*) }"
  [ "${state%% *}" != Z ] && [ "${state%% *}" != X ]
}

# Live processes that carry the log folder of this case in their environment.
probe_processes() {
  local file pid
  for file in $(grep -slF -- "PROBE_LOG=$LOG" /proc/[0-9]*/environ 2>/dev/null); do
    pid="${file#/proc/}"
    pid="${pid%/environ}"
    pid_running "$pid" && printf '%s %s\n' "$pid" "$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null)"
  done
}

# A step that fails or is killed fails the gate, and the other steps still report.
case_broken_steps() {
  new_repo
  python_test test_a 'pass'
  commit_repo
  local rest=("ok    unit tests (python3)" "ok    unit tests (hermes runtime)" "ok    node --test tests/desktop" "ok    plugin check")
  run_gate PROBE_MYPY='echo "a type error"; exit 1'
  expect_failed "mypy fails" "FAIL  mypy --strict (rc=1)" "      a type error" "${rest[@]}"
  run_gate PROBE_MYPY='kill -KILL $$'
  expect_failed "mypy is killed" "FAIL  mypy --strict (rc=137)" "${rest[@]}"
  # The process that waits for the step is killed too: its parent is the only one left to say so.
  run_gate PROBE_MYPY='kill -KILL $PPID; sleep 0.2'
  expect_failed "the step is killed" "FAIL  mypy --strict (rc=137)" "${rest[@]}"
  printf 'exit 5\n' >> "$REPO/scripts/check-plugin.sh"
  run_gate
  expect_failed "the plugin check fails" "FAIL  plugin check (discovery, doctor, validate) (rc=5)" "${rest[@]:0:3}"

  # The folder of the plugin check cannot be made while the Desktop tests still run.
  new_repo
  python_test test_a "open(os.environ['TMPDIR'] + '/../../../plugin-check--discovery--doctor--validate-', 'w').close()"
  desktop_test "test('probe', async () => { await new Promise((done) => setTimeout(done, 60000)) })"
  commit_repo
  local before=$SECONDS
  run_gate
  expect_failed "setup fails late" "FAIL  step directory setup"
  [ "$((SECONDS - before))" -lt 30 ] || errs+=("setup fails late: the gate waited for the Desktop tests")
  [ -z "$(probe_processes)" ] || errs+=("setup fails late: still running:" "$(probe_processes)")
  finish_case "a failed or killed step fails the gate"
}

case_signals() {
  new_repo
  # A child in its own session, one that ignores TERM, one whose parent is gone, and a folder in /var/tmp.
  python_test test_a "note('made', tempfile.mkdtemp(prefix='probe-', dir='/var/tmp'))
subprocess.Popen(['sleep', '300'], start_new_session=True)
note('ready')
time.sleep(300)"
  python_test test_b "subprocess.Popen(['sh', '-c', 'trap \"\" TERM INT HUP; sleep 300; sleep 300'])
note('ready')
time.sleep(300)"
  python_test test_c "subprocess.run(['sh', '-c', 'setsid sleep 300 > /dev/null 2>&1 &'], check=True)
note('ready')
time.sleep(300)"
  desktop_test "test('probe', async () => {
  spawn('sleep', ['300'], { stdio: 'ignore' })
  fs.appendFileSync(process.env.PROBE_LOG + '/ready', 'desktop\n')
  await new Promise((done) => setTimeout(done, 300000))
})"
  commit_repo
  local name sig code waited rc left line
  for name in INT TERM HUP; do
    case "$name" in INT) code=130 ;; TERM) code=143 ;; HUP) code=129 ;; esac
    rm -f "$LOG"/*
    # Job control, so that the background gate does not ignore INT.
    set -m
    env "${GATE_ENV[@]}" SWARM_BOARD_GATE_TMP="$GATE" PROBE_LOG="$LOG" PROBE_MYPY="echo mypy >> '$LOG/ready'; sleep 300" \
      "$REPO/scripts/check.sh" > "$LOG/out" 2>&1 &
    gate_group=$!
    set +m
    waited=0
    until [ "$(wc -l 2>/dev/null < "$LOG/ready")" = 8 ] || [ "$waited" -ge 300 ]; do sleep 0.1; waited=$((waited + 1)); done
    [ "$waited" -lt 300 ] || errs+=("$name: not everything started: $(sort "$LOG/ready" 2>/dev/null | tr '\n' ' ')")
    sig=$SECONDS
    kill "-$name" "$gate_group"
    waited=0
    while pid_running "$gate_group" && [ "$waited" -lt 200 ]; do sleep 0.1; waited=$((waited + 1)); done
    rc=0
    if pid_running "$gate_group"; then errs+=("$name: the gate still runs after $((SECONDS - sig)) s"); else wait "$gate_group" || rc=$?; fi
    [ "$rc" -eq "$code" ] || errs+=("$name: expected exit $code, got $rc")
    [ "$(tail -1 "$LOG/out")" = "GATE FAILED" ] || errs+=("$name: last line: $(tail -1 "$LOG/out")")
    left="$(probe_processes)"
    [ -z "$left" ] || errs+=("$name: still running:" "$left")
    ! compgen -G "$GATE/run.*" > /dev/null || errs+=("$name: the run folder is still there")
    while IFS= read -r line; do
      [ ! -e "${line#* }" ] || errs+=("$name: folder left behind: $line")
    done < <(cat "$LOG/made" 2>/dev/null)
    # Nothing of a failed case may stay: end by pid what the gate left.
    while IFS= read -r line; do [ -z "$line" ] || kill -KILL "${line%% *}" 2>/dev/null; done <<< "$left"
    kill -KILL -- "-$gate_group" 2>/dev/null
    wait "$gate_group" 2>/dev/null
    gate_group=""
  done
  finish_case "INT, TERM and HUP leave no process and no folder"
}

# Most probes of one kind that ran at the same moment, from "<runtime> <start|end> <time>" lines.
most_at_once() {
  sort -k3,3n -k2,2 "$LOG/spans" | awk -v kind="$1" '
    kind != "all" && $1 != kind { next }
    { now += ($2 == "start") ? 1 : -1; if (now > most) most = now }
    END { print most + 0 }'
}

case_number_of_parts() {
  new_repo
  local file cpus bad
  for file in test_a test_b test_c test_d; do
    python_test "$file" "note('spans', 'start', time.time())
time.sleep(0.3)
note('spans', 'end', time.time())"
  done
  desktop_test "test('probe', async () => {
  fs.appendFileSync(process.env.PROBE_LOG + '/spans', 'desktop start ' + Date.now() / 1000 + '\n')
  await new Promise((done) => setTimeout(done, 300))
  fs.appendFileSync(process.env.PROBE_LOG + '/spans', 'desktop end ' + Date.now() / 1000 + '\n')
})"
  cp "$REPO/tests/desktop/probe.test.mjs" "$REPO/tests/desktop/second.test.mjs"
  commit_repo
  cpus="$(/usr/bin/python3 -I -c 'import os; print(*sorted(os.sched_getaffinity(0))[:4], sep=",")')"

  run_gate -- taskset -c "${cpus%%,*}"
  expect_ok "one CPU"
  [ "$(most_at_once all)" -eq 1 ] || errs+=("one CPU: $(most_at_once all) tests at once")

  rm "$LOG/spans"
  run_gate SWARM_BOARD_GATE_JOBS=1
  expect_ok "SWARM_BOARD_GATE_JOBS=1"
  [ "$(most_at_once all)" -eq 1 ] || errs+=("SWARM_BOARD_GATE_JOBS=1: $(most_at_once all) tests at once")

  if [ "$(tr ',' '\n' <<< "$cpus" | wc -l)" -eq 4 ]; then
    rm "$LOG/spans"
    run_gate SWARM_BOARD_GATE_JOBS=1000 -- taskset -c "$cpus"
    expect_ok "four CPUs"
    [ "$(most_at_once all)" -gt 1 ] || errs+=("four CPUs: nothing ran side by side")
    [ "$(most_at_once python3)" -le 4 ] && [ "$(most_at_once hermes)" -le 4 ] || errs+=("the setting raised the parts above the CPUs")
  fi
  for bad in 0 abc -1; do
    run_gate SWARM_BOARD_GATE_JOBS="$bad"
    expect_failed "SWARM_BOARD_GATE_JOBS=$bad" "FAIL  invalid SWARM_BOARD_GATE_JOBS: $bad"
    [[ "$OUT" != *"== Repo checks"* ]] || errs+=("SWARM_BOARD_GATE_JOBS=$bad: the checks ran")
  done
  finish_case "the number of parts follows the affinity and the setting"
}

ALL=(same_tests side_by_side own_folders tripwire broken_parts wrong_division broken_steps signals number_of_parts)
for name in "${@:-${ALL[@]}}"; do
  "case_$name"
done

printf '%d passed, %d failed\n' "$passed" "$failed"
[ "$failed" -eq 0 ]
