#!/usr/bin/env bash
# Gate diff-rule tests on throwaway git repositories (Slice F).
# Usage: TMPDIR=/var/tmp/... bash tests/gate/diff.sh
set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd -P)"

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

SCRATCH="$(mktemp -d "$TMPDIR_REAL/swarm-board-diff-test.XXXXXX")" || fail_env "mktemp failed"

cleanup_scratch() {
  if [ -n "${SCRATCH:-}" ]; then
    case "$SCRATCH" in
      /var/tmp/?*)
        chmod -R u+w "$SCRATCH" 2>/dev/null || true
        rm -rf "$SCRATCH"
        ;;
    esac
  fi
}

handle_test_signal() {
  local sig="$1"
  trap - EXIT INT TERM
  cleanup_scratch
  exit "$((128 + sig))"
}

trap cleanup_scratch EXIT
trap 'handle_test_signal 2' INT
trap 'handle_test_signal 15' TERM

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

last_line() {
  printf '%s\n' "$1" | tail -1
}

# Extract only the 6-space-indented detail lines under a matching FAIL rule line.
rule_detail_lines() {
  local out="$1"
  local header_re="$2"
  printf '%s\n' "$out" | awk -v re="$header_re" '
    capture && /^      / { print; next }
    capture { capture = 0 }
    $0 ~ re { capture = 1 }
  '
}

init_git_repo() {
  local repo="$1"
  git -c init.defaultBranch=main -C "$repo" init -q
  git -C "$repo" config user.name "Gate Test"
  git -C "$repo" config user.email "gate-test@example.invalid"
  git -C "$repo" config commit.gpgsign false
}

# Build a minimal throwaway git repository with this worktree's check.sh and gate-rules.sh.
make_minimal_repo() {
  local repo="$1"
  mkdir -p "$repo/scripts" "$repo/swarm_board" "$repo/desktop" "$repo/tests/desktop" "$repo/skills"
  cp -p "$REPO_ROOT/scripts/check.sh" "$repo/scripts/check.sh"
  cp -p "$REPO_ROOT/scripts/gate-rules.sh" "$repo/scripts/gate-rules.sh"

  cat > "$repo/__init__.py" <<'EOF'
"""Stub plugin entry point."""
EOF
  cat > "$repo/swarm_board/__init__.py" <<'EOF'
"""Stub package."""
EOF
  cat > "$repo/swarm_board/mod.py" <<'EOF'
VALUE = 1
EOF
  cat > "$repo/desktop/plugin.js" <<'EOF'
export default function register() {
  return 1
}
EOF
  : > "$repo/tests/__init__.py"
  cat > "$repo/tests/test_mod.py" <<'EOF'
VALUE = 1
EOF
  cat > "$repo/tests/desktop/pane.test.mjs" <<'EOF'
export const ok = true
EOF
  cat > "$repo/skills/guide.md" <<'EOF'
# Guide
Clean skill instructions.
EOF

  init_git_repo "$repo"
  git -C "$repo" add -A
  git -C "$repo" commit -q -m "base"
  git -C "$repo" rev-parse HEAD
}

# Execute the actual `== AGENTS.md rules` through `GATE OK`/`GATE FAILED` block
# of the copied scripts/check.sh inside a throwaway git repository.
run_diff_rules() {
  local repo="$1"
  local base_ref="$2"
  local runner="$SCRATCH/run-diff-block.sh"
  local block
  block="$(sed -n '/^echo "== AGENTS\.md rules"/,$p' "$repo/scripts/check.sh")"
  if [ -z "$block" ]; then
    printf 'FAIL  could not extract AGENTS.md rules block from scripts/check.sh\n'
    return 1
  fi
  {
    cat <<'EOF'
#!/usr/bin/env bash
set -u
source scripts/gate-rules.sh
failed=0
elapsed_line() { printf 'total 0.0 s\n'; }
rule() {
  if [ -z "$2" ]; then
    echo "ok    $1"
  else
    echo "FAIL  $1"
    printf '%s\n' "$2" | sed 's/^/      /'
    failed=1
  fi
}
EOF
    printf '%s\n' "$block"
  } > "$runner"
  (cd "$repo" && env SWARM_BOARD_BASE="$base_ref" bash "$runner") 2>&1
}

# Case 1: TDD rule covers desktop/plugin.js -> tests/desktop/*.mjs and keeps Python TDD working.
case_1_tdd_rule() {
  local name="case 1: TDD rule covers desktop/plugin.js and Python plugin code"
  local errs=()
  local repo base out rc detail

  # 1a: desktop/plugin.js changed with no tests/desktop/*.mjs change -> FAIL listing desktop/plugin.js.
  repo="$SCRATCH/case1a"
  base="$(make_minimal_repo "$repo")"
  printf '// update\n' >> "$repo/desktop/plugin.js"
  rc=0
  out="$(run_diff_rules "$repo" "$base")" || rc=$?
  detail="$(rule_detail_lines "$out" '^FAIL  TDD:')"
  if [ "$rc" -eq 0 ]; then
    errs+=("1a: expected non-zero exit when desktop/plugin.js changed without desktop test")
  fi
  if [ "$(last_line "$out")" != "GATE FAILED" ]; then
    errs+=("1a: expected GATE FAILED, got '$(last_line "$out")'")
  fi
  if ! printf '%s\n' "$out" | grep -Eq '^FAIL  TDD:'; then
    errs+=("1a: missing 'FAIL  TDD:' line")
  fi
  if ! printf '%s\n' "$detail" | grep -Fq 'desktop/plugin.js'; then
    errs+=("1a: TDD failure detail did not list desktop/plugin.js")
  fi

  # 1b: desktop/plugin.js + tests/desktop/*.mjs changed -> PASS.
  repo="$SCRATCH/case1b"
  base="$(make_minimal_repo "$repo")"
  printf '// update\n' >> "$repo/desktop/plugin.js"
  printf '// test update\n' >> "$repo/tests/desktop/pane.test.mjs"
  rc=0
  out="$(run_diff_rules "$repo" "$base")" || rc=$?
  if [ "$rc" -ne 0 ]; then
    errs+=("1b: expected exit 0 when desktop/plugin.js and tests/desktop/*.mjs changed (rc=$rc)")
  fi
  if [ "$(last_line "$out")" != "GATE OK" ]; then
    errs+=("1b: expected GATE OK, got '$(last_line "$out")'")
  fi
  if ! printf '%s\n' "$out" | grep -Eq '^ok    TDD:'; then
    errs+=("1b: missing 'ok    TDD:' line")
  fi

  # 1c: desktop/plugin.js + tests/test_mod.py (Python test only) -> STILL FAIL listing desktop/plugin.js.
  repo="$SCRATCH/case1c"
  base="$(make_minimal_repo "$repo")"
  printf '// update\n' >> "$repo/desktop/plugin.js"
  printf 'VALUE = 2\n' >> "$repo/tests/test_mod.py"
  rc=0
  out="$(run_diff_rules "$repo" "$base")" || rc=$?
  detail="$(rule_detail_lines "$out" '^FAIL  TDD:')"
  if [ "$rc" -eq 0 ] || ! printf '%s\n' "$out" | grep -Eq '^FAIL  TDD:'; then
    errs+=("1c: expected TDD failure when only a Python test changed for desktop/plugin.js")
  elif ! printf '%s\n' "$detail" | grep -Fq 'desktop/plugin.js'; then
    errs+=("1c: TDD failure detail did not list desktop/plugin.js")
  fi

  # 1d: Python plugin code without tests/*.py -> FAIL listing swarm_board/mod.py.
  repo="$SCRATCH/case1d"
  base="$(make_minimal_repo "$repo")"
  printf 'VALUE = 2\n' >> "$repo/swarm_board/mod.py"
  rc=0
  out="$(run_diff_rules "$repo" "$base")" || rc=$?
  detail="$(rule_detail_lines "$out" '^FAIL  TDD:')"
  if [ "$rc" -eq 0 ] || ! printf '%s\n' "$out" | grep -Eq '^FAIL  TDD:'; then
    errs+=("1d: expected TDD failure when swarm_board/mod.py changed without Python test")
  elif ! printf '%s\n' "$detail" | grep -Fq 'swarm_board/mod.py'; then
    errs+=("1d: TDD failure detail did not list swarm_board/mod.py")
  fi

  # 1e: Python plugin code + tests/*.py -> PASS.
  repo="$SCRATCH/case1e"
  base="$(make_minimal_repo "$repo")"
  printf 'VALUE = 2\n' >> "$repo/swarm_board/mod.py"
  printf 'VALUE = 2\n' >> "$repo/tests/test_mod.py"
  rc=0
  out="$(run_diff_rules "$repo" "$base")" || rc=$?
  if [ "$rc" -ne 0 ] || [ "$(last_line "$out")" != "GATE OK" ] || ! printf '%s\n' "$out" | grep -Eq '^ok    TDD:'; then
    errs+=("1e: expected GATE OK when swarm_board/mod.py and tests/test_mod.py changed (rc=$rc)")
  fi

  if [ "${#errs[@]}" -eq 0 ]; then
    record_ok "$name"
  else
    record_fail "$name" "${errs[@]}"
  fi
}

# Case 2: Added antigravity and /root/.hermes lines in desktop/plugin.js each fail their scan.
case_2_desktop_scans() {
  local name="case 2: antigravity and real Hermes home scans cover desktop/plugin.js"
  local errs=()
  local repo base out rc detail

  # 2a: antigravity in desktop/plugin.js -> fails behavior-only scan (with desktop test present so TDD passes).
  repo="$SCRATCH/case2a"
  base="$(make_minimal_repo "$repo")"
  printf 'const banned = "antigravity"\n' >> "$repo/desktop/plugin.js"
  printf '// test\n' >> "$repo/tests/desktop/pane.test.mjs"
  rc=0
  out="$(run_diff_rules "$repo" "$base")" || rc=$?
  detail="$(rule_detail_lines "$out" '^FAIL  behavior-only:')"
  if [ "$rc" -eq 0 ] || [ "$(last_line "$out")" != "GATE FAILED" ]; then
    errs+=("2a: expected GATE FAILED for antigravity in desktop/plugin.js (rc=$rc)")
  fi
  if ! printf '%s\n' "$out" | grep -Eq '^ok    TDD:'; then
    errs+=("2a: expected TDD to pass when desktop test also changed")
  fi
  if ! printf '%s\n' "$out" | grep -Eq '^FAIL  behavior-only:.*desktop/plugin\.js'; then
    errs+=("2a: missing 'FAIL  behavior-only: ... desktop/plugin.js' line")
  fi
  if ! printf '%s\n' "$detail" | grep -Fq 'antigravity'; then
    errs+=("2a: behavior-only failure detail did not include antigravity line")
  fi
  if ! printf '%s\n' "$out" | grep -Eq '^ok    .*real Hermes home'; then
    errs+=("2a: expected real Hermes home scan to remain ok")
  fi

  # 2b: /root/.hermes in desktop/plugin.js -> fails real Hermes home scan.
  repo="$SCRATCH/case2b"
  base="$(make_minimal_repo "$repo")"
  printf 'const home = "/root/.hermes/state"\n' >> "$repo/desktop/plugin.js"
  printf '// test\n' >> "$repo/tests/desktop/pane.test.mjs"
  rc=0
  out="$(run_diff_rules "$repo" "$base")" || rc=$?
  detail="$(rule_detail_lines "$out" '^FAIL  .*real Hermes home')"
  if [ "$rc" -eq 0 ] || [ "$(last_line "$out")" != "GATE FAILED" ]; then
    errs+=("2b: expected GATE FAILED for /root/.hermes in desktop/plugin.js (rc=$rc)")
  fi
  if ! printf '%s\n' "$out" | grep -Eq '^ok    TDD:'; then
    errs+=("2b: expected TDD to pass when desktop test also changed")
  fi
  if ! printf '%s\n' "$out" | grep -Eq '^FAIL  .*desktop/plugin\.js.*real Hermes home'; then
    errs+=("2b: missing 'FAIL  ... desktop/plugin.js ... real Hermes home' line")
  fi
  if ! printf '%s\n' "$detail" | grep -Fq '/root/.hermes'; then
    errs+=("2b: real Hermes home failure detail did not include /root/.hermes line")
  fi
  if ! printf '%s\n' "$out" | grep -Eq '^ok    behavior-only:'; then
    errs+=("2b: expected behavior-only scan to remain ok")
  fi

  if [ "${#errs[@]}" -eq 0 ]; then
    record_ok "$name"
  else
    record_fail "$name" "${errs[@]}"
  fi
}

# Case 3: Untracked file with spaces fails once; sibling prefix skills-old does not hit.
case_3_untracked_files() {
  local name="case 3: untracked skills/my file.md hits once; skills-old/x.md does not hit"
  local errs=()
  local repo base out rc detail line_count hit_count

  # 3a: untracked skills/my file.md containing sidecar_sdk -> fails once (exactly 1 hit line).
  repo="$SCRATCH/case3a"
  base="$(make_minimal_repo "$repo")"
  printf 'import sidecar_sdk\n' > "$repo/skills/my file.md"
  rc=0
  out="$(run_diff_rules "$repo" "$base")" || rc=$?
  detail="$(rule_detail_lines "$out" '^FAIL  behavior-only:')"
  line_count="$(printf '%s\n' "$detail" | sed '/^$/d' | wc -l | tr -d ' ')"
  hit_count="$(printf '%s\n' "$detail" | grep -c 'sidecar_sdk' || true)"
  if [ "$rc" -eq 0 ] || [ "$(last_line "$out")" != "GATE FAILED" ]; then
    errs+=("3a: expected GATE FAILED for untracked 'skills/my file.md' (rc=$rc)")
  fi
  if ! printf '%s\n' "$out" | grep -Eq '^FAIL  behavior-only:'; then
    errs+=("3a: missing 'FAIL  behavior-only:' line")
  fi
  if [ "$line_count" -ne 1 ] || [ "$hit_count" -ne 1 ]; then
    errs+=("3a: expected exactly 1 hit line for 'skills/my file.md', got lines=$line_count hits=$hit_count")
  fi
  if printf '%s\n' "$out" | grep -Fq 'No such file or directory'; then
    errs+=("3a: unexpected word-splitting error in output")
  fi

  # 3b: untracked skills-old/x.md containing sidecar_sdk -> does NOT hit.
  repo="$SCRATCH/case3b"
  base="$(make_minimal_repo "$repo")"
  mkdir -p "$repo/skills-old"
  printf 'import sidecar_sdk\n' > "$repo/skills-old/x.md"
  rc=0
  out="$(run_diff_rules "$repo" "$base")" || rc=$?
  if [ "$rc" -ne 0 ] || [ "$(last_line "$out")" != "GATE OK" ]; then
    errs+=("3b: expected GATE OK for untracked skills-old/x.md (rc=$rc)")
  fi
  if ! printf '%s\n' "$out" | grep -Eq '^ok    behavior-only:'; then
    errs+=("3b: expected 'ok    behavior-only:' for untracked skills-old/x.md")
  fi

  if [ "${#errs[@]}" -eq 0 ]; then
    record_ok "$name"
  else
    record_fail "$name" "${errs[@]}"
  fi
}

# Case 4: Added ++antigravity and +++ antigravity hit; clean skills/antigravity-notes.md does not.
case_4_plus_plus_lines() {
  local name="case 4: added ++ and +++ content lines hit; clean banned-name file does not"
  local errs=()
  local repo base out rc detail

  # 4a: added content line ++antigravity in tracked file -> hits.
  repo="$SCRATCH/case4a"
  base="$(make_minimal_repo "$repo")"
  printf '++antigravity\n' >> "$repo/skills/guide.md"
  rc=0
  out="$(run_diff_rules "$repo" "$base")" || rc=$?
  detail="$(rule_detail_lines "$out" '^FAIL  behavior-only:')"
  if [ "$rc" -eq 0 ] || [ "$(last_line "$out")" != "GATE FAILED" ]; then
    errs+=("4a: expected GATE FAILED for added '++antigravity' line (rc=$rc)")
  fi
  if ! printf '%s\n' "$out" | grep -Eq '^FAIL  behavior-only:'; then
    errs+=("4a: missing 'FAIL  behavior-only:' line")
  fi
  if ! printf '%s\n' "$detail" | grep -Fq '++antigravity'; then
    errs+=("4a: behavior-only failure detail did not include '++antigravity'")
  fi

  # 4b: added content line +++ antigravity in tracked file -> hits.
  repo="$SCRATCH/case4b"
  base="$(make_minimal_repo "$repo")"
  printf '+++ antigravity\n' >> "$repo/skills/guide.md"
  rc=0
  out="$(run_diff_rules "$repo" "$base")" || rc=$?
  detail="$(rule_detail_lines "$out" '^FAIL  behavior-only:')"
  if [ "$rc" -eq 0 ] || [ "$(last_line "$out")" != "GATE FAILED" ]; then
    errs+=("4b: expected GATE FAILED for added '+++ antigravity' line (rc=$rc)")
  fi
  if ! printf '%s\n' "$out" | grep -Eq '^FAIL  behavior-only:'; then
    errs+=("4b: missing 'FAIL  behavior-only:' line")
  fi
  if ! printf '%s\n' "$detail" | grep -Fq '+++ antigravity'; then
    errs+=("4b: behavior-only failure detail did not include '+++ antigravity'")
  fi

  # 4c: clean file named skills/antigravity-notes.md in git diff -> does NOT hit.
  repo="$SCRATCH/case4c"
  base="$(make_minimal_repo "$repo")"
  printf 'Clean documentation note only.\n' > "$repo/skills/antigravity-notes.md"
  git -C "$repo" add skills/antigravity-notes.md
  rc=0
  out="$(run_diff_rules "$repo" "$base")" || rc=$?
  if [ "$rc" -ne 0 ] || [ "$(last_line "$out")" != "GATE OK" ]; then
    errs+=("4c: expected GATE OK for clean file skills/antigravity-notes.md (rc=$rc)")
  fi
  if ! printf '%s\n' "$out" | grep -Eq '^ok    behavior-only:'; then
    errs+=("4c: expected 'ok    behavior-only:' for clean file skills/antigravity-notes.md")
  fi

  if [ "${#errs[@]}" -eq 0 ]; then
    record_ok "$name"
  else
    record_fail "$name" "${errs[@]}"
  fi
}

# Case 5: Unresolvable SWARM_BOARD_BASE fails explicitly and skips vacuous diff rules.
case_5_bad_base() {
  local name="case 5: unresolvable SWARM_BOARD_BASE fails and skips diff rules"
  local errs=()
  local repo base out rc

  repo="$SCRATCH/case5"
  base="$(make_minimal_repo "$repo")"
  rc=0
  out="$(run_diff_rules "$repo" "does-not-exist")" || rc=$?
  if [ "$rc" -eq 0 ]; then
    errs+=("expected non-zero exit for SWARM_BOARD_BASE=does-not-exist")
  fi
  if ! printf '%s\n' "$out" | grep -Fxq "FAIL  base 'does-not-exist' does not resolve"; then
    errs+=("missing exact line: FAIL  base 'does-not-exist' does not resolve")
  fi
  if [ "$(last_line "$out")" != "GATE FAILED" ]; then
    errs+=("expected GATE FAILED, got '$(last_line "$out")'")
  fi
  if printf '%s\n' "$out" | grep -Eq '^ok    TDD:'; then
    errs+=("vacuous 'ok    TDD:' printed despite unresolvable base")
  fi
  if printf '%s\n' "$out" | grep -Eq '^ok    '; then
    errs+=("vacuous 'ok    ...' rule ran despite unresolvable base")
  fi

  if [ "${#errs[@]}" -eq 0 ]; then
    record_ok "$name"
  else
    record_fail "$name" "${errs[@]}"
  fi
}

# Case 6: Unchanged copy of this worktree's tracked tree passes every rule against its first commit.
case_6_unchanged_worktree() {
  local name="case 6: unchanged copy of tracked tree passes every rule against first commit"
  local errs=()
  local copy="$SCRATCH/case6-tree"
  local first out rc

  mkdir -p "$copy"
  git -C "$REPO_ROOT" ls-files -z | tar -C "$REPO_ROOT" --null -T - -cf - | tar -C "$copy" -xf -
  init_git_repo "$copy"
  git -C "$copy" add -A
  git -C "$copy" commit -q -m "first"
  first="$(git -C "$copy" rev-parse HEAD)"

  rc=0
  out="$(run_diff_rules "$copy" "$first")" || rc=$?
  if [ "$rc" -ne 0 ]; then
    errs+=("expected exit 0 on unchanged tracked tree copy, got rc=$rc")
  fi
  if [ "$(last_line "$out")" != "GATE OK" ]; then
    errs+=("expected GATE OK, got '$(last_line "$out")'")
  fi
  if printf '%s\n' "$out" | grep -Eq '^FAIL  '; then
    errs+=("unexpected FAIL line on unchanged tracked tree copy")
  fi
  if ! printf '%s\n' "$out" | grep -Eq '^ok    TDD:'; then
    errs+=("missing 'ok    TDD:'")
  fi
  if ! printf '%s\n' "$out" | grep -Fxq 'ok    no secrets or local databases in the change'; then
    errs+=("missing 'ok    no secrets or local databases in the change'")
  fi
  if ! printf '%s\n' "$out" | grep -Eq '^ok    .*real Hermes home$'; then
    errs+=("missing ok line for real Hermes home scan")
  fi
  if ! printf '%s\n' "$out" | grep -Fxq 'ok    unit tests do not call gh, ssh or curl'; then
    errs+=("missing 'ok    unit tests do not call gh, ssh or curl'")
  fi
  if ! printf '%s\n' "$out" | grep -Eq '^ok    behavior-only:'; then
    errs+=("missing 'ok    behavior-only:'")
  fi

  if [ "${#errs[@]}" -eq 0 ]; then
    record_ok "$name"
  else
    record_fail "$name" "${errs[@]}"
  fi
}

case_1_tdd_rule
case_2_desktop_scans
case_3_untracked_files
case_4_plus_plus_lines
case_5_bad_base
case_6_unchanged_worktree

printf '%d passed, %d failed\n' "$passed" "$failed"
[ "$failed" -eq 0 ]
