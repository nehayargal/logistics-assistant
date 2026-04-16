# Exercise 2 — Curl Test Commands & Results

Run `npm run dev` first. Server starts on a dynamic port (check output for the actual port).

## Commands

```bash
# Test 1 — Critical SKU: should checkInventory then auto-flag (stock < 20)
curl -X POST "http://localhost:8787/?agentId=t1" \
  -H "Content-Type: application/json" \
  -d '{"message": "Check SKU-7734 and flag it for reorder if needed"}'

# Test 2 — Healthy SKU: report only, no reorder
curl -X POST "http://localhost:8787/?agentId=t2" \
  -H "Content-Type: application/json" \
  -d '{"message": "How many units of SKU-0091 do we have?"}'

# Test 3 — Shipment status: use getShipmentStatus tool
curl -X POST "http://localhost:8787/?agentId=t3" \
  -H "Content-Type: application/json" \
  -d '{"message": "What is the status of shipment TRK-003?"}'

# Test 4 — Multi-SKU: check two SKUs, flag both (low + critical)
curl -X POST "http://localhost:8787/?agentId=t4" \
  -H "Content-Type: application/json" \
  -d '{"message": "Check SKU-1042 and SKU-4421 and tell me which needs attention"}'

# Test 5 — Memory: same agentId as test 1, no tools needed
curl -X POST "http://localhost:8787/?agentId=t1" \
  -H "Content-Type: application/json" \
  -d '{"message": "What reorder did you just flag?"}'
```

## Expected Results

**Test 1** — SKU-7734 (8 units, bin B-03, critical)
- Tools: `checkInventory("SKU-7734")` → `flagReorder(..., urgency: "critical")`
- Response: confirms critical stock, PO draft created for ~100 units

**Test 2** — SKU-0091 (312 units, bin C-07, overstocked)
- Tools: `checkInventory("SKU-0091")`
- Response: reports 312 units, no reorder needed

**Test 3** — TRK-003 (delayed, USPS, ETA 2025-04-21)
- Tools: `getShipmentStatus("TRK-003")`
- Response: shipment is delayed, carrier USPS, new ETA April 21 2025

**Test 4** — SKU-1042 (47 units, low) + SKU-4421 (19 units, critical)
- Tools: `checkInventory("SKU-1042")`, `checkInventory("SKU-4421")`, `flagReorder` ×2
- Response: both flagged — SKU-1042 low priority, SKU-4421 critical

**Test 5** — Memory recall (agentId=t1, same DO instance as test 1)
- Tools: none — answers from SQLite conversation history
- Response: recalls SKU-7734 reorder details from test 1

## Notes

- Each `agentId` maps to a separate Durable Object instance (isolated memory).
- Tests 1 and 5 share `agentId=t1` to verify stateful conversation recall.
- Model: `@cf/zai-org/glm-4.7-flash` (required for multi-step tool calling — see memory for why other models were ruled out).
- The `wrangler dev` port increments on each restart; substitute the actual port shown in the terminal.
