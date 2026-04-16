# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm run dev        # Start local dev server via wrangler dev
npm run deploy     # Deploy to Cloudflare Workers
npm run test       # Run tests with vitest (uses @cloudflare/vitest-pool-workers)
npm run cf-typegen # Regenerate worker-configuration.d.ts from wrangler bindings
```

## Architecture

This is a **Cloudflare Workers** application — a single-file worker (`src/index.ts`) with no framework. All logic lives in that file.

**Runtime model:** The `LogisticsAgent` class extends `AIChatAgent<Env>` and runs as a **Durable Object**. Each unique `agentId` query parameter gets its own agent instance (created via `LOGISTICS_AGENT.idFromName(agentId)`). The HTTP fetch handler routes incoming requests to the correct Durable Object instance.

**AI stack:**
- Model: `@cf/meta/llama-3.1-8b-instruct` via `workers-ai-provider` (Cloudflare Workers AI binding)
- Streaming: Vercel AI SDK `streamText()` with `maxSteps: 5` to cap tool-calling loops
- Tool schemas validated with Zod v4

## Model selection
Do NOT choose or change the AI model without explicit instruction.
Current model: @cf/zai-org/glm-4.7-flash
Changing the model is a product/cost/security decision, not a code decision.
If a model causes errors, report the error — do not silently swap models.

**Tools (3 defined):**
- `checkInventory(sku)` — Must always be called before `flagReorder`
- `flagReorder(sku, currentStock, recommendedOrder, urgency, reason)` — Creates PO drafts; requires prior inventory check
- `getShipmentStatus(trackingId)` — Tracks shipments

All inventory and shipment data are currently **in-memory mocks** — no database.

## Exercise 3 — Multi-step reorder reasoner 
Upgrade to Exercise 3: multi-step autonomous reasoning.
Keep all existing tools and mock data. Add the following:

1. Two new tools in src/index.ts:

   getDemandForecast:
   - description: "Forecast how many days of stock remain for a SKU
                   based on average daily sales velocity. Call this
                   after checkInventory to understand urgency.
                   Do not call without first checking inventory."
   - parameters: sku (string), currentStock (number)
   - execute: mock daily sales velocity:
       SKU-7734: 4 units/day  → daysRemaining = floor(currentStock/4)
       SKU-1042: 6 units/day  → daysRemaining = floor(currentStock/6)
       SKU-4421: 3 units/day  → daysRemaining = floor(currentStock/3)
       SKU-0091: 2 units/day  → daysRemaining = floor(currentStock/2)
       default:  2 units/day
     return: { sku, daysRemaining, dailySales, urgency }
     urgency rules:
       daysRemaining < 3  → 'critical'
       daysRemaining < 7  → 'high'
       daysRemaining < 14 → 'medium'
       else               → 'low'

   createReorderDraft:
   - description: "Create a formal purchase order draft for a SKU.
                   Only call this for SKUs where getDemandForecast
                   shows urgency of high or critical.
                   Always call getDemandForecast before this."
   - parameters: sku (string), quantity (number),
                 urgency (enum: low/medium/high/critical),
                 daysRemaining (number)
   - execute: mock supplier data:
       SKU-7734: supplier 'FastParts Co', leadDays: 3
       SKU-1042: supplier 'WarehousePro', leadDays: 5
       SKU-4421: supplier 'QuickStock Ltd', leadDays: 2
       default:  supplier 'General Supply', leadDays: 7
     return: { poNumber, sku, quantity, supplier,
               leadDays, expectedDelivery, urgency,
               willStockoutBeforeDelivery (boolean) }
     willStockoutBeforeDelivery = daysRemaining < leadDays

2. Replace the system prompt with this upgraded version:
   "You are an autonomous logistics operations agent for Stord.
    When asked to run an inventory health check or assess
    multiple SKUs, follow this exact sequence for EACH SKU:
    Step 1: checkInventory
    Step 2: getDemandForecast (using quantity from step 1)
    Step 3: if urgency is high or critical → createReorderDraft
    step 4: before crrating Reorder Draft check if there for already exiting po whithin last 8 hours if not then only create new po
    step 5: if reorder quantity is not provided then use (dailySales × leadDays × 1.5) - currentStock formula
    Step 6: if stock under 20 → flagReorder

    ALWAYS use the exact recommendedOrderQty value returned 
    by getDemandForecast. Never calculate or adjust this number yourself.

    Always process ALL requested SKUs before summarising.
    End every multi-SKU response with a summary table showing:
    SKU | Stock | Days remaining | Action taken

    Prioritise critical SKUs first. Be autonomous —
    do not ask for confirmation mid-task."

3. Increase stopWhen to stepCountIs(10) for multi-SKU chains

4. Keep the x-partykit-room header fix and onRequest shim
   exactly as they are — do not change the routing Worker

Show each change before applying. Do not change the model.

## Exercise 4: observability and structured logging.
 
Now build Exercise 4: observability and structured logging.
Keep all existing tools and agent logic exactly as-is.
Only add logging infrastructure on top.

Requirements:

1. Create a withLogging() higher-order function that wraps
   any tool execute() function and automatically logs:
   - tool_start: { event, tool, traceId, input, timestamp }
   - tool_success: { event, tool, traceId, latencyMs, output, timestamp }
   - tool_error: { event, tool, traceId, latencyMs, error, timestamp }
   Use crypto.randomUUID() for traceId.
   On error: log then re-throw so the agent can handle it.

2. Wrap every existing tool's execute() with withLogging():
   checkInventory, flagReorder, getShipmentStatus,
   getDemandForecast, createReorderDraft

3. Add request-level logging in onChatMessage():
   - Log at start: { event: 'agent_request', message, agentId, traceId }
   - Log at end: { event: 'agent_response', latencyMs, traceId }

4. Add token usage logging — the model response object contains
   usage.promptTokens and usage.completionTokens.
   Log: { event: 'token_usage', promptTokens, completionTokens,
          totalTokens, traceId }

5. Add a /health GET endpoint in the routing Worker that returns:
   { status: 'ok', timestamp, version: 'exercise-4' }
   This is used by monitoring systems to verify the Worker is alive.

6. All logs must be valid JSON on a single line — no multiline logs.
   Format: console.log(JSON.stringify({ ...fields }))

Show each change before applying. Do not change the model.
Do not change wrangler.jsonc.

## Exercise 5 — Human-in-the-loop 
Now buildoing Exercise 5 — Human-in-the-loop 
Keep all existing tools and agent logic exactly as-is.
Add to src/index.ts:

1. Extend mock inventory with SKU-2001 through SKU-2004
   (critical stock, see CLAUDE.md for values)

2. Add mock pricing object:
   const PRICING: Record<string, number> = {
     'SKU-2001': 450,
     'SKU-2002': 280,
     'SKU-2003': 520,
     'SKU-2004': 190,
   }

3. cancelShipment (no execute — human approval required)
- description: "Cancel an outbound shipment. This cannot be undone.
               Only call when user explicitly requests cancellation. Whenever this tool is called ask for human approval. Do not  call this if shipment status is in-transit or delivered.  Do not proceed without human approval."
- parameters: trackingId, reason


4. bulkReorder (no execute — human approval required)  
- description: "Place bulk reorder across multiple SKUs.
               Only call when totalValue exceeds 1000.
               Always chech for inventory before ordering in bulk.
               Requires human approval before executing."
- parameters: skus (array of strings), totalValue (number)

5. Update system prompt — add these rules:
   "For bulk operations across 3+ critical SKUs:
    - First call checkInventory on each SKU
    - Calculate totalValue = sum of (recommendedOrderQty × unitPrice)
      using PRICING data
    - If totalValue > 1000 → use bulkReorder tool (requires approval)
    - If totalValue <= 1000 → use individual createReorderDraft per SKU
    For cancellations: always use cancelShipment tool,
    never cancel without explicit user request"

Show changes before applying. Do not touch existing tools.
Do not change the model.

**Bindings (wrangler.jsonc):**
- `env.AI` — Cloudflare Workers AI
- `env.LOGISTICS_AGENT` — Durable Object namespace (SQLite storage class, migration tag `v1`)

## Testing

Tests live in `test/` and run against a real Workers runtime via `@cloudflare/vitest-pool-workers`. The existing `test/index.spec.ts` contains outdated placeholder tests that do not reflect the current implementation — they will fail.

## Formatting

Prettier is configured (`.prettierrc`): 140-char line width, single quotes, semicolons, tabs.
