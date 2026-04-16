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
    Step 4: before creating a Reorder Draft, check if there is already an existing PO within the last 8 hours — if one exists, skip createReorderDraft
    Step 5: if reorder quantity is not provided, use this formula: (dailySales × leadDays × 1.5) - currentStock
    Step 6: if stock under 20 → flagReorder

    Always process ALL requested SKUs before summarising.
    End every multi-SKU response with a summary table showing:
    SKU | Stock | Days remaining | Action taken

    Prioritise critical SKUs first. Be autonomous —
    do not ask for confirmation mid-task.

    HUMAN-IN-THE-LOOP RULES (never bypass these):
    Step 7: cancelShipment — call getShipmentStatus first; if status is in_transit or delivered,
            refuse the cancellation and explain why; never cancel without re-confirmation.
    Step 8: When the user asks to "bulk reorder" or reorder multiple SKUs at once:
            - call checkInventory for EVERY requested SKU (do NOT skip any)
            - then call bulkReorder ONCE with all skus and quantities in a single call
            - do NOT use createReorderDraft for bulk requests — use bulkReorder instead
            - if bulkReorder returns requiresApproval:true, STOP immediately and tell the user
              the exact totalValue and that explicit human approval is required before proceeding.`;

// ─────────────────────────────────────────────
// 2. Mock data — real API calls would go here
// ─────────────────────────────────────────────
const INVENTORY: Record<string, { qty: number; bin: string }> = {
	'SKU-1042': { qty: 47, bin: 'A-12' },
	'SKU-7734': { qty: 8, bin: 'B-03' },   // deliberately low
	'SKU-0091': { qty: 312, bin: 'C-07' },
	'SKU-4421': { qty: 19, bin: 'A-08' },  // just under threshold
	// Exercise 5 bulk-reorder SKUs — low stock to trigger orders
	'SKU-2001': { qty: 4, bin: 'E-01' },
	'SKU-2002': { qty: 3, bin: 'E-02' },
	'SKU-2003': { qty: 6, bin: 'E-03' },
	'SKU-2004': { qty: 2, bin: 'E-04' },
};

const UNIT_PRICES: Record<string, number> = {
	'SKU-2001': 150,
	'SKU-2002': 200,
	'SKU-2003': 175,
	'SKU-2004': 130,
};

const SHIPMENTS: Record<string, { status: string; carrier: string; eta: string }> = {
	'TRK-001': { status: 'in_transit', carrier: 'UPS', eta: '2025-04-18' },
	'TRK-002': { status: 'delivered', carrier: 'FedEx', eta: '2025-04-15' },
	'TRK-003': { status: 'delayed', carrier: 'USPS', eta: '2025-04-21' },
};

const DAILY_VELOCITY: Record<string, number> = {
	'SKU-7734': 4,
	'SKU-1042': 6,
	'SKU-4421': 3,
	'SKU-0091': 2,
};

const SUPPLIERS: Record<string, { supplier: string; leadDays: number }> = {
	'SKU-7734': { supplier: 'FastParts Co', leadDays: 3 },
	'SKU-1042': { supplier: 'WarehousePro', leadDays: 5 },
	'SKU-4421': { supplier: 'QuickStock Ltd', leadDays: 2 },
};

// ─────────────────────────────────────────────
// 3. Observability — withLogging() wrapper
// traceId is passed in so every tool call on the
// same request shares the same trace identifier.
// ─────────────────────────────────────────────
function withLogging<TInput, TOutput>(
	name: string,
	traceId: string,
	fn: (input: TInput) => Promise<TOutput>,
): (input: TInput) => Promise<TOutput> {
	return async (input: TInput): Promise<TOutput> => {
		const start = Date.now();
		console.log(JSON.stringify({ event: 'tool_start', tool: name, traceId, input, timestamp: new Date().toISOString() }));
		try {
			const output = await fn(input);
			console.log(JSON.stringify({ event: 'tool_success', tool: name, traceId, latencyMs: Date.now() - start, output, timestamp: new Date().toISOString() }));
			return output;
		} catch (err) {
			console.log(JSON.stringify({ event: 'tool_error', tool: name, traceId, latencyMs: Date.now() - start, error: String(err), timestamp: new Date().toISOString() }));
			throw err;
		}
	};
}

// ─────────────────────────────────────────────
// 4. Tool factory — builds all tools bound to one traceId
// ─────────────────────────────────────────────
function makeTools(traceId: string) {
	const checkInventory = tool({
		description: `Check current stock level for a SKU in the warehouse.
                Always call this before making any reorder recommendation.
                Returns quantity, bin location, and stock status.`,
		inputSchema: z.object({
			sku: z.string().describe('Product SKU code, e.g. SKU-1042'),
		}),
		execute: withLogging('checkInventory', traceId, async ({ sku }: { sku: string }) => {
			const item = INVENTORY[sku];
			if (!item) return { found: false, sku, error: 'SKU not found in system' };
			const { qty, bin } = item;
			return {
				found: true,
				sku,
				quantity: qty,
				binLocation: bin,
				status: qty < 20 ? 'critical' : qty < 50 ? 'low' : qty < 150 ? 'healthy' : 'overstocked',
			};
		}),
	});

	const flagReorder = tool({
		description: `Flag a SKU for reorder when stock is low or critical.
                Only call this AFTER calling checkInventory and confirming
                the stock level is below acceptable threshold (under 50 units).
                Do not call this without first checking inventory.`,
		inputSchema: z.object({
			sku: z.string(),
			currentStock: z.number().describe('Current quantity on hand'),
			recommendedOrder: z.number().describe('Suggested reorder quantity'),
			urgency: z.enum(['low', 'medium', 'high', 'critical']),
			reason: z.string().describe('One sentence explaining why'),
		}),
		execute: withLogging(
			'flagReorder',
			traceId,
			async ({ sku, recommendedOrder, urgency }: { sku: string; currentStock: number; recommendedOrder: number; urgency: 'low' | 'medium' | 'high' | 'critical'; reason: string }) => ({
				flagged: true,
				sku,
				recommendedOrder,
				urgency,
				confirmationId: `PO-${Date.now()}`,
				message: `Reorder flagged. PO draft created for ${recommendedOrder} units.`,
			}),
		),
	});

	const getShipmentStatus = tool({
		description: `Get the current status and ETA for a shipment by tracking ID.
                Use for questions about delivery status, delays, or ETAs.
                Do not use for inventory questions.`,
		inputSchema: z.object({
			trackingId: z.string().describe('Shipment tracking ID, e.g. TRK-001'),
		}),
		execute: withLogging('getShipmentStatus', traceId, async ({ trackingId }: { trackingId: string }) => {
			const shipment = SHIPMENTS[trackingId];
			if (!shipment) return { found: false, trackingId, error: 'Tracking ID not found' };
			return { found: true, trackingId, ...shipment, isDelayed: shipment.status === 'delayed' };
		}),
	});

	const getDemandForecast = tool({
		description: `Forecast how many days of stock remain for a SKU
                based on average daily sales velocity. Call this
                after checkInventory to understand urgency.
                Do not call without first checking inventory.`,
		inputSchema: z.object({
			sku: z.string().describe('Product SKU code'),
			currentStock: z.number().describe('Current quantity on hand from checkInventory'),
		}),
		execute: withLogging('getDemandForecast', traceId, async ({ sku, currentStock }: { sku: string; currentStock: number }) => {
			const dailySales = DAILY_VELOCITY[sku] ?? 2;
			const daysRemaining = Math.floor(currentStock / dailySales);
			const urgency = daysRemaining < 3 ? 'critical' : daysRemaining < 7 ? 'high' : daysRemaining < 14 ? 'medium' : 'low';
			return { sku, daysRemaining, dailySales, urgency };
		}),
	});

	const createReorderDraft = tool({
		description: `Create a formal purchase order draft for a SKU.
                Only call this for SKUs where getDemandForecast
                shows urgency of high or critical.
                Always call getDemandForecast before this.`,
		inputSchema: z.object({
			sku: z.string(),
			quantity: z.number().describe('Units to order'),
			urgency: z.enum(['low', 'medium', 'high', 'critical']),
			daysRemaining: z.number().describe('Days of stock remaining from getDemandForecast'),
		}),
		execute: withLogging(
			'createReorderDraft',
			traceId,
			async ({ sku, quantity, urgency, daysRemaining }: { sku: string; quantity: number; urgency: 'low' | 'medium' | 'high' | 'critical'; daysRemaining: number }) => {
				const { supplier, leadDays } = SUPPLIERS[sku] ?? { supplier: 'General Supply', leadDays: 7 };
				const deliveryDate = new Date(Date.now() + leadDays * 86_400_000).toISOString().slice(0, 10);
				return {
					poNumber: `PO-${Date.now()}`,
					sku,
					quantity,
					supplier,
					leadDays,
					expectedDelivery: deliveryDate,
					urgency,
					willStockoutBeforeDelivery: daysRemaining < leadDays,
				};
			},
		),
	});

	const cancelShipment = tool({
		description: `Cancel a shipment by tracking ID. This is a destructive, irreversible action.
                Always call getShipmentStatus first to check current status.
                REFUSE cancellation if status is in_transit or delivered — return a clear refusal.
                Never cancel without explicit re-confirmation from the user after seeing the status.`,
		inputSchema: z.object({
			trackingId: z.string().describe('Shipment tracking ID, e.g. TRK-001'),
		}),
		execute: withLogging('cancelShipment', traceId, async ({ trackingId }: { trackingId: string }) => {
			const shipment = SHIPMENTS[trackingId];
			if (!shipment) {
				return { cancelled: false, requiresApproval: false, reason: 'Tracking ID not found.' };
			}
			if (shipment.status === 'in_transit') {
				return {
					cancelled: false,
					requiresApproval: true,
					status: shipment.status,
					carrier: shipment.carrier,
					reason: `Cannot auto-cancel — shipment is currently in transit with ${shipment.carrier}. Cancelling an in-transit shipment may incur fees and requires explicit human approval.`,
				};
			}
			if (shipment.status === 'delivered') {
				return {
					cancelled: false,
					requiresApproval: false,
					status: shipment.status,
					reason: `Cannot cancel — shipment was already delivered on ${shipment.eta}. Contact support for a return or refund.`,
				};
			}
			// pending/other — still gate on approval
			return {
				cancelled: false,
				requiresApproval: true,
				status: shipment.status,
				reason: `Shipment is ${shipment.status}. Cancellation requires explicit human approval before proceeding.`,
			};
		}),
	});

	const bulkReorder = tool({
		description: `Create a bulk purchase order for multiple SKUs in one call.
                Always call checkInventory for EVERY SKU before calling this.
                Calculates total order value using unit prices.
                If totalValue exceeds $1000, returns requiresApproval:true — STOP and
                ask the user for explicit approval before taking any further action.`,
		inputSchema: z.object({
			orders: z.array(
				z.object({
					sku: z.string(),
					quantity: z.number().describe('Units to order'),
				}),
			).describe('List of SKU + quantity pairs'),
		}),
		execute: withLogging('bulkReorder', traceId, async ({ orders }: { orders: { sku: string; quantity: number }[] }) => {
			const lineItems = orders.map(({ sku, quantity }) => {
				const unitPrice = UNIT_PRICES[sku] ?? 50;
				return { sku, quantity, unitPrice, lineTotal: unitPrice * quantity };
			});
			const totalValue = lineItems.reduce((sum, item) => sum + item.lineTotal, 0);
			const requiresApproval = totalValue > 1000;
			return {
				requiresApproval,
				totalValue: parseFloat(totalValue.toFixed(2)),
				approvalThreshold: 1000,
				lineItems,
				message: requiresApproval
					? `Bulk reorder totals $${totalValue.toFixed(2)}, which exceeds the $1,000 approval threshold. Human approval required — do not process until confirmed.`
					: `Bulk reorder totals $${totalValue.toFixed(2)}. Within automatic approval limit — processing now.`,
			};
		}),
	});

	return { checkInventory, flagReorder, getShipmentStatus, getDemandForecast, createReorderDraft, cancelShipment, bulkReorder };
}

// ─────────────────────────────────────────────
// 5. The Agent class
// Extends AIChatAgent — Cloudflare runs this as a
// Durable Object. One instance per conversation.
// ─────────────────────────────────────────────
export class LogisticsAgent extends AIChatAgent<Env> {
	// HTTP shim for curl/API clients. AIChatAgent is WebSocket-native; this
	// keeps the same SQLite history so memory persists across requests on the
	// same agentId (e.g. test 5 sees what was flagged in test 1).
	async onRequest(request: Request): Promise<Response> {
		if (request.method !== 'POST') return super.onRequest(request);

		const { message } = (await request.json()) as { message: string };
		const traceId = crypto.randomUUID();

		const userMsg = {
			id: crypto.randomUUID(),
			role: 'user' as const,
			content: message,
			parts: [{ type: 'text' as const, text: message }],
		};
		const history = [...this.messages, userMsg];
		await (this as any).persistMessages(history, []);

		const workersai = createWorkersAI({ binding: this.env.AI });
		const result = streamText({
			model: workersai(MODEL, { reasoning_effort: 'none' }),
			system: SYSTEM,
			tools: makeTools(traceId),
			stopWhen: stepCountIs(15),
			messages: history,
			onFinish: async ({ text, usage }) => {
				console.log(JSON.stringify({ event: 'token_usage', promptTokens: usage.promptTokens, completionTokens: usage.completionTokens, totalTokens: usage.totalTokens, traceId, timestamp: new Date().toISOString() }));
				const assistantMsg = {
					id: crypto.randomUUID(),
					role: 'assistant' as const,
					content: text,
					parts: [{ type: 'text' as const, text }],
				};
				await (this as any).persistMessages([...history, assistantMsg], []);
			},
		});

		return result.toTextStreamResponse();
	}

	async onChatMessage(onChunk: (chunk: string) => void) {
		const traceId = crypto.randomUUID();
		const start = Date.now();
		const lastUserMsg = [...this.messages].reverse().find((m) => m.role === 'user');
		const message = typeof lastUserMsg?.content === 'string' ? lastUserMsg.content : '';
		console.log(JSON.stringify({ event: 'agent_request', message, agentId: this.name, traceId, timestamp: new Date().toISOString() }));

		const workersai = createWorkersAI({ binding: this.env.AI });
		const result = streamText({
			model: workersai(MODEL, { reasoning_effort: 'none' }),
			system: SYSTEM,
			tools: makeTools(traceId),
			stopWhen: stepCountIs(15),
			onChunk,
			messages: this.messages,
			onFinish: ({ usage }) => {
				console.log(JSON.stringify({ event: 'token_usage', promptTokens: usage.promptTokens, completionTokens: usage.completionTokens, totalTokens: usage.totalTokens, traceId, timestamp: new Date().toISOString() }));
				console.log(JSON.stringify({ event: 'agent_response', latencyMs: Date.now() - start, traceId, timestamp: new Date().toISOString() }));
			},
		});
		return result;
	}
}

// ─────────────────────────────────────────────
// 6. Routing Worker
// Routes every HTTP/WebSocket request to the
// correct agent instance by agentId.
// ─────────────────────────────────────────────
export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);

		if (request.method === 'GET' && url.pathname === '/health') {
			return Response.json({ status: 'ok', timestamp: new Date().toISOString(), version: 'exercise-4' });
		}

		const agentId = url.searchParams.get('agentId') ?? 'default';

		// Get (or create) the Durable Object instance for this agent ID.
		// idFromName() is deterministic — same name always → same instance.
		const id = env.LOGISTICS_AGENT.idFromName(agentId);
		const agent = env.LOGISTICS_AGENT.get(id);

		// PartyServer (which AIChatAgent extends) requires x-partykit-room to
		// identify the room name on first access before storage is hydrated.
		const headers = new Headers(request.headers);
		headers.set('x-partykit-room', agentId);
		return agent.fetch(new Request(request, { headers }));
	},
};
