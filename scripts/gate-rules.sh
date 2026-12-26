#!/usr/bin/env bash
# Sourceable gate helpers: filename rules, test-count parsers,
# caller-relative path resolution, Node discovery, positive-integer validation,
# diff base verification, added-line extraction, TDD rule checks, and
# isolated Hermes home seeding.

secret_paths() {
  grep -E '(^|/)\.env(\.|$)|\.(db|db-journal|db-wal|db-shm|pem|key)$' \
    | grep -vE '(^|/)\.env\.example$' || true
}

unit_test_count() {
  sed -n 's/^Ran \([0-9]*\) tests\?.*/\1/p' | tail -1
}

desktop_test_count() {
  sed -n -E 's/^(ℹ|#) tests ([0-9]+)$/\2/p' | tail -1
}

resolve_caller_path() {
  local caller_pwd="$1" value="$2"
  [ -n "$value" ] || return 0
  case "$value" in
    /*)
      printf '%s\n' "$value"
      return 0
      ;;
  esac
  local joined
  if [ "$caller_pwd" = "/" ]; then
    joined="/$value"
  else
    joined="$caller_pwd/$value"
  fi
  if [ -d "$joined" ]; then
    (cd "$joined" 2>/dev/null && pwd -P) && return 0
  fi
  local parent base parent_abs
  parent="$(dirname "$joined")"
  base="$(basename "$joined")"
  if [ -d "$parent" ] && parent_abs="$(cd "$parent" 2>/dev/null && pwd -P)"; then
    if [ "$parent_abs" = "/" ]; then
      printf '/%s\n' "$base"
    else
      printf '%s/%s\n' "$parent_abs" "$base"
    fi
    return 0
  fi
  printf '%s\n' "$joined"
}

resolve_node_bin() {
  local caller_pwd="$1" override="${2:-}" candidate=""
  if [ -n "$override" ]; then
    candidate="$(resolve_caller_path "$caller_pwd" "$override")"
  else
    candidate="$(command -v node 2>/dev/null || true)"
  fi
  [ -n "$candidate" ] && [ -f "$candidate" ] && [ -x "$candidate" ] || return 1
  printf '%s\n' "$candidate"
}

validate_positive_int() {
  local value="${1:-}"
  [ -z "$value" ] && return 0
  case "$value" in
    *[!0123456789]*|0*) return 1 ;;
    *) return 0 ;;
  esac
}

verify_diff_base() {
  local base_ref="${1:-}"
  [ -n "$base_ref" ] && git rev-parse --verify --quiet "${base_ref}^{commit}" >/dev/null 2>&1
}

added_lines() {
  local base_ref="$1" all_flag="$2"
  shift 2
  local p f norm_p
  if [ "$all_flag" -eq 1 ]; then
    for p in "$@"; do
      [ -e "$p" ] || continue
      find "$p" -type f -print0 2>/dev/null | xargs -0 -r sed 's/^/+/' --
    done
    return 0
  fi

  git diff --no-ext-diff --no-color "$base_ref" -- "$@" \
    | awk '
        /^diff --/ { in_hunk = 0; next }
        /^@@ / { in_hunk = 1; next }
        in_hunk && /^\+/ { print }
      '

  while IFS= read -r -d '' f; do
    [ -f "$f" ] || continue
    for p in "$@"; do
      norm_p="$p"
      while [ "${norm_p%/}" != "$norm_p" ]; do norm_p="${norm_p%/}"; done
      if [ "$f" = "$norm_p" ] || [[ "$f" == "$norm_p"/* ]]; then
        sed 's/^/+/' -- "$f"
        break
      fi
    done
  done < <(git ls-files -z --others --exclude-standard 2>/dev/null)
}

tdd_violations() {
  local changed py_code py_tests desktop_code desktop_tests msg=""
  changed="$(cat)"
  py_code="$(printf '%s\n' "$changed" | grep -E '^(swarm_board/.*|__init__)\.py$' || true)"
  py_tests="$(printf '%s\n' "$changed" | grep -E '^tests/.*\.py$' || true)"
  desktop_code="$(printf '%s\n' "$changed" | grep -E '^desktop/plugin\.js$' || true)"
  desktop_tests="$(printf '%s\n' "$changed" | grep -E '^tests/desktop/.*\.mjs$' || true)"
  if [ -n "$py_code" ] && [ -z "$py_tests" ]; then
    msg="plugin code changed without any test change:
$py_code"
  fi
  if [ -n "$desktop_code" ] && [ -z "$desktop_tests" ]; then
    msg="${msg:+${msg}
}desktop plugin code changed without any desktop test change:
$desktop_code"
  fi
  [ -n "$msg" ] && printf '%s\n' "$msg" || true
}

seed_isolated_hermes_home() {
  local home_dir="${1:-}"
  [ -n "$home_dir" ] || return 1
  local real_home
  real_home="$(cd "$home_dir" 2>/dev/null && pwd -P)" || return 1

  if [ -n "${HOME:-}" ]; then
    local raw_home_env="$HOME" raw_target="$home_dir" raw_hermes real_hermes
    while [ "${raw_home_env%/}" != "$raw_home_env" ] && [ "$raw_home_env" != "/" ]; do
      raw_home_env="${raw_home_env%/}"
    done
    while [ "${raw_target%/}" != "$raw_target" ] && [ "$raw_target" != "/" ]; do
      raw_target="${raw_target%/}"
    done
    if [ "$raw_home_env" = "/" ]; then
      raw_hermes="/.hermes"
    else
      raw_hermes="$raw_home_env/.hermes"
    fi
    case "$raw_target" in
      "$raw_hermes"|"$raw_hermes"/*) return 1 ;;
    esac
    case "$real_home" in
      "$raw_hermes"|"$raw_hermes"/*) return 1 ;;
    esac
    if [ -d "$raw_hermes" ] && real_hermes="$(cd "$raw_hermes" 2>/dev/null && pwd -P)"; then
      case "$real_home" in
        "$real_hermes"|"$real_hermes"/*) return 1 ;;
      esac
    elif [ -d "$raw_home_env" ] && real_hermes="$(cd "$raw_home_env" 2>/dev/null && pwd -P)"; then
      if [ "$real_hermes" = "/" ]; then
        real_hermes="/.hermes"
      else
        real_hermes="$real_hermes/.hermes"
      fi
      case "$real_home" in
        "$real_hermes"|"$real_hermes"/*) return 1 ;;
      esac
    fi
  fi

  case "$real_home" in
    /var/tmp/?*) ;;
    *) return 1 ;;
  esac

  if [ -e "$real_home/config.yaml" ] || [ -L "$real_home/config.yaml" ]; then
    return 0
  fi
  printf 'security:\n  allow_lazy_installs: false\n' > "$real_home/config.yaml"
}
