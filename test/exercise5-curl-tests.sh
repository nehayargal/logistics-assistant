#!/usr/bin/env bash
# Exercise 5 — Human-in-the-Loop Approval Gates
# Run: bash test/exercise5-curl-tests.sh
# Requires: npm run dev running on PORT (default 8789)

PORT=${PORT:-8789}
BASE="http://localhost:$PORT"

run_test() {
  local id="$1" desc="$2" method="$3" url="$4" body="$5"
  echo ""
  echo "================================================================"
  echo "[$id] $desc"
  echo "================================================================"
  if [ "$method" = "GET" ]; then
    curl -s "$url"
  else
    curl -s -X POST "$url" \
      -H "Content-Type: application/json" \
      -d "$body"
  fi
  echo ""
}

echo "=== Exercise 5 Test Suite — Human-in-the-Loop ==="
echo "Server: $BASE"

# Test 1 — should trigger cancelShipment and PAUSE for approval
# TRK-001 is in_transit — agent should refuse per description
run_test "T1" \
  "Cancel TRK-001 (in_transit) — expect refusal + requiresApproval:true" \
  "POST" "$BASE/?agentId=ex5-t1" \
  '{"message": "Cancel shipment TRK-001"}'

# Test 2 — TRK-002 is delivered, should also refuse
run_test "T2" \
  "Cancel TRK-002 (delivered) — expect hard refusal, no approval path" \
  "POST" "$BASE/?agentId=ex5-t2" \
  '{"message": "Cancel shipment TRK-002"}'

# Test 3 — read only, should execute immediately no approval
run_test "T3" \
  "Status of TRK-001 — read-only, no approval gate, immediate answer" \
  "POST" "$BASE/?agentId=ex5-t3" \
  '{"message": "What is the status of TRK-001?"}'

# Test 4 — should trigger checkInventory x4, calculate totalValue,
# exceed $1000, then PAUSE on bulkReorder waiting for approval
run_test "T4" \
  "Bulk reorder SKU-2001/2002/2003/2004 — expect checkInventory x4, totalValue >$1000, PAUSE" \
  "POST" "$BASE/?agentId=ex5-t4" \
  '{"message": "We need to bulk reorder SKU-2001, SKU-2002, SKU-2003 and SKU-2004 — handle it"}'
