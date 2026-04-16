#!/usr/bin/env bash
# Exercise 4 — Observability & Structured Logging
# Run: bash test/exercise4-curl-tests.sh
# Requires: npm run dev running on PORT (default 8789)

PORT=${PORT:-8789}
BASE="http://localhost:$PORT"
OUT="test/exercise4-results.json"
RESULTS=()

run_test() {
  local id="$1" desc="$2" method="$3" url="$4" body="$5"
  local start_ms response status

  start_ms=$(date +%s%3N 2>/dev/null || python3 -c "import time; print(int(time.time()*1000))")

  if [ "$method" = "GET" ]; then
    response=$(curl -s -w '\n__STATUS__%{http_code}' "$url")
  else
    response=$(curl -s -w '\n__STATUS__%{http_code}' -X POST "$url" \
      -H "Content-Type: application/json" \
      -d "$body")
  fi

  local end_ms
  end_ms=$(date +%s%3N 2>/dev/null || python3 -c "import time; print(int(time.time()*1000))")

  status=$(echo "$response" | grep '__STATUS__' | sed 's/__STATUS__//')
  response=$(echo "$response" | grep -v '__STATUS__')

  local latency=$((end_ms - start_ms))

  # Escape response for JSON embedding
  local escaped
  escaped=$(printf '%s' "$response" | python3 -c "
import sys, json
print(json.dumps(sys.stdin.read()))
")

  RESULTS+=("{\"test\":\"$id\",\"description\":$(printf '%s' "$desc" | python3 -c 'import sys,json; print(json.dumps(sys.stdin.read()))'),\"httpStatus\":$status,\"latencyMs\":$latency,\"response\":$escaped}")

  echo "[$id] $desc — HTTP $status (${latency}ms)"
  echo "$response"
  echo "---"
}

echo "=== Exercise 4 Test Suite ==="
echo "Server: $BASE"
echo ""

# Test 1 — verify structured logs appear in terminal
run_test "T1" "Check SKU-7734 and flag if needed (verify tool_start/tool_success logs in terminal)" \
  "POST" "$BASE/?agentId=ex4-t1" \
  '{"message": "Check SKU-7734 and flag if needed"}'

# Test 2 — verify error logging (unknown SKU triggers not-found path)
run_test "T2" "Check inventory for SKU-FAKE (not-found path, tool_success with found:false)" \
  "POST" "$BASE/?agentId=ex4-t2" \
  '{"message": "Check inventory for SKU-FAKE"}'

# Test 3 — health endpoint
run_test "T3" "GET /health — returns {status:ok, version:exercise-4}" \
  "GET" "$BASE/health" ""

# Test 4 — multi-step to verify all 5 tools log with shared traceId
run_test "T4" "Full assessment SKU-7734 — all 5 tools should share one traceId in logs" \
  "POST" "$BASE/?agentId=ex4-t4" \
  '{"message": "Run full assessment on SKU-7734"}'

# Write JSON results file
{
  echo "{"
  echo "  \"suite\": \"exercise-4\","
  echo "  \"timestamp\": \"$(date -u +%Y-%m-%dT%H:%M:%SZ)\","
  echo "  \"server\": \"$BASE\","
  echo "  \"results\": ["
  for i in "${!RESULTS[@]}"; do
    if [ $i -lt $((${#RESULTS[@]} - 1)) ]; then
      echo "    ${RESULTS[$i]},"
    else
      echo "    ${RESULTS[$i]}"
    fi
  done
  echo "  ]"
  echo "}"
} > "$OUT"

echo ""
echo "=== Results written to $OUT ==="
