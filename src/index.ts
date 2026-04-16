// src/index.ts
import { AIChatAgent } from '@cloudflare/ai-chat';
import { createWorkersAI } from 'workers-ai-provider';
import { streamText, stepCountIs, tool } from 'ai';
import { z } from 'zod';

// ─────────────────────────────────────────────
// 1. Environment bindings
// ─────────────────────────────────────────────
export interface Env {
  AI: Ai;
  LOGISTICS_AGENT: DurableObjectNamespace;
}

const MODEL = '@cf/zai-org/glm-4.7-flash';

const SYSTEM = `You are an autonomous logistics operations agent for Stord.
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
    do not ask for confirmation mid-task.`;

// ─────────────────────────────────────────────
// 2. Mock data — real API calls would go here
// ─────────────────────────────────────────────
const INVENTORY: Record<string, { qty: number; bin: string }> = {
  'SKU-1042': { qty: 47,  bin: 'A-12' },
  'SKU-7734': { qty: 8,   bin: 'B-03' },  // deliberately low
  'SKU-0091': { qty: 312, bin: 'C-07' },
  'SKU-4421': { qty: 19,  bin: 'A-08' },  // just under threshold
};

const SHIPMENTS: Record<string, { status: string; carrier: string; eta: string }> = {
  'TRK-001': { status: 'in_transit',  carrier: 'UPS',   eta: '2025-04-18' },
  'TRK-002': { status: 'delivered',   carrier: 'FedEx', eta: '2025-04-15' },
  'TRK-003': { status: 'delayed',     carrier: 'USPS',  eta: '2025-04-21' },
};

// ─────────────────────────────────────────────
// 3. Tool definitions
// The description is what the LLM reads to decide
// WHEN and WHETHER to call each tool. Be specific.
// ─────────────────────────────────────────────
const checkInventory = tool({
  description: `Check current stock level for a SKU in the warehouse.
                Always call this before making any reorder recommendation.
                Returns quantity, bin location, and stock status.`,
  inputSchema: z.object({
    sku: z.string().describe('Product SKU code, e.g. SKU-1042'),
  }),
  execute: async ({ sku }: { sku: string }) => {
    const item = INVENTORY[sku];
    if (!item) {
      return { found: false, sku, error: 'SKU not found in system' };
    }
    const { qty, bin } = item;
    return {
      found:       true,
      sku,
      quantity:    qty,
      binLocation: bin,
      status:      qty < 20  ? 'critical'
                 : qty < 50  ? 'low'
                 : qty < 150 ? 'healthy'
                 :             'overstocked',
    };
  },
});

const flagReorder = tool({
  description: `Flag a SKU for reorder when stock is low or critical.
                Only call this AFTER calling checkInventory and confirming
                the stock level is below acceptable threshold (under 50 units).
                Do not call this without first checking inventory.`,
  inputSchema: z.object({
    sku: z.string(),
    currentStock:     z.number().describe('Current quantity on hand'),
    recommendedOrder: z.number().describe('Suggested reorder quantity'),
    urgency:          z.enum(['low', 'medium', 'high', 'critical']),
    reason:           z.string().describe('One sentence explaining why'),
  }),
  execute: async ({ sku, currentStock, recommendedOrder, urgency, reason }: {
    sku: string;
    currentStock: number;
    recommendedOrder: number;
    urgency: 'low' | 'medium' | 'high' | 'critical';
    reason: string;
  }) => {
    // In production: write to DB, trigger Slack, create PO draft, etc.
    console.log(JSON.stringify({
      event:   'reorder_flagged',
      sku, currentStock, recommendedOrder, urgency, reason,
      ts:      Date.now(),
    }));
    return {
      flagged:          true,
      sku,
      recommendedOrder,
      urgency,
      confirmationId:   `PO-${Date.now()}`,
      message:          `Reorder flagged. PO draft created for ${recommendedOrder} units.`,
    };
  },
});

const getShipmentStatus = tool({
  description: `Get the current status and ETA for a shipment by tracking ID.
                Use for questions about delivery status, delays, or ETAs.
                Do not use for inventory questions.`,
  inputSchema: z.object({
    trackingId: z.string().describe('Shipment tracking ID, e.g. TRK-001'),
  }),
  execute: async ({ trackingId }: { trackingId: string }) => {
    const shipment = SHIPMENTS[trackingId];
    if (!shipment) {
      return { found: false, trackingId, error: 'Tracking ID not found' };
    }
    return {
      found: true,
      trackingId,
      ...shipment,
      isDelayed: shipment.status === 'delayed',
    };
  },
});

const DAILY_VELOCITY: Record<string, number> = {
  'SKU-7734': 4,
  'SKU-1042': 6,
  'SKU-4421': 3,
  'SKU-0091': 2,
};

const getDemandForecast = tool({
  description: `Forecast how many days of stock remain for a SKU
                based on average daily sales velocity. Call this
                after checkInventory to understand urgency.
                Do not call without first checking inventory.`,
  inputSchema: z.object({
    sku:          z.string().describe('Product SKU code'),
    currentStock: z.number().describe('Current quantity on hand from checkInventory'),
  }),
  execute: async ({ sku, currentStock }: { sku: string; currentStock: number }) => {
    const dailySales   = DAILY_VELOCITY[sku] ?? 2;
    const daysRemaining = Math.floor(currentStock / dailySales);
    const urgency =
      daysRemaining < 3  ? 'critical' :
      daysRemaining < 7  ? 'high'     :
      daysRemaining < 14 ? 'medium'   : 'low';
    return { sku, daysRemaining, dailySales, urgency };
  },
});

const SUPPLIERS: Record<string, { supplier: string; leadDays: number }> = {
  'SKU-7734': { supplier: 'FastParts Co',   leadDays: 3 },
  'SKU-1042': { supplier: 'WarehousePro',   leadDays: 5 },
  'SKU-4421': { supplier: 'QuickStock Ltd', leadDays: 2 },
};

const createReorderDraft = tool({
  description: `Create a formal purchase order draft for a SKU.
                Only call this for SKUs where getDemandForecast
                shows urgency of high or critical.
                Always call getDemandForecast before this.`,
  inputSchema: z.object({
    sku:           z.string(),
    quantity:      z.number().describe('Units to order'),
    urgency:       z.enum(['low', 'medium', 'high', 'critical']),
    daysRemaining: z.number().describe('Days of stock remaining from getDemandForecast'),
  }),
  execute: async ({ sku, quantity, urgency, daysRemaining }: {
    sku: string; quantity: number; urgency: 'low' | 'medium' | 'high' | 'critical'; daysRemaining: number;
  }) => {
    const { supplier, leadDays } = SUPPLIERS[sku] ?? { supplier: 'General Supply', leadDays: 7 };
    const deliveryDate = new Date(Date.now() + leadDays * 86_400_000).toISOString().slice(0, 10);
    return {
      poNumber:                 `PO-${Date.now()}`,
      sku,
      quantity,
      supplier,
      leadDays,
      expectedDelivery:         deliveryDate,
      urgency,
      willStockoutBeforeDelivery: daysRemaining < leadDays,
    };
  },
});

// ─────────────────────────────────────────────
// 4. The Agent class
// Extends AIChatAgent — Cloudflare runs this as a
// Durable Object. One instance per conversation.
// ─────────────────────────────────────────────
export class LogisticsAgent extends AIChatAgent<Env> {
  // HTTP shim for curl/API clients. AIChatAgent is WebSocket-native; this
  // keeps the same SQLite history so memory persists across requests on the
  // same agentId (e.g. test 5 sees what was flagged in test 1).
  async onRequest(request: Request): Promise<Response> {
    if (request.method !== 'POST') return super.onRequest(request);

    const { message } = await request.json() as { message: string };

    const userMsg = {
      id:      crypto.randomUUID(),
      role:    'user' as const,
      content: message,
      parts:   [{ type: 'text' as const, text: message }],
    };
    const history = [...this.messages, userMsg];
    await (this as any).persistMessages(history, []);

    const workersai = createWorkersAI({ binding: this.env.AI });
    const result = streamText({
      model:    workersai(MODEL, { reasoning_effort: 'none' }),
      system:   SYSTEM,
      tools:    { checkInventory, flagReorder, getShipmentStatus, getDemandForecast, createReorderDraft },
      stopWhen: stepCountIs(10),
      messages: history,
      onFinish: async ({ text }) => {
        const assistantMsg = {
          id:      crypto.randomUUID(),
          role:    'assistant' as const,
          content: text,
          parts:   [{ type: 'text' as const, text }],
        };
        await (this as any).persistMessages([...history, assistantMsg], []);
      },
    });

    return result.toTextStreamResponse();
  }

  async onChatMessage(onChunk: (chunk: string) => void) {
    const workersai = createWorkersAI({ binding: this.env.AI });
    return streamText({
      model:    workersai(MODEL, { reasoning_effort: 'none' }),
      system:   SYSTEM,
      tools:    { checkInventory, flagReorder, getShipmentStatus, getDemandForecast, createReorderDraft },
      stopWhen: stepCountIs(10),
      onChunk,
      messages: this.messages,
    });
  }
}

// ─────────────────────────────────────────────
// 5. Routing Worker
// Routes every HTTP/WebSocket request to the
// correct agent instance by agentId.
// ─────────────────────────────────────────────
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url      = new URL(request.url);
    const agentId  = url.searchParams.get('agentId') ?? 'default';

    // Get (or create) the Durable Object instance for this agent ID.
    // idFromName() is deterministic — same name always → same instance.
    const id    = env.LOGISTICS_AGENT.idFromName(agentId);
    const agent = env.LOGISTICS_AGENT.get(id);

    // PartyServer (which AIChatAgent extends) requires x-partykit-room to
    // identify the room name on first access before storage is hydrated.
    const headers = new Headers(request.headers);
    headers.set('x-partykit-room', agentId);
    return agent.fetch(new Request(request, { headers }));
  },
};
