import "server-only";
import { ApiError, buyerKey, currentTenant, isStaff } from "./context";
import { agentActions, agentRuns, experiments, integrations, mcpTraces, payments, promises, refunds, sessions, timeline, type Merchant, type PromiseRecord } from "./repo";
import { capabilitiesFromIntegration, resolveConnection, type Capabilities } from "./mcp/yookassa";
import { llm } from "./llm/provider";
import { refundableMinor } from "./refund-service";
import { env } from "./env";
import { maskToken } from "./security";

/** Load a Promise the caller may see: its buyer (same anonymous session key) or staff of the current tenant. */
export async function loadPromiseForCaller(id: string): Promise<{ merchant: Merchant; promise: PromiseRecord; asStaff: boolean }> {
  const merchant = await currentTenant();
  const promise = promises.get(merchant.id, id);
  if (!promise) throw new ApiError(404, "NOT_FOUND", "Promise не найден в текущем магазине");
  const staff = await isStaff();
  if (staff) return { merchant, promise, asStaff: true };
  const key = await buyerKey();
  const session = sessions.get(promise.sessionId);
  if (!session || session.anonKey !== key || session.merchantId !== merchant.id) {
    throw new ApiError(404, "NOT_FOUND", "Promise не найден");
  }
  return { merchant, promise, asStaff: false };
}

/** Cached capabilities without a network call (status pages call ensureDiscovery explicitly). */
export function cachedCapabilities(merchantId: string): Capabilities {
  const conn = resolveConnection(merchantId);
  return capabilitiesFromIntegration(integrations.getMcp(merchantId), conn.ok, conn.ok ? null : conn.message);
}

export function promiseView(merchant: Merchant, promise: PromiseRecord, asStaff: boolean) {
  const pays = payments.listByPromise(merchant.id, promise.id).map((p) => ({
    id: p.id,
    externalPaymentId: p.externalPaymentId,
    providerStatus: p.providerStatus,
    attemptState: p.attemptState,
    confirmationUrl: p.attemptState === "PENDING" ? p.confirmationUrl : null,
    amountMinor: p.amountMinor,
    currency: p.currency,
    description: p.description,
    error: p.error,
    checkCount: p.checkCount,
    lastCheckedAt: p.lastCheckedAt,
    createdAt: p.createdAt,
    active: p.activeLock !== null,
  }));
  return {
    promise: {
      id: promise.id,
      code: promise.code,
      mode: promise.mode,
      goal: promise.goal,
      intent: promise.intent,
      terms: promise.terms,
      termsVersion: promise.termsVersion,
      termsHash: promise.termsHash,
      amountMinor: promise.amountMinor,
      currency: promise.currency,
      deadlineAt: promise.deadlineAt,
      timezone: promise.timezone,
      priority: promise.priority,
      status: promise.status,
      paymentMode: promise.paymentMode,
      buyerContact: asStaff ? promise.buyerContact : promise.buyerContact ? { ...promise.buyerContact } : null,
      approvedAt: promise.approvedAt,
      rescueSpentMinor: promise.rescueSpentMinor,
      delivery: promise.delivery,
      createdAt: promise.createdAt,
      updatedAt: promise.updatedAt,
    },
    merchant: { id: merchant.id, name: merchant.name, timezone: merchant.timezone, rescueBudgetMinor: merchant.policy.rescueBudgetMinor, receiptsEnabled: merchant.config.receipt.enabled, demoOrdersWithoutPayment: merchant.config.features.demoOrdersWithoutPayment },
    payments: pays,
    refunds: refunds.listByPromise(merchant.id, promise.id),
    refundable: refundableMinor(merchant, promise.id),
    timeline: timeline.forPromise(merchant.id, promise.id),
    actions: agentActions.forPromise(merchant.id, promise.id),
    agentRuns: asStaff ? agentRuns.forPromise(merchant.id, promise.id) : [],
    mcpTraces: asStaff ? mcpTraces.forPromise(merchant.id, promise.id) : [],
    capabilities: cachedCapabilities(merchant.id),
    asStaff,
  };
}

export type PromiseView = ReturnType<typeof promiseView>;

export function tenantSummary(merchant: Merchant) {
  const integration = integrations.getMcp(merchant.id);
  const conn = resolveConnection(merchant.id);
  const llmStatus = llm();
  return {
    id: merchant.id,
    slug: merchant.slug,
    name: merchant.name,
    timezone: merchant.timezone,
    currency: merchant.currency,
    isSeed: merchant.isSeed,
    config: merchant.config,
    policy: merchant.policy,
    mcp: {
      ...cachedCapabilities(merchant.id),
      url: env().YOOKASSA_MCP_URL,
      secretSource: integration?.secretRef ? (integration.secretRef.startsWith("env:") ? "server .env" : "encrypted store") : null,
      tokenMasked: conn.ok ? maskToken(conn.config.token) : null,
      gatewayId: integration?.gatewayId ?? null,
    },
    llm: { status: llmStatus.status, label: llmStatus.label },
  };
}

export function recordStaffIntervention(merchant: Merchant, promise: PromiseRecord, kind: string) {
  experiments.add({ merchantId: merchant.id, sessionId: promise.sessionId, mode: promise.mode, eventName: "staff_intervention", metadata: { kind } });
}
