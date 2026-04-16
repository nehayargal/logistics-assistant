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
    Step 4: if stock under 20 → flagReorder

    Always process ALL requested SKUs before summarising.
    End every multi-SKU response with a summary table showing:
    SKU | Stock | Days remaining | Action taken

    Prioritise critical SKUs first. Be autonomous —
    do not ask for confirmation mid-task."

3. Increase stopWhen to stepCountIs(10) for multi-SKU chains

4. Keep the x-partykit-room header fix and onRequest shim
   exactly as they are — do not change the routing Worker

Show each change before applying. Do not change the model.

**Bindings (wrangler.jsonc):**
- `env.AI` — Cloudflare Workers AI
- `env.LOGISTICS_AGENT` — Durable Object namespace (SQLite storage class, migration tag `v1`)

## Testing

Tests live in `test/` and run against a real Workers runtime via `@cloudflare/vitest-pool-workers`. The existing `test/index.spec.ts` contains outdated placeholder tests that do not reflect the current implementation — they will fail.

## Formatting

Prettier is configured (`.prettierrc`): 140-char line width, single quotes, semicolons, tabs.
