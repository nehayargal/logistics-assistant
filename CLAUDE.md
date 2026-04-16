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

**Tools (3 defined):**
- `checkInventory(sku)` — Must always be called before `flagReorder`
- `flagReorder(sku, currentStock, recommendedOrder, urgency, reason)` — Creates PO drafts; requires prior inventory check
- `getShipmentStatus(trackingId)` — Tracks shipments

All inventory and shipment data are currently **in-memory mocks** — no database.

**Bindings (wrangler.jsonc):**
- `env.AI` — Cloudflare Workers AI
- `env.LOGISTICS_AGENT` — Durable Object namespace (SQLite storage class, migration tag `v1`)

## Testing

Tests live in `test/` and run against a real Workers runtime via `@cloudflare/vitest-pool-workers`. The existing `test/index.spec.ts` contains outdated placeholder tests that do not reflect the current implementation — they will fail.

## Formatting

Prettier is configured (`.prettierrc`): 140-char line width, single quotes, semicolons, tabs.
