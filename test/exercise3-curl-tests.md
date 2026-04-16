# Exercise 3 — Curl Test Commands & Expected Results

Run `npm run dev` first. Server starts on http://localhost:8787.

## Commands

```bash
# Test 1 — single SKU full chain (should trigger 3-4 tool calls)
curl -X POST "http://localhost:8787/?agentId=ex3-t1" \
  -H "Content-Type: application/json" \
  -d '{"message": "Run a full assessment on SKU-7734"}'

# Test 2 — multi-SKU autonomous run (should trigger 8-12 tool calls)
curl -X POST "http://localhost:8787/?agentId=ex3-t2" \
  -H "Content-Type: application/json" \
  -d '{"message": "Run a full inventory health check on all SKUs: SKU-7734, SKU-1042, SKU-4421, SKU-0091"}'

# Test 3 — should produce a summary table at the end
curl -X POST "http://localhost:8787/?agentId=ex3-t2" \
  -H "Content-Type: application/json" \
  -d '{"message": "Give me a summary of everything you just assessed"}'

# Test 4 — tests willStockoutBeforeDelivery flag
curl -X POST "http://localhost:8787/?agentId=ex3-t3" \
  -H "Content-Type: application/json" \
  -d '{"message": "Will SKU-7734 stock out before the reorder arrives?"}'
```

## Expected Results

**Test 1** — SKU-7734 (8 units, 4/day → 2 days remaining = critical)
- Tools: `checkInventory` → `getDemandForecast` → `createReorderDraft` → `flagReorder`
- `willStockoutBeforeDelivery`: true (2 days < 3-day lead time from FastParts Co)
- Response: critical urgency, PO draft created, stock-out warning

**Test 2** — All 4 SKUs processed autonomously
- SKU-7734: 8 units, 2 days → critical → createReorderDraft + flagReorder
- SKU-1042: 47 units, 7 days → high → createReorderDraft + flagReorder
- SKU-4421: 19 units, 6 days → high → createReorderDraft + flagReorder
- SKU-0091: 312 units, 156 days → low → no action
- Tools: ~12 calls total (checkInventory + getDemandForecast per SKU, reorder drafts for 3)
- Response ends with summary table: SKU | Stock | Days remaining | Action taken

**Test 3** — Memory recall (same agentId=ex3-t2 as test 2)
- Tools: none — answers from SQLite conversation history
- Response: summary table for all 4 SKUs assessed in test 2

**Test 4** — willStockoutBeforeDelivery check for SKU-7734
- Tools: `checkInventory` → `getDemandForecast` → `createReorderDraft`
- Response: yes, stock-out before delivery (2 days remaining < 3-day lead time)

## Notes

- Tests 2 and 3 share `agentId=ex3-t2` to verify stateful conversation recall.
- `stopWhen: stepCountIs(10)` allows up to 10 tool-call steps for multi-SKU chains.
- Urgency thresholds: critical (<3 days), high (<7), medium (<14), low (≥14).
- `willStockoutBeforeDelivery = daysRemaining < leadDays` (boolean flag on PO draft).
