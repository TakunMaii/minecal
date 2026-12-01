#!/usr/bin/env bash
#
# Check that the numbers in the documentation match reality.
#
# WHY THIS EXISTS
#
# Test counts appear in the README and in docs/, and they go stale the moment a
# test is added. Stale numbers are worse than no numbers: a reader who spots
# "147 tests" next to a run that prints 150 stops trusting the rest of the
# document, and the whole point of these files is to be trustworthy about what has
# and has not been verified.
#
# This was written after exactly that happened — the README said 132 while the
# suites reported 150.
#
# It measures the real values and compares them against the claims. The
# per-suite browser counts are read from the JSON reports each suite writes, so
# this costs nothing when those have just been run, and reports them as unknown
# rather than guessing when they have not.
#
# Usage:  ./scripts/check-docs.sh
# Exit:   0 when every claim matches, 1 otherwise.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

problems=0
note() { printf '  %s\n' "$1"; }
ok()   { printf '\033[32m ok \033[0m %s\n' "$1"; }
bad()  { printf '\033[31mFAIL\033[0m %s\n' "$1" >&2; problems=$((problems + 1)); }

echo "Checking that documented numbers match the real ones"
echo

# ---------------------------------------------------------------------------
# TypeScript test total
# ---------------------------------------------------------------------------
# Run the suites and sum them, rather than trusting a previous run.
printf '  running the test suites...\n'
total="$(./scripts/npmw.sh run test 2>&1 | grep -oE 'Tests +[0-9]+ passed' | awk '{s += $2} END {print s + 0}')"
note "measured total: $total"

readme_claim="$(grep -oE '[0-9]+ TypeScript tests' README.md | grep -oE '[0-9]+' | head -1)"
if [ -z "$readme_claim" ]; then
  bad "README.md has no 'N TypeScript tests' claim"
elif [ "$readme_claim" = "$total" ]; then
  ok "README.md claims $readme_claim TypeScript tests, which matches"
else
  bad "README.md claims $readme_claim TypeScript tests but the suites report $total"
fi

# ---------------------------------------------------------------------------
# Rust tests
# ---------------------------------------------------------------------------
rust_total="$(cd packages/app/src-tauri && CARGO_HOME="$ROOT/.cargo-home" cargo test 2>&1 \
  | grep -oE 'test result: ok\. [0-9]+ passed' | awk '{s += $4} END {print s + 0}')"
note "measured Rust total: $rust_total"
rust_claim="$(grep -oE '[0-9]+ Rust tests' README.md | grep -oE '[0-9]+' | head -1)"
if [ -z "$rust_claim" ]; then
  bad "README.md has no 'N Rust tests' claim"
elif [ "$rust_claim" = "$rust_total" ]; then
  ok "README.md claims $rust_claim Rust tests, which matches"
else
  bad "README.md claims $rust_claim Rust tests but cargo reports $rust_total"
fi

# ---------------------------------------------------------------------------
# Browser end-to-end totals, from the JSON reports each suite writes
# ---------------------------------------------------------------------------
# The forwarded-server suites and the public-URL suite are reported separately:
# one proves the app and the sync protocol, the other proves the deployed path a
# phone actually takes. They are different claims, and merging them into one
# figure would make a stale number harder to attribute.
sum_reports() {
  local total=0
  local suite report n
  for suite in "$@"; do
    report="artifacts/e2e-$suite.json"
    if [ ! -f "$report" ]; then
      printf 'unknown'
      return
    fi
    n="$(python3 -c "
import json
d = json.load(open('$report'))
print(d.get('passed', 0) + d.get('failed', 0))
" 2>/dev/null || echo 0)"
    total=$((total + n))
  done
  printf '%s' "$total"
}

check_total() {
  local label="$1" claim_pattern="$2" keys="$3"
  local measured
  measured="$(sum_reports $keys)"
  if [ "$measured" = "unknown" ]; then
    note "$label report absent; skipping that claim (run the suite to check it)"
    return
  fi
  note "measured $label total: $measured"
  local claim
  claim="$(grep -oE "[0-9]+ $claim_pattern" README.md | grep -oE '^[0-9]+' | head -1)"
  if [ -z "$claim" ]; then
    bad "README.md has no '$claim_pattern' claim"
  elif [ "$claim" = "$measured" ]; then
    ok "README.md claims $claim $claim_pattern, which matches"
  else
    bad "README.md claims $claim $claim_pattern but the reports total $measured"
  fi
}

check_total "browser" "browser end-to-end checks" "deployed interactions recurrence live-sync recovery offline"
check_total "public-URL" "public-URL checks" "public"

# ---------------------------------------------------------------------------
# The artefact count, which is a fact about the build rather than a measurement
# ---------------------------------------------------------------------------
artifact_claim="$(grep -oE '[0-9]+ artifacts verified fresh' README.md | grep -oE '[0-9]+' | head -1)"
if [ "$artifact_claim" = "5" ]; then
  ok "docs claim 5 verified artifact locations, matching what verify-artifacts.sh checks"
else
  bad "docs claim ${artifact_claim:-nothing} artifact locations; verify-artifacts.sh checks 5"
fi

echo
if [ "$problems" -eq 0 ]; then
  printf '\033[32mAll documented numbers match.\033[0m\n'
  exit 0
fi
printf '\033[31m%d documented number(s) are wrong.\033[0m\n' "$problems" >&2
exit 1
