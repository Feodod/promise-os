import "server-only";
import { ApiError, buyerKey, currentTenant, isStaff } from "./context";
import { agentActions, agentRuns, experiments, integrations, mcpTraces, payments, promises, recoveryCases, refunds, sessions, timeline, type Merchant, type PromiseRecord } from "./repo";
import { capabilitiesFromIntegration, ensureDiscovery, resolveConnection, type Capabilities } from "./mcp/yookassa";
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

/** After a failed discovery, buyer-triggered tools/list is retried at most this often per tenant. */
const BUYER_DISCOVERY_MIN_INTERVAL_MS = 30_000;

/** One tools/list in flight per tenant: parallel buyer reads (page polls, header, assistant) share it. */
const inFlightDiscovery = new Map<string, Promise<Capabilities>>();

/**
 * Discovery for buyer-triggered paths: deduplicated per tenant, and after a failed tools/list
 * (ERROR / REAUTH_REQUIRED) the cached snapshot is returned without a network call for 30 s.
 */
function buyerDiscovery(merchantId: string): Promise<Capabilities> {
  const cached = cachedCapabilities(merchantId);
  if (!cached.configured) return Promise.resolve(cached);
  const failed = cached.status === "ERROR" || cached.status === "REAUTH_REQUIRED";
  const checkedAgo = cached.lastCheckedAt ? Date.now() - Date.parse(cached.lastCheckedAt) : Number.POSITIVE_INFINITY;
  if (failed && checkedAgo < BUYER_DISCOVERY_MIN_INTERVAL_MS) return Promise.resolve(cached);
  const pending = inFlightDiscovery.get(merchantId);
  if (pending) return pending;
  const run = ensureDiscovery(merchantId).finally(() => inFlightDiscovery.delete(merchantId));
  inFlightDiscovery.set(merchantId, run);
  return run;
}

/**
 * Capabilities for buyer-facing responses. A configured tenant that was never discovered (fresh seed,
 * demo reset, new token) or whose snapshot is stale gets a tools/list via ensureDiscovery (10-minute cache),
 * so buyers see live checkout without a staff member pressing «Проверить MCP» first.
 */
export async function freshCapabilities(merchantId: string): Promise<Capabilities> {
  return buyerDiscovery(merchantId);
}

/**
 * Demo order without payment is possible: feature on, APP_MODE=demo, no usable live MCP (see below), and no
 * payment attempt for this Promise (one may exist at the provider; the server refuses with PAYMENT_EXISTS).
 */
function demoOrderAvailable(merchant: Merchant, caps: Capabilities, hasPaymentAttempts: boolean): boolean {
  return (
    merchant.config.features.demoOrdersWithoutPayment &&
    env().APP_MODE === "demo" &&
    (!caps.configured || caps.status === "MISSING_TOOLS") &&
    !hasPaymentAttempts
  );
}

/**
 * Demo order without payment is a rehearsal path for tenants WITHOUT a live MCP connection, in APP_MODE=demo only.
 * A configured tenant is refused unless a successful tools/list proved create_payment/get_payment are missing.
 * Returns the capabilities that were used for the decision.
 */
export async function assertDemoOrderAllowed(merchantId: string): Promise<Capabilities> {
  if (env().APP_MODE !== "demo") {
    throw new ApiError(403, "DEMO_ONLY", "Демо-заказ без оплаты доступен только в демо-режиме (APP_MODE=demo)");
  }
  if (!resolveConnection(merchantId).ok) return cachedCapabilities(merchantId);
  const caps = await buyerDiscovery(merchantId);
  if (caps.liveCheckout) {
    throw new ApiError(409, "LIVE_AVAILABLE", "Live-оплата через MCP доступна — демо-заказ без оплаты не нужен");
  }
  if (caps.status !== "MISSING_TOOLS") {
    throw new ApiError(503, "MCP_UNAVAILABLE", "MCP ЮKassa подключён, но сейчас недоступен — демо-заказ без оплаты запрещён. Повторите оплату позже");
  }
  return caps;
}

/** `capabilities` overrides the cached snapshot (pass freshCapabilities() in buyer-facing reads). */
/**
 * The order's recovery invoice (sales recovery) while it holds the order lock: the buyer page shows its payment link
 * instead of «Оплатить» / «Отменить» (both would be refused while the invoice may be paid).
 */
function recoveryInvoiceView(merchant: Merchant, promiseId: string) {
  const held = recoveryCases.forPromise(merchant.id, promiseId).find((c) => c.activeLock);
  if (!held) return null;
  const sent = held.state === "INVOICE_SENT";
  return {
    state: held.state,
    url: sent && held.invoiceUrl && /^https:\/\//i.test(held.invoiceUrl) ? held.invoiceUrl : null,
    amountMinor: held.invoiceAmountMinor,
    currency: held.currency,
    expiresAt: sent ? held.invoiceExpiresAt : null,
  };
}

export function promiseView(merchant: Merchant, promise: PromiseRecord, asStaff: boolean, capabilities?: Capabilities) {
  const caps = capabilities ?? cachedCapabilities(merchant.id);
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
    merchant: { id: merchant.id, name: merchant.name, timezone: merchant.timezone, rescueBudgetMinor: merchant.policy.rescueBudgetMinor, receiptsEnabled: merchant.config.receipt.enabled, demoOrdersWithoutPayment: demoOrderAvailable(merchant, caps, pays.length > 0) },
    payments: pays,
    recoveryInvoice: recoveryInvoiceView(merchant, promise.id),
    refunds: refunds.listByPromise(merchant.id, promise.id),
    refundable: refundableMinor(merchant, promise.id),
    timeline: timeline.forPromise(merchant.id, promise.id),
    actions: agentActions.forPromise(merchant.id, promise.id),
    agentRuns: asStaff ? agentRuns.forPromise(merchant.id, promise.id) : [],
    mcpTraces: asStaff ? mcpTraces.forPromise(merchant.id, promise.id) : [],
    capabilities: caps,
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
