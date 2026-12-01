#!/usr/bin/env bash
#
# End-to-end smoke test for the real server.
#
# Starts the built server against a throwaway database with the built frontend
# mounted, then exercises the things that must work in production: health,
# authentication, op push and acknowledgement, stats, the PWA assets, and the
# single-page-app deep-link fallback.
#
# This is deliberately a shell script rather than a unit test: it runs the actual
# `node src/index.ts` entry point and talks to it over a real socket, so it also
# catches wiring mistakes the in-process tests cannot see.
#
# Usage:  ./scripts/smoke.sh
# Exit:   0 on success, 1 on the first failed check.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${SMOKE_PORT:-18477}"
TOKEN="smoke-test-token-1234567890abcdef"
WORKDIR="$(mktemp -d)"
SERVER_PID=""

cleanup() {
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  rm -rf "$WORKDIR"
}
trap cleanup EXIT

fail() {
  printf '\033[31mFAIL\033[0m %s\n' "$1" >&2
  if [ -f "$WORKDIR/server.log" ]; then
    printf '\n--- server log (tail) ---\n' >&2
    tail -30 "$WORKDIR/server.log" >&2 || true
  fi
  exit 1
}

pass() { printf '\033[32m ok \033[0m %s\n' "$1"; }

# The frontend must be built, since the server serves it in production.
if [ ! -f "$ROOT/packages/app/dist/index.html" ]; then
  printf 'Building the frontend first...\n'
  (cd "$ROOT" && ./scripts/npmw.sh run build -w @minecal/app >/dev/null)
fi

printf 'Starting the server on port %s...\n' "$PORT"
MINECAL_TOKEN="$TOKEN" \
MINECAL_PORT="$PORT" \
MINECAL_DB="$WORKDIR/minecal.db" \
MINECAL_STATIC_DIR="$ROOT/packages/app/dist" \
MINECAL_LOG_LEVEL=info \
  node "$ROOT/packages/server/src/index.ts" >"$WORKDIR/server.log" 2>&1 &
SERVER_PID=$!

# Wait for the port to answer rather than sleeping a fixed amount.
for _ in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then break; fi
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then fail "the server exited during startup"; fi
  sleep 0.25
done

BASE="http://127.0.0.1:$PORT"
AUTH=(-H "authorization: Bearer $TOKEN")

# -- health -------------------------------------------------------------------
HEALTH="$(curl -fsS "$BASE/api/health")" || fail "health endpoint unreachable"
echo "$HEALTH" | grep -q '"ok":true' || fail "health did not report ok: $HEALTH"
pass "health reports ok"

# -- authentication -----------------------------------------------------------
CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/api/sync" \
  -H 'content-type: application/json' -d '{"deviceId":"x","sinceSeq":0,"ops":[]}')"
[ "$CODE" = "401" ] || fail "an unauthenticated sync returned $CODE, expected 401"
pass "sync requires authentication"

CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/api/sync" \
  "${AUTH[@]}" -H 'content-type: application/json' \
  -d '{"deviceId":"x","sinceSeq":0,"ops":[]}')"
[ "$CODE" = "200" ] || fail "an authenticated sync returned $CODE, expected 200"
pass "a valid token is accepted"

# -- push and acknowledge -----------------------------------------------------
RESP="$(curl -fsS -X POST "$BASE/api/sync" "${AUTH[@]}" -H 'content-type: application/json' -d '{
  "deviceId":"smoke",
  "sinceSeq":0,
  "ops":[{
    "opId":"smoke-op-1","deviceId":"smoke","entity":"task","entityId":"smoke-task-1",
    "ts":1000,
    "fields":{"title":"Smoke test","notes":"","completed":false,"date":"2026-12-01",
              "time":null,"color":null,"recurrence":null,"sortOrder":1024,"deletedAt":null}
  }]
}')" || fail "pushing an op failed"

echo "$RESP" | grep -q '"acked":\["smoke-op-1"\]' || fail "the op was not acknowledged: $RESP"
echo "$RESP" | grep -q '"lastSeq":1' || fail "the sequence did not advance: $RESP"
pass "an op is stored and acknowledged"

# -- idempotency --------------------------------------------------------------
RESP2="$(curl -fsS -X POST "$BASE/api/sync" "${AUTH[@]}" -H 'content-type: application/json' -d '{
  "deviceId":"smoke","sinceSeq":1,
  "ops":[{"opId":"smoke-op-1","deviceId":"smoke","entity":"task","entityId":"smoke-task-1",
          "ts":1000,"fields":{"title":"Smoke test"}}]
}')" || fail "replaying an op failed"

echo "$RESP2" | grep -q '"acked":\["smoke-op-1"\]' || fail "the replay was not acked: $RESP2"
STATS="$(curl -fsS "$BASE/api/stats" "${AUTH[@]}")"
echo "$STATS" | grep -q '"ops":1' || fail "the replay duplicated the op: $STATS"
pass "a replayed op is idempotent"

# -- PWA assets ---------------------------------------------------------------
for path in / /manifest.webmanifest /sw.js /icon.svg /icon-192.png /icon-512.png; do
  CODE="$(curl -s -o /dev/null -w '%{http_code}' "$BASE$path")"
  [ "$CODE" = "200" ] || fail "$path returned $CODE, expected 200"
done
pass "the PWA shell and its assets are served"

# -- single-page app routing --------------------------------------------------
CODE="$(curl -s -o /dev/null -w '%{http_code}' "$BASE/some/deep/route")"
[ "$CODE" = "200" ] || fail "a deep link returned $CODE, expected the app shell"
CODE="$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/does-not-exist" "${AUTH[@]}")"
[ "$CODE" = "404" ] || fail "an unknown API route returned $CODE, expected 404"
pass "deep links serve the app and unknown API routes 404"

# -- persistence across restart ----------------------------------------------
kill "$SERVER_PID"
wait "$SERVER_PID" 2>/dev/null || true

MINECAL_TOKEN="$TOKEN" \
MINECAL_PORT="$PORT" \
MINECAL_DB="$WORKDIR/minecal.db" \
MINECAL_STATIC_DIR="$ROOT/packages/app/dist" \
MINECAL_LOG_LEVEL=warn \
  node "$ROOT/packages/server/src/index.ts" >>"$WORKDIR/server.log" 2>&1 &
SERVER_PID=$!

for _ in $(seq 1 60); do
  if curl -fsS "$BASE/api/health" >/dev/null 2>&1; then break; fi
  sleep 0.25
done

STATS="$(curl -fsS "$BASE/api/stats" "${AUTH[@]}")" || fail "the server did not come back up"
echo "$STATS" | grep -q '"ops":1' || fail "the op did not survive a restart: $STATS"
pass "data survives a restart"

printf '\n\033[32mAll smoke checks passed.\033[0m\n'
