import "server-only";
import type { SQLInputValue } from "node:sqlite";
import { db, isUniqueViolation, json, newId, nowIso } from "./db";
import type { EventSource, PaymentAttemptState, PaymentMode, PromiseStatus, SessionMode } from "@/lib/domain/types";
import type { BuyerContact, BuyerIntent, MerchantPolicy, TenantConfig } from "@/lib/domain/schemas";

/* ================================================================== */
/* Types                                                               */
/* ================================================================== */

export type Merchant = {
  id: string;
  slug: string;
  name: string;
  timezone: string;
  currency: string;
  policy: MerchantPolicy;
  config: TenantConfig;
  isSeed: boolean;
  createdAt: string;
};

export type CatalogItem = {
  id: string;
  merchantId: string;
  sku: string;
  name: string;
  description: string;
  category: string;
  priceMinor: number;
  currency: string;
  stock: number;
  attributes: Record<string, string | number | boolean>;
  active: boolean;
  updatedAt: string;
};

export type McpIntegration = {
  id: string;
  merchantId: string;
  secretRef: string | null;
  gatewayId: string | null;
  connectionStatus: "NOT_CONFIGURED" | "HEALTHY" | "ERROR" | "REAUTH_REQUIRED" | "MISSING_TOOLS";
  tools: DiscoveredTool[] | null;
  lastCheckedAt: string | null;
  lastError: string | null;
};

export type DiscoveredTool = { name: string; description: string | null; inputSchema: unknown };

export type PromiseTerms = {
  items: { sku: string; title: string; quantity: number; unitPriceMinor: number; lineTotalMinor: number }[];
  deliveryOption: { id: string; name: string; provider: string; priceMinor: number; etaIso: string };
  amountMinor: number;
  currency: string;
  deadlineIso: string | null;
  deadlineText: string | null;
  substitutionPolicy: string;
  conditions: string[];
  merchantName: string;
};

export type PromiseRecord = {
  id: string;
  merchantId: string;
  sessionId: string;
  mode: SessionMode;
  code: string;
  goal: string;
  intent: BuyerIntent | null;
  terms: PromiseTerms;
  termsVersion: number;
  termsHash: string;
  amountMinor: number;
  currency: string;
  deadlineAt: string | null;
  timezone: string;
  priority: string;
  status: PromiseStatus;
  paymentMode: PaymentMode;
  buyerContact: BuyerContact | null;
  approvedAt: string | null;
  approvedTermsHash: string | null;
  rescueSpentMinor: number;
  delivery: DeliveryState;
  createdAt: string;
  updatedAt: string;
};

export type DeliveryState = {
  optionId: string;
  provider: string;
  etaIso: string;
  /** ETA is a forecast, never a fact. */
  etaIsForecast: true;
  deliveredAt: string | null;
  simulated: boolean;
};

export type PaymentRecord = {
  id: string;
  merchantId: string;
  promiseId: string;
  provider: string;
  externalPaymentId: string | null;
  providerStatus: string | null;
  confirmationUrl: string | null;
  amountMinor: number;
  currency: string;
  description: string;
  attemptState: PaymentAttemptState;
  activeLock: string | null;
  rawResponse: unknown;
  error: string | null;
  checkCount: number;
  lastCheckedAt: string | null;
  sentAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type RefundRecord = {
  id: string;
  merchantId: string;
  promiseId: string;
  paymentId: string;
  externalRefundId: string | null;
  providerStatus: string | null;
  amountMinor: number;
  reason: string;
  state: "REQUESTED" | "APPROVED_SENDING" | "CREATED" | "SUCCEEDED" | "CANCELED" | "REJECTED_BY_STAFF" | "FAILED" | "OUTCOME_UNKNOWN" | "MANUAL";
  activeLock: string | null;
  raw: unknown;
  error: string | null;
  requestedBy: string;
  decidedBy: string | null;
  createdAt: string;
  updatedAt: string;
};

export type TimelineEvent = {
  id: string;
  merchantId: string;
  promiseId: string | null;
  eventType: string;
  source: EventSource;
  simulated: boolean;
  actor: string;
  title: string;
  metadata: Record<string, unknown> | null;
  occurredAt: string;
};

export type AgentAction = {
  id: string;
  merchantId: string;
  promiseId: string;
  actionType: string;
  proposal: Record<string, unknown>;
  policyVerdict: Record<string, unknown> | null;
  decision: string | null;
  approvalRequired: boolean;
  status: "PROPOSED" | "AUTO_APPLIED" | "AWAITING_HUMAN" | "APPROVED_APPLIED" | "REJECTED" | "BLOCKED" | "SUPERSEDED";
  decidedBy: string | null;
  createdAt: string;
  updatedAt: string;
};

export type AgentRun = {
  id: string;
  merchantId: string;
  promiseId: string | null;
  conversationId: string | null;
  kind: string;
  provider: string;
  model: string;
  inputRedacted: string;
  output: unknown;
  status: "OK" | "ERROR";
  error: string | null;
  latencyMs: number | null;
  createdAt: string;
};

export type ConversationMessage = { role: "user" | "assistant"; content: string; at: string };

export type Conversation = {
  id: string;
  merchantId: string;
  sessionId: string;
  messages: ConversationMessage[];
  intent: BuyerIntent | null;
  offers: unknown;
  promiseId: string | null;
  createdAt: string;
  updatedAt: string;
};

export type McpTrace = {
  id: string;
  merchantId: string;
  promiseId: string | null;
  operation: string;
  tool: string | null;
  args: unknown;
  result: unknown;
  ok: boolean;
  error: string | null;
  durationMs: number;
  createdAt: string;
};

type Row = Record<string, SQLInputValue>;

function all(sql: string, ...params: SQLInputValue[]): Row[] {
  return db().prepare(sql).all(...params) as Row[];
}
function one(sql: string, ...params: SQLInputValue[]): Row | undefined {
  return db().prepare(sql).get(...params) as Row | undefined;
}
function run(sql: string, ...params: SQLInputValue[]) {
  return db().prepare(sql).run(...params);
}
const s = (v: SQLInputValue) => (v === null || v === undefined ? null : String(v));
const n = (v: SQLInputValue) => Number(v);

/* ================================================================== */
/* Merchants                                                           */
/* ================================================================== */

function mapMerchant(r: Row): Merchant {
  return {
    id: String(r.id),
    slug: String(r.slug),
    name: String(r.name),
    timezone: String(r.timezone),
    currency: String(r.currency),
    policy: json(s(r.policy_json), {} as MerchantPolicy),
    config: json(s(r.config_json), {} as TenantConfig),
    isSeed: n(r.is_seed) === 1,
    createdAt: String(r.created_at),
  };
}

export const merchants = {
  list(): Merchant[] {
    return all("SELECT * FROM merchants ORDER BY is_seed DESC, created_at").map(mapMerchant);
  },
  get(id: string): Merchant | null {
    const r = one("SELECT * FROM merchants WHERE id = ?", id);
    return r ? mapMerchant(r) : null;
  },
  upsert(m: Omit<Merchant, "createdAt">) {
    const now = nowIso();
    run(
      `INSERT INTO merchants (id, slug, name, timezone, currency, policy_json, config_json, is_seed, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET slug=excluded.slug, name=excluded.name, timezone=excluded.timezone,
         currency=excluded.currency, policy_json=excluded.policy_json, config_json=excluded.config_json, updated_at=excluded.updated_at`,
      m.id,
      m.slug,
      m.name,
      m.timezone,
      m.currency,
      JSON.stringify(m.policy),
      JSON.stringify(m.config),
      m.isSeed ? 1 : 0,
      now,
      now,
    );
  },
  updatePolicy(id: string, policy: MerchantPolicy) {
    run("UPDATE merchants SET policy_json = ?, updated_at = ? WHERE id = ?", JSON.stringify(policy), nowIso(), id);
  },
  updateConfig(id: string, config: TenantConfig) {
    run("UPDATE merchants SET config_json = ?, updated_at = ? WHERE id = ?", JSON.stringify(config), nowIso(), id);
  },
  updateProfile(id: string, p: { name: string; timezone: string }) {
    run("UPDATE merchants SET name = ?, timezone = ?, updated_at = ? WHERE id = ?", p.name, p.timezone, nowIso(), id);
  },
};

/* ================================================================== */
/* MCP integrations                                                    */
/* ================================================================== */

function mapIntegration(r: Row): McpIntegration {
  return {
    id: String(r.id),
    merchantId: String(r.merchant_id),
    secretRef: s(r.secret_ref),
    gatewayId: s(r.gateway_id),
    connectionStatus: String(r.connection_status) as McpIntegration["connectionStatus"],
    tools: json<DiscoveredTool[] | null>(s(r.tools_json), null),
    lastCheckedAt: s(r.last_checked_at),
    lastError: s(r.last_error),
  };
}

export const integrations = {
  getMcp(merchantId: string): McpIntegration | null {
    const r = one("SELECT * FROM merchant_integrations WHERE merchant_id = ? AND provider = 'yookassa_mcp'", merchantId);
    return r ? mapIntegration(r) : null;
  },
  setSecret(merchantId: string, secretRef: string | null, gatewayId: string | null) {
    run(
      `INSERT INTO merchant_integrations (id, merchant_id, provider, secret_ref, gateway_id, connection_status)
       VALUES (?, ?, 'yookassa_mcp', ?, ?, 'NOT_CONFIGURED')
       ON CONFLICT(merchant_id, provider) DO UPDATE SET secret_ref = excluded.secret_ref, gateway_id = excluded.gateway_id,
         connection_status = 'NOT_CONFIGURED', tools_json = NULL, last_error = NULL`,
      newId(),
      merchantId,
      secretRef,
      gatewayId,
    );
  },
  recordDiscovery(
    merchantId: string,
    status: McpIntegration["connectionStatus"],
    tools: DiscoveredTool[] | null,
    error: string | null,
  ) {
    run(
      `UPDATE merchant_integrations SET connection_status = ?, tools_json = ?, last_checked_at = ?, last_error = ?
       WHERE merchant_id = ? AND provider = 'yookassa_mcp'`,
      status,
      tools ? JSON.stringify(tools) : null,
      nowIso(),
      error,
      merchantId,
    );
  },
};

/* ================================================================== */
/* Catalog                                                             */
/* ================================================================== */

function mapItem(r: Row): CatalogItem {
  return {
    id: String(r.id),
    merchantId: String(r.merchant_id),
    sku: String(r.sku),
    name: String(r.name),
    description: String(r.description),
    category: String(r.category),
    priceMinor: n(r.price_minor),
    currency: String(r.currency),
    stock: n(r.stock),
    attributes: json(s(r.attributes_json), {}),
    active: n(r.active) === 1,
    updatedAt: String(r.updated_at),
  };
}

export const catalog = {
  list(merchantId: string, opts: { activeOnly?: boolean } = {}): CatalogItem[] {
    const sql = opts.activeOnly
      ? "SELECT * FROM catalog_items WHERE merchant_id = ? AND active = 1 ORDER BY category, price_minor"
      : "SELECT * FROM catalog_items WHERE merchant_id = ? ORDER BY category, price_minor";
    return all(sql, merchantId).map(mapItem);
  },
  getBySku(merchantId: string, sku: string): CatalogItem | null {
    const r = one("SELECT * FROM catalog_items WHERE merchant_id = ? AND sku = ?", merchantId, sku);
    return r ? mapItem(r) : null;
  },
  upsert(merchantId: string, item: Omit<CatalogItem, "id" | "merchantId" | "updatedAt">) {
    run(
      `INSERT INTO catalog_items (id, merchant_id, sku, name, description, category, price_minor, currency, stock, attributes_json, active, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(merchant_id, sku) DO UPDATE SET name=excluded.name, description=excluded.description, category=excluded.category,
         price_minor=excluded.price_minor, currency=excluded.currency, stock=excluded.stock, attributes_json=excluded.attributes_json,
         active=excluded.active, updated_at=excluded.updated_at`,
      newId(),
      merchantId,
      item.sku,
      item.name,
      item.description,
      item.category,
      item.priceMinor,
      item.currency,
      item.stock,
      JSON.stringify(item.attributes),
      item.active ? 1 : 0,
      nowIso(),
    );
  },
  categories(merchantId: string): string[] {
    return all("SELECT DISTINCT category FROM catalog_items WHERE merchant_id = ? AND active = 1 ORDER BY category", merchantId).map(
      (r) => String(r.category),
    );
  },
};

/* ================================================================== */
/* Sessions & conversations & carts                                    */
/* ================================================================== */

export const sessions = {
  findOrCreate(merchantId: string, anonKey: string, mode: SessionMode): { id: string; created: boolean } {
    const r = one(
      "SELECT id FROM customer_sessions WHERE merchant_id = ? AND anonymous_session_key = ? AND mode = ? ORDER BY created_at DESC LIMIT 1",
      merchantId,
      anonKey,
      mode,
    );
    if (r) return { id: String(r.id), created: false };
    const id = newId();
    run(
      "INSERT INTO customer_sessions (id, merchant_id, mode, anonymous_session_key, created_at) VALUES (?, ?, ?, ?, ?)",
      id,
      merchantId,
      mode,
      anonKey,
      nowIso(),
    );
    return { id, created: true };
  },
  /** Start a fresh measured session (e.g. "Новая покупка"). */
  create(merchantId: string, anonKey: string, mode: SessionMode): string {
    const id = newId();
    run(
      "INSERT INTO customer_sessions (id, merchant_id, mode, anonymous_session_key, created_at) VALUES (?, ?, ?, ?, ?)",
      id,
      merchantId,
      mode,
      anonKey,
      nowIso(),
    );
    return id;
  },
  get(id: string): { id: string; merchantId: string; mode: SessionMode; anonKey: string; createdAt: string } | null {
    const r = one("SELECT * FROM customer_sessions WHERE id = ?", id);
    return r
      ? {
          id: String(r.id),
          merchantId: String(r.merchant_id),
          mode: String(r.mode) as SessionMode,
          anonKey: String(r.anonymous_session_key),
          createdAt: String(r.created_at),
        }
      : null;
  },
};

function mapConversation(r: Row): Conversation {
  return {
    id: String(r.id),
    merchantId: String(r.merchant_id),
    sessionId: String(r.session_id),
    messages: json(s(r.messages_json), []),
    intent: json(s(r.intent_json), null),
    offers: json(s(r.offers_json), null),
    promiseId: s(r.promise_id),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export const conversations = {
  get(merchantId: string, id: string): Conversation | null {
    const r = one("SELECT * FROM conversations WHERE merchant_id = ? AND id = ?", merchantId, id);
    return r ? mapConversation(r) : null;
  },
  create(merchantId: string, sessionId: string): Conversation {
    const id = newId();
    const now = nowIso();
    run(
      "INSERT INTO conversations (id, merchant_id, session_id, messages_json, created_at, updated_at) VALUES (?, ?, ?, '[]', ?, ?)",
      id,
      merchantId,
      sessionId,
      now,
      now,
    );
    return conversations.get(merchantId, id)!;
  },
  save(c: Pick<Conversation, "id" | "merchantId" | "messages" | "intent" | "offers" | "promiseId">) {
    run(
      "UPDATE conversations SET messages_json = ?, intent_json = ?, offers_json = ?, promise_id = ?, updated_at = ? WHERE id = ? AND merchant_id = ?",
      JSON.stringify(c.messages),
      c.intent ? JSON.stringify(c.intent) : null,
      c.offers ? JSON.stringify(c.offers) : null,
      c.promiseId,
      nowIso(),
      c.id,
      c.merchantId,
    );
  },
};

export type CartLine = { sku: string; quantity: number };

export const carts = {
  get(merchantId: string, sessionId: string): { items: CartLine[]; deliveryOptionId: string | null } {
    const r = one("SELECT * FROM carts WHERE merchant_id = ? AND session_id = ?", merchantId, sessionId);
    return r ? { items: json(s(r.items_json), []), deliveryOptionId: s(r.delivery_option_id) } : { items: [], deliveryOptionId: null };
  },
  save(merchantId: string, sessionId: string, items: CartLine[], deliveryOptionId: string | null) {
    run(
      `INSERT INTO carts (session_id, merchant_id, items_json, delivery_option_id, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET items_json = excluded.items_json, delivery_option_id = excluded.delivery_option_id, updated_at = excluded.updated_at`,
      sessionId,
      merchantId,
      JSON.stringify(items),
      deliveryOptionId,
      nowIso(),
    );
  },
};

/* ================================================================== */
/* Promises                                                            */
/* ================================================================== */

function mapPromise(r: Row): PromiseRecord {
  return {
    id: String(r.id),
    merchantId: String(r.merchant_id),
    sessionId: String(r.session_id),
    mode: String(r.mode) as SessionMode,
    code: String(r.code),
    goal: String(r.goal),
    intent: json(s(r.intent_json), null),
    terms: json(s(r.terms_json), {} as PromiseTerms),
    termsVersion: n(r.terms_version),
    termsHash: String(r.terms_hash),
    amountMinor: n(r.amount_minor),
    currency: String(r.currency),
    deadlineAt: s(r.deadline_at),
    timezone: String(r.timezone),
    priority: String(r.priority),
    status: String(r.status) as PromiseStatus,
    paymentMode: String(r.payment_mode) as PaymentMode,
    buyerContact: json(s(r.buyer_contact_json), null),
    approvedAt: s(r.approved_at),
    approvedTermsHash: s(r.approved_terms_hash),
    rescueSpentMinor: n(r.rescue_spent_minor),
    delivery: json(s(r.delivery_json), {} as DeliveryState),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export const promises = {
  /** Tenant-scoped lookup: a Promise of another merchant is never returned. */
  get(merchantId: string, id: string): PromiseRecord | null {
    const r = one("SELECT * FROM promises WHERE merchant_id = ? AND id = ?", merchantId, id);
    return r ? mapPromise(r) : null;
  },
  list(merchantId: string, limit = 100): PromiseRecord[] {
    return all("SELECT * FROM promises WHERE merchant_id = ? ORDER BY created_at DESC LIMIT ?", merchantId, limit).map(mapPromise);
  },
  listBySession(merchantId: string, sessionIds: string[]): PromiseRecord[] {
    if (sessionIds.length === 0) return [];
    const marks = sessionIds.map(() => "?").join(",");
    return all(
      `SELECT * FROM promises WHERE merchant_id = ? AND session_id IN (${marks}) ORDER BY created_at DESC`,
      merchantId,
      ...sessionIds,
    ).map(mapPromise);
  },
  insert(p: PromiseRecord, items: { catalogItemId: string; sku: string; title: string; quantity: number; unitPriceMinor: number; lineTotalMinor: number }[]) {
    run(
      `INSERT INTO promises (id, merchant_id, session_id, mode, code, goal, intent_json, terms_json, terms_version, terms_hash, amount_minor,
        currency, deadline_at, timezone, priority, status, payment_mode, buyer_contact_json, approved_at, approved_terms_hash,
        rescue_spent_minor, delivery_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      p.id,
      p.merchantId,
      p.sessionId,
      p.mode,
      p.code,
      p.goal,
      p.intent ? JSON.stringify(p.intent) : null,
      JSON.stringify(p.terms),
      p.termsVersion,
      p.termsHash,
      p.amountMinor,
      p.currency,
      p.deadlineAt,
      p.timezone,
      p.priority,
      p.status,
      p.paymentMode,
      p.buyerContact ? JSON.stringify(p.buyerContact) : null,
      p.approvedAt,
      p.approvedTermsHash,
      p.rescueSpentMinor,
      JSON.stringify(p.delivery),
      p.createdAt,
      p.updatedAt,
    );
    for (const it of items) {
      run(
        `INSERT INTO promise_items (id, promise_id, merchant_id, catalog_item_id, sku_snapshot, title_snapshot, quantity, unit_price_minor, line_total_minor)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        newId(),
        p.id,
        p.merchantId,
        it.catalogItemId,
        it.sku,
        it.title,
        it.quantity,
        it.unitPriceMinor,
        it.lineTotalMinor,
      );
    }
  },
  /** Optimistic update: only succeeds if the status is still `expectedStatus`. */
  update(
    merchantId: string,
    id: string,
    expectedStatus: PromiseStatus,
    patch: Partial<Pick<PromiseRecord, "status" | "terms" | "termsVersion" | "termsHash" | "amountMinor" | "buyerContact" | "approvedAt" | "approvedTermsHash" | "rescueSpentMinor" | "delivery" | "paymentMode">>,
  ): boolean {
    const sets: string[] = [];
    const vals: SQLInputValue[] = [];
    const map: Record<string, [string, (v: never) => SQLInputValue]> = {
      status: ["status", (v: string) => v],
      terms: ["terms_json", (v: unknown) => JSON.stringify(v)],
      termsVersion: ["terms_version", (v: number) => v],
      termsHash: ["terms_hash", (v: string) => v],
      amountMinor: ["amount_minor", (v: number) => v],
      buyerContact: ["buyer_contact_json", (v: unknown) => (v ? JSON.stringify(v) : null)],
      approvedAt: ["approved_at", (v: string | null) => v],
      approvedTermsHash: ["approved_terms_hash", (v: string | null) => v],
      rescueSpentMinor: ["rescue_spent_minor", (v: number) => v],
      delivery: ["delivery_json", (v: unknown) => JSON.stringify(v)],
      paymentMode: ["payment_mode", (v: string) => v],
    };
    for (const [k, v] of Object.entries(patch)) {
      const m = map[k];
      if (!m) continue;
      sets.push(`${m[0]} = ?`);
      vals.push(m[1](v as never));
    }
    sets.push("updated_at = ?");
    vals.push(nowIso());
    const res = run(
      `UPDATE promises SET ${sets.join(", ")} WHERE merchant_id = ? AND id = ? AND status = ?`,
      ...vals,
      merchantId,
      id,
      expectedStatus,
    );
    return Number(res.changes) === 1;
  },
  countByStatus(merchantId: string): Record<string, number> {
    const out: Record<string, number> = {};
    for (const r of all("SELECT status, COUNT(*) AS c FROM promises WHERE merchant_id = ? GROUP BY status", merchantId)) {
      out[String(r.status)] = n(r.c);
    }
    return out;
  },
};

/* ================================================================== */
/* Payments                                                            */
/* ================================================================== */

function mapPayment(r: Row): PaymentRecord {
  return {
    id: String(r.id),
    merchantId: String(r.merchant_id),
    promiseId: String(r.promise_id),
    provider: String(r.provider),
    externalPaymentId: s(r.external_payment_id),
    providerStatus: s(r.provider_status),
    confirmationUrl: s(r.confirmation_url),
    amountMinor: n(r.amount_minor),
    currency: String(r.currency),
    description: String(r.description),
    attemptState: String(r.attempt_state) as PaymentAttemptState,
    activeLock: s(r.active_lock),
    rawResponse: json(s(r.raw_response_json), null),
    error: s(r.error),
    checkCount: n(r.check_count),
    lastCheckedAt: s(r.last_checked_at),
    sentAt: s(r.sent_at),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export const payments = {
  get(merchantId: string, id: string): PaymentRecord | null {
    const r = one("SELECT * FROM payments WHERE merchant_id = ? AND id = ?", merchantId, id);
    return r ? mapPayment(r) : null;
  },
  listByPromise(merchantId: string, promiseId: string): PaymentRecord[] {
    return all("SELECT * FROM payments WHERE merchant_id = ? AND promise_id = ? ORDER BY created_at DESC", merchantId, promiseId).map(
      mapPayment,
    );
  },
  activeForPromise(merchantId: string, promiseId: string): PaymentRecord | null {
    const r = one("SELECT * FROM payments WHERE merchant_id = ? AND active_lock = ?", merchantId, promiseId);
    return r ? mapPayment(r) : null;
  },
  list(merchantId: string, limit = 100): PaymentRecord[] {
    return all("SELECT * FROM payments WHERE merchant_id = ? ORDER BY created_at DESC LIMIT ?", merchantId, limit).map(mapPayment);
  },
  /**
   * Is this provider payment id recorded on any attempt other than `exceptAttemptId`? Deliberately across
   * tenants: demo merchants may share one YooKassa shop, and a provider payment belongs to one attempt only.
   */
  isExternalIdTaken(externalPaymentId: string, exceptAttemptId: string): boolean {
    return one("SELECT 1 AS taken FROM payments WHERE external_payment_id = ? AND id <> ? LIMIT 1", externalPaymentId, exceptAttemptId) !== undefined;
  },
  /** Throws a UNIQUE violation if another active attempt holds the lock for this Promise. */
  insertReserved(p: { merchantId: string; promiseId: string; amountMinor: number; currency: string; description: string }): PaymentRecord {
    const id = newId();
    const now = nowIso();
    run(
      `INSERT INTO payments (id, merchant_id, promise_id, provider, amount_minor, currency, description, attempt_state, active_lock, created_at, updated_at)
       VALUES (?, ?, ?, 'yookassa_mcp', ?, ?, ?, 'CREATING', ?, ?, ?)`,
      id,
      p.merchantId,
      p.promiseId,
      p.amountMinor,
      p.currency,
      p.description,
      p.promiseId,
      now,
      now,
    );
    return payments.get(p.merchantId, id)!;
  },
  update(
    merchantId: string,
    id: string,
    patch: Partial<{
      externalPaymentId: string | null;
      providerStatus: string | null;
      confirmationUrl: string | null;
      attemptState: PaymentAttemptState;
      releaseLock: boolean;
      rawResponse: unknown;
      error: string | null;
      markChecked: boolean;
      sentAt: string;
    }>,
  ) {
    const sets: string[] = [];
    const vals: SQLInputValue[] = [];
    if ("externalPaymentId" in patch) {
      sets.push("external_payment_id = ?");
      vals.push(patch.externalPaymentId ?? null);
    }
    if ("providerStatus" in patch) {
      sets.push("provider_status = ?");
      vals.push(patch.providerStatus ?? null);
    }
    if ("confirmationUrl" in patch) {
      sets.push("confirmation_url = ?");
      vals.push(patch.confirmationUrl ?? null);
    }
    if (patch.attemptState) {
      sets.push("attempt_state = ?");
      vals.push(patch.attemptState);
    }
    if (patch.releaseLock) sets.push("active_lock = NULL");
    if ("rawResponse" in patch) {
      sets.push("raw_response_json = ?");
      vals.push(JSON.stringify(patch.rawResponse ?? null));
    }
    if ("error" in patch) {
      sets.push("error = ?");
      vals.push(patch.error ?? null);
    }
    if (patch.markChecked) {
      sets.push("check_count = check_count + 1", "last_checked_at = ?");
      vals.push(nowIso());
    }
    if (patch.sentAt) {
      sets.push("sent_at = ?");
      vals.push(patch.sentAt);
    }
    sets.push("updated_at = ?");
    vals.push(nowIso());
    run(`UPDATE payments SET ${sets.join(", ")} WHERE merchant_id = ? AND id = ?`, ...vals, merchantId, id);
  },
};

/* ================================================================== */
/* Refunds                                                             */
/* ================================================================== */

function mapRefund(r: Row): RefundRecord {
  return {
    id: String(r.id),
    merchantId: String(r.merchant_id),
    promiseId: String(r.promise_id),
    paymentId: String(r.payment_id),
    externalRefundId: s(r.external_refund_id),
    providerStatus: s(r.provider_status),
    amountMinor: n(r.amount_minor),
    reason: String(r.reason),
    state: String(r.state) as RefundRecord["state"],
    activeLock: s(r.active_lock),
    raw: json(s(r.raw_json), null),
    error: s(r.error),
    requestedBy: String(r.requested_by),
    decidedBy: s(r.decided_by),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export const refunds = {
  get(merchantId: string, id: string): RefundRecord | null {
    const r = one("SELECT * FROM refunds WHERE merchant_id = ? AND id = ?", merchantId, id);
    return r ? mapRefund(r) : null;
  },
  listByPromise(merchantId: string, promiseId: string): RefundRecord[] {
    return all("SELECT * FROM refunds WHERE merchant_id = ? AND promise_id = ? ORDER BY created_at DESC", merchantId, promiseId).map(mapRefund);
  },
  /** Refunds that still need staff attention (decision, reconciliation, or a manual refund in the YooKassa dashboard). */
  listOpen(merchantId: string): RefundRecord[] {
    return all(
      "SELECT * FROM refunds WHERE merchant_id = ? AND state IN ('REQUESTED','APPROVED_SENDING','OUTCOME_UNKNOWN','MANUAL') ORDER BY created_at",
      merchantId,
    ).map(mapRefund);
  },
  /** Local refund already linked to this provider refund id (a provider refund is adopted at most once). */
  findByExternalId(merchantId: string, externalRefundId: string): RefundRecord | null {
    const r = one("SELECT * FROM refunds WHERE merchant_id = ? AND external_refund_id = ?", merchantId, externalRefundId);
    return r ? mapRefund(r) : null;
  },
  insert(r: { merchantId: string; promiseId: string; paymentId: string; amountMinor: number; reason: string; requestedBy: string }): RefundRecord {
    const id = newId();
    const now = nowIso();
    run(
      `INSERT INTO refunds (id, merchant_id, promise_id, payment_id, amount_minor, reason, state, active_lock, requested_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'REQUESTED', ?, ?, ?, ?)`,
      id,
      r.merchantId,
      r.promiseId,
      r.paymentId,
      r.amountMinor,
      r.reason,
      r.paymentId,
      r.requestedBy,
      now,
      now,
    );
    return refunds.get(r.merchantId, id)!;
  },
  update(
    merchantId: string,
    id: string,
    expectedState: RefundRecord["state"],
    patch: Partial<{ state: RefundRecord["state"]; externalRefundId: string | null; providerStatus: string | null; raw: unknown; error: string | null; decidedBy: string; releaseLock: boolean }>,
  ): boolean {
    const sets: string[] = [];
    const vals: SQLInputValue[] = [];
    if (patch.state) {
      sets.push("state = ?");
      vals.push(patch.state);
    }
    if ("externalRefundId" in patch) {
      sets.push("external_refund_id = ?");
      vals.push(patch.externalRefundId ?? null);
    }
    if ("providerStatus" in patch) {
      sets.push("provider_status = ?");
      vals.push(patch.providerStatus ?? null);
    }
    if ("raw" in patch) {
      sets.push("raw_json = ?");
      vals.push(JSON.stringify(patch.raw ?? null));
    }
    if ("error" in patch) {
      sets.push("error = ?");
      vals.push(patch.error ?? null);
    }
    if (patch.decidedBy) {
      sets.push("decided_by = ?");
      vals.push(patch.decidedBy);
    }
    if (patch.releaseLock) sets.push("active_lock = NULL");
    sets.push("updated_at = ?");
    vals.push(nowIso());
    const res = run(`UPDATE refunds SET ${sets.join(", ")} WHERE merchant_id = ? AND id = ? AND state = ?`, ...vals, merchantId, id, expectedState);
    return Number(res.changes) === 1;
  },
};

/* ================================================================== */
/* Timeline, agent runs/actions, experiment events, MCP traces         */
/* ================================================================== */

function mapEvent(r: Row): TimelineEvent {
  return {
    id: String(r.id),
    merchantId: String(r.merchant_id),
    promiseId: s(r.promise_id),
    eventType: String(r.event_type),
    source: String(r.source) as EventSource,
    simulated: n(r.simulated) === 1,
    actor: String(r.actor),
    title: String(r.title),
    metadata: json(s(r.metadata_json), null),
    occurredAt: String(r.occurred_at),
  };
}

export const timeline = {
  add(e: {
    merchantId: string;
    promiseId: string | null;
    eventType: string;
    source: EventSource;
    actor: string;
    title: string;
    metadata?: Record<string, unknown>;
    occurredAt?: string;
  }): TimelineEvent {
    const id = newId();
    run(
      `INSERT INTO timeline_events (id, merchant_id, promise_id, event_type, source, simulated, actor, title, metadata_json, occurred_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      e.merchantId,
      e.promiseId,
      e.eventType,
      e.source,
      e.source === "SIMULATED" ? 1 : 0,
      e.actor,
      e.title,
      e.metadata ? JSON.stringify(e.metadata) : null,
      e.occurredAt ?? nowIso(),
    );
    return mapEvent(one("SELECT * FROM timeline_events WHERE id = ?", id)!);
  },
  forPromise(merchantId: string, promiseId: string): TimelineEvent[] {
    return all(
      "SELECT * FROM timeline_events WHERE merchant_id = ? AND promise_id = ? ORDER BY occurred_at, rowid",
      merchantId,
      promiseId,
    ).map(mapEvent);
  },
  recent(merchantId: string, limit = 50): TimelineEvent[] {
    return all("SELECT * FROM timeline_events WHERE merchant_id = ? ORDER BY occurred_at DESC, rowid DESC LIMIT ?", merchantId, limit).map(
      mapEvent,
    );
  },
};

function mapRun(r: Row): AgentRun {
  return {
    id: String(r.id),
    merchantId: String(r.merchant_id),
    promiseId: s(r.promise_id),
    conversationId: s(r.conversation_id),
    kind: String(r.kind),
    provider: String(r.provider),
    model: String(r.model),
    inputRedacted: String(r.input_redacted),
    output: json(s(r.output_json), null),
    status: String(r.status) as AgentRun["status"],
    error: s(r.error),
    latencyMs: r.latency_ms === null ? null : n(r.latency_ms),
    createdAt: String(r.created_at),
  };
}

export const agentRuns = {
  add(r: Omit<AgentRun, "id" | "createdAt">): string {
    const id = newId();
    run(
      `INSERT INTO agent_runs (id, merchant_id, promise_id, conversation_id, kind, provider, model, input_redacted, output_json, status, error, latency_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      r.merchantId,
      r.promiseId,
      r.conversationId,
      r.kind,
      r.provider,
      r.model,
      r.inputRedacted,
      r.output === undefined || r.output === null ? null : JSON.stringify(r.output),
      r.status,
      r.error,
      r.latencyMs,
      nowIso(),
    );
    return id;
  },
  linkConversationToPromise(merchantId: string, conversationId: string, promiseId: string) {
    run("UPDATE agent_runs SET promise_id = ? WHERE merchant_id = ? AND conversation_id = ? AND promise_id IS NULL", promiseId, merchantId, conversationId);
  },
  forPromise(merchantId: string, promiseId: string): AgentRun[] {
    return all("SELECT * FROM agent_runs WHERE merchant_id = ? AND promise_id = ? ORDER BY created_at", merchantId, promiseId).map(mapRun);
  },
  forConversation(merchantId: string, conversationId: string): AgentRun[] {
    return all("SELECT * FROM agent_runs WHERE merchant_id = ? AND conversation_id = ? ORDER BY created_at", merchantId, conversationId).map(mapRun);
  },
  recent(merchantId: string, limit = 30): AgentRun[] {
    return all("SELECT * FROM agent_runs WHERE merchant_id = ? ORDER BY created_at DESC LIMIT ?", merchantId, limit).map(mapRun);
  },
};

function mapAction(r: Row): AgentAction {
  return {
    id: String(r.id),
    merchantId: String(r.merchant_id),
    promiseId: String(r.promise_id),
    actionType: String(r.action_type),
    proposal: json(s(r.proposal_json), {}),
    policyVerdict: json(s(r.policy_verdict_json), null),
    decision: s(r.decision),
    approvalRequired: n(r.approval_required) === 1,
    status: String(r.status) as AgentAction["status"],
    decidedBy: s(r.decided_by),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export const agentActions = {
  add(a: Omit<AgentAction, "id" | "createdAt" | "updatedAt" | "decidedBy">): AgentAction {
    const id = newId();
    const now = nowIso();
    run(
      `INSERT INTO agent_actions (id, merchant_id, promise_id, action_type, proposal_json, policy_verdict_json, decision, approval_required, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      a.merchantId,
      a.promiseId,
      a.actionType,
      JSON.stringify(a.proposal),
      a.policyVerdict ? JSON.stringify(a.policyVerdict) : null,
      a.decision,
      a.approvalRequired ? 1 : 0,
      a.status,
      now,
      now,
    );
    return mapAction(one("SELECT * FROM agent_actions WHERE id = ?", id)!);
  },
  get(merchantId: string, id: string): AgentAction | null {
    const r = one("SELECT * FROM agent_actions WHERE merchant_id = ? AND id = ?", merchantId, id);
    return r ? mapAction(r) : null;
  },
  forPromise(merchantId: string, promiseId: string): AgentAction[] {
    return all("SELECT * FROM agent_actions WHERE merchant_id = ? AND promise_id = ? ORDER BY created_at", merchantId, promiseId).map(mapAction);
  },
  awaitingHuman(merchantId: string): AgentAction[] {
    return all("SELECT * FROM agent_actions WHERE merchant_id = ? AND status = 'AWAITING_HUMAN' ORDER BY created_at", merchantId).map(mapAction);
  },
  setStatus(merchantId: string, id: string, expected: AgentAction["status"], status: AgentAction["status"], decidedBy?: string): boolean {
    const res = run(
      "UPDATE agent_actions SET status = ?, decided_by = COALESCE(?, decided_by), updated_at = ? WHERE merchant_id = ? AND id = ? AND status = ?",
      status,
      decidedBy ?? null,
      nowIso(),
      merchantId,
      id,
      expected,
    );
    return Number(res.changes) === 1;
  },
  supersedeOpen(merchantId: string, promiseId: string) {
    run(
      "UPDATE agent_actions SET status = 'SUPERSEDED', updated_at = ? WHERE merchant_id = ? AND promise_id = ? AND status IN ('PROPOSED','AWAITING_HUMAN')",
      nowIso(),
      merchantId,
      promiseId,
    );
  },
};

export type ExperimentEvent = {
  id: string;
  merchantId: string;
  sessionId: string;
  mode: SessionMode;
  eventName: string;
  eventAt: string;
  metadata: Record<string, unknown> | null;
};

export const experiments = {
  add(e: { merchantId: string; sessionId: string; mode: SessionMode; eventName: string; metadata?: Record<string, unknown> }) {
    run(
      "INSERT INTO experiment_events (id, merchant_id, session_id, mode, event_name, event_at, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
      newId(),
      e.merchantId,
      e.sessionId,
      e.mode,
      e.eventName,
      nowIso(),
      e.metadata ? JSON.stringify(e.metadata) : null,
    );
  },
  list(merchantId: string): ExperimentEvent[] {
    return all("SELECT * FROM experiment_events WHERE merchant_id = ? ORDER BY event_at, rowid", merchantId).map((r) => ({
      id: String(r.id),
      merchantId: String(r.merchant_id),
      sessionId: String(r.session_id),
      mode: String(r.mode) as SessionMode,
      eventName: String(r.event_name),
      eventAt: String(r.event_at),
      metadata: json(s(r.metadata_json), null),
    }));
  },
  hasEvent(sessionId: string, eventName: string): boolean {
    return Boolean(one("SELECT 1 AS x FROM experiment_events WHERE session_id = ? AND event_name = ? LIMIT 1", sessionId, eventName));
  },
};

export const mcpTraces = {
  add(t: Omit<McpTrace, "id" | "createdAt">) {
    run(
      `INSERT INTO mcp_traces (id, merchant_id, promise_id, operation, tool, args_json, result_json, ok, error, duration_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      newId(),
      t.merchantId,
      t.promiseId,
      t.operation,
      t.tool,
      t.args === undefined ? null : JSON.stringify(t.args),
      t.result === undefined ? null : JSON.stringify(t.result),
      t.ok ? 1 : 0,
      t.error,
      t.durationMs,
      nowIso(),
    );
  },
  recent(merchantId: string, limit = 50): McpTrace[] {
    return all("SELECT * FROM mcp_traces WHERE merchant_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?", merchantId, limit).map((r) => ({
      id: String(r.id),
      merchantId: String(r.merchant_id),
      promiseId: s(r.promise_id),
      operation: String(r.operation),
      tool: s(r.tool),
      args: json(s(r.args_json), null),
      result: json(s(r.result_json), null),
      ok: n(r.ok) === 1,
      error: s(r.error),
      durationMs: n(r.duration_ms),
      createdAt: String(r.created_at),
    }));
  },
  forPromise(merchantId: string, promiseId: string): McpTrace[] {
    return mcpTraces.recent(merchantId, 500).filter((t) => t.promiseId === promiseId).reverse();
  },
};

/* ================================================================== */
/* Sales recovery: cases and their events                              */
/* ================================================================== */

/**
 * FOUND → ANALYZED → (AWAITING_APPROVAL | WAITING | CLOSED_NO_CONTACT | ESCALATED) → INVOICE_CREATING → INVOICE_SENT →
 * RECOVERED | INVOICE_EXPIRED, plus OUTCOME_UNKNOWN (create_invoice answer lost), INVOICE_FAILED (provider rejected it)
 * and DISMISSED (staff closed the case).
 */
export const RECOVERY_CASE_STATES = [
  "FOUND",
  "ANALYZED",
  "AWAITING_APPROVAL",
  "WAITING",
  "CLOSED_NO_CONTACT",
  "ESCALATED",
  "INVOICE_CREATING",
  "INVOICE_SENT",
  "RECOVERED",
  "INVOICE_EXPIRED",
  "OUTCOME_UNKNOWN",
  "INVOICE_FAILED",
  "DISMISSED",
] as const;
export type RecoveryCaseState = (typeof RECOVERY_CASE_STATES)[number];
export type RecoveryCaseSource = "LOCAL" | "PROVIDER";
export type RecoveryEventSource = "LIVE_MCP" | "LIVE_APP" | "LLM" | "SIMULATED" | "HUMAN" | "DEMO";

export type RecoveryCase = {
  id: string;
  merchantId: string;
  promiseId: string | null;
  promiseCode: string | null;
  source: RecoveryCaseSource;
  /** Provider payment that revealed the unpaid order (PROVIDER cases). */
  externalPaymentId: string | null;
  /** Original order amount (from the order terms or the provider payment), minor units. */
  amountMinor: number;
  currency: string;
  description: string;
  state: RecoveryCaseState;
  reason: string | null;
  /** Stored as-is (DecisionResult / RecoveryPlan / engine info); the service owns the shapes. */
  decision: unknown;
  plan: unknown;
  engine: unknown;
  invoiceId: string | null;
  invoiceUrl: string | null;
  invoiceStatus: string | null;
  invoiceAmountMinor: number | null;
  invoiceExpiresAt: string | null;
  /** Recovery invoices created for this case so far (also across reopens). */
  invoiceCount: number;
  /** When create_invoice was last sent (RECONCILE_SETTLE_MS is counted from here). */
  invoiceRequestedAt: string | null;
  recoveredPaymentId: string | null;
  activeLock: string | null;
  checkCount: number;
  lastCheckedAt: string | null;
  /** When the invoice link was handed to the buyer (SIMULATED: no messenger integration). */
  sentAt: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
};

export type RecoveryEvent = {
  id: string;
  merchantId: string;
  caseId: string;
  eventType: string;
  source: RecoveryEventSource;
  title: string;
  metadata: Record<string, unknown> | null;
  createdAt: string;
};

function mapRecoveryCase(r: Row): RecoveryCase {
  return {
    id: String(r.id),
    merchantId: String(r.merchant_id),
    promiseId: s(r.promise_id),
    promiseCode: s(r.promise_code),
    source: String(r.source) as RecoveryCaseSource,
    externalPaymentId: s(r.external_payment_id),
    amountMinor: n(r.amount_minor),
    currency: String(r.currency),
    description: String(r.description),
    state: String(r.state) as RecoveryCaseState,
    reason: s(r.reason),
    decision: json(s(r.decision_json), null),
    plan: json(s(r.plan_json), null),
    engine: json(s(r.engine_json), null),
    invoiceId: s(r.invoice_id),
    invoiceUrl: s(r.invoice_url),
    invoiceStatus: s(r.invoice_status),
    invoiceAmountMinor: r.invoice_amount_minor === null ? null : n(r.invoice_amount_minor),
    invoiceExpiresAt: s(r.invoice_expires_at),
    invoiceCount: n(r.invoice_count),
    invoiceRequestedAt: s(r.invoice_requested_at),
    recoveredPaymentId: s(r.recovered_payment_id),
    activeLock: s(r.active_lock),
    checkCount: n(r.check_count),
    lastCheckedAt: s(r.last_checked_at),
    sentAt: s(r.sent_at),
    error: s(r.error),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export type RecoveryCasePatch = Partial<{
  state: RecoveryCaseState;
  reason: string | null;
  decision: unknown;
  plan: unknown;
  engine: unknown;
  invoiceId: string | null;
  invoiceUrl: string | null;
  invoiceStatus: string | null;
  invoiceAmountMinor: number | null;
  invoiceExpiresAt: string | null;
  /** +1 to invoice_count (set together with the invoice id of a newly created invoice). */
  countInvoice: boolean;
  recoveredPaymentId: string | null;
  error: string | null;
  sentAt: string | null;
  markChecked: boolean;
  releaseLock: boolean;
}>;

export type NewRecoveryCase = {
  merchantId: string;
  promiseId: string | null;
  promiseCode: string | null;
  source: RecoveryCaseSource;
  externalPaymentId: string | null;
  amountMinor: number;
  currency: string;
  description: string;
};

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

export const recoveryCases = {
  get(merchantId: string, id: string): RecoveryCase | null {
    const r = one("SELECT * FROM recovery_cases WHERE merchant_id = ? AND id = ?", merchantId, id);
    return r ? mapRecoveryCase(r) : null;
  },
  list(merchantId: string, limit = 200): RecoveryCase[] {
    return all("SELECT * FROM recovery_cases WHERE merchant_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?", merchantId, limit).map(
      mapRecoveryCase,
    );
  },
  listByStates(merchantId: string, states: readonly RecoveryCaseState[]): RecoveryCase[] {
    if (states.length === 0) return [];
    return all(
      `SELECT * FROM recovery_cases WHERE merchant_id = ? AND state IN (${placeholders(states.length)}) ORDER BY created_at, rowid`,
      merchantId,
      ...states,
    ).map(mapRecoveryCase);
  },
  forPromise(merchantId: string, promiseId: string): RecoveryCase[] {
    return all("SELECT * FROM recovery_cases WHERE merchant_id = ? AND promise_id = ? ORDER BY created_at, rowid", merchantId, promiseId).map(
      mapRecoveryCase,
    );
  },
  findByPromiseCode(merchantId: string, promiseCode: string): RecoveryCase | null {
    const r = one("SELECT * FROM recovery_cases WHERE merchant_id = ? AND promise_code = ?", merchantId, promiseCode);
    return r ? mapRecoveryCase(r) : null;
  },
  findByExternalPaymentId(merchantId: string, externalPaymentId: string): RecoveryCase | null {
    const r = one("SELECT * FROM recovery_cases WHERE merchant_id = ? AND external_payment_id = ? ORDER BY created_at LIMIT 1", merchantId, externalPaymentId);
    return r ? mapRecoveryCase(r) : null;
  },
  /** Deliberately across tenants: a provider invoice belongs to one case only (DB backstop: UNIQUE index). */
  findByInvoiceId(invoiceId: string): RecoveryCase | null {
    const r = one("SELECT * FROM recovery_cases WHERE invoice_id = ?", invoiceId);
    return r ? mapRecoveryCase(r) : null;
  },
  /**
   * New case in state FOUND. Throws a UNIQUE violation if the order (merchant + promise code) or the unmatched
   * provider payment already has a case — use insertIfAbsent() for scans.
   */
  insert(c: NewRecoveryCase): RecoveryCase {
    const id = newId();
    const now = nowIso();
    run(
      `INSERT INTO recovery_cases (id, merchant_id, promise_id, promise_code, source, external_payment_id, amount_minor, currency, description, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'FOUND', ?, ?)`,
      id,
      c.merchantId,
      c.promiseId,
      c.promiseCode,
      c.source,
      c.externalPaymentId,
      c.amountMinor,
      c.currency,
      c.description,
      now,
      now,
    );
    return recoveryCases.get(c.merchantId, id)!;
  },
  /** Scan helper: returns the existing case for this order / provider payment instead of creating a duplicate. */
  insertIfAbsent(c: NewRecoveryCase): { case: RecoveryCase; created: boolean } {
    const existing =
      (c.promiseCode ? recoveryCases.findByPromiseCode(c.merchantId, c.promiseCode) : null) ??
      (!c.promiseCode && c.externalPaymentId ? recoveryCases.findByExternalPaymentId(c.merchantId, c.externalPaymentId) : null);
    if (existing) return { case: existing, created: false };
    return { case: recoveryCases.insert(c), created: true };
  },
  /**
   * Compare-and-set update: applies only while the case is still in `expected` (one state or any of several;
   * null = any state). Returns whether the row changed.
   */
  update(merchantId: string, id: string, expected: RecoveryCaseState | readonly RecoveryCaseState[] | null, patch: RecoveryCasePatch): boolean {
    const sets: string[] = [];
    const vals: SQLInputValue[] = [];
    const set = (column: string, value: SQLInputValue) => {
      sets.push(`${column} = ?`);
      vals.push(value);
    };
    const jsonOrNull = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v));
    if (patch.state) set("state", patch.state);
    if ("reason" in patch) set("reason", patch.reason ?? null);
    if ("decision" in patch) set("decision_json", jsonOrNull(patch.decision));
    if ("plan" in patch) set("plan_json", jsonOrNull(patch.plan));
    if ("engine" in patch) set("engine_json", jsonOrNull(patch.engine));
    if ("invoiceId" in patch) set("invoice_id", patch.invoiceId ?? null);
    if ("invoiceUrl" in patch) set("invoice_url", patch.invoiceUrl ?? null);
    if ("invoiceStatus" in patch) set("invoice_status", patch.invoiceStatus ?? null);
    if ("invoiceAmountMinor" in patch) set("invoice_amount_minor", patch.invoiceAmountMinor ?? null);
    if ("invoiceExpiresAt" in patch) set("invoice_expires_at", patch.invoiceExpiresAt ?? null);
    if (patch.countInvoice) sets.push("invoice_count = invoice_count + 1");
    if ("recoveredPaymentId" in patch) set("recovered_payment_id", patch.recoveredPaymentId ?? null);
    if ("error" in patch) set("error", patch.error ?? null);
    if ("sentAt" in patch) set("sent_at", patch.sentAt ?? null);
    if (patch.markChecked) {
      sets.push("check_count = check_count + 1");
      set("last_checked_at", nowIso());
    }
    if (patch.releaseLock) sets.push("active_lock = NULL");
    set("updated_at", nowIso());
    let where = "merchant_id = ? AND id = ?";
    const whereVals: SQLInputValue[] = [merchantId, id];
    if (expected !== null) {
      const states: readonly RecoveryCaseState[] = typeof expected === "string" ? [expected] : expected;
      if (states.length === 0) return false;
      where += ` AND state IN (${placeholders(states.length)})`;
      whereVals.push(...states);
    }
    const res = run(`UPDATE recovery_cases SET ${sets.join(", ")} WHERE ${where}`, ...vals, ...whereVals);
    return Number(res.changes) === 1;
  },
  /**
   * Take the create_invoice lock: state → INVOICE_CREATING, active_lock = promise id (or case id), invoice_requested_at = now.
   * Succeeds only from one of `fromStates` and while no lock is held, so two concurrent approvals produce one
   * create_invoice at most. Returns false if another request got there first.
   */
  beginInvoice(merchantId: string, id: string, fromStates: readonly RecoveryCaseState[]): boolean {
    if (fromStates.length === 0) return false;
    const now = nowIso();
    try {
      const res = run(
        `UPDATE recovery_cases
            SET state = 'INVOICE_CREATING', active_lock = COALESCE(promise_id, id), invoice_requested_at = ?, error = NULL, updated_at = ?
          WHERE merchant_id = ? AND id = ? AND active_lock IS NULL AND state IN (${placeholders(fromStates.length)})`,
        now,
        now,
        merchantId,
        id,
        ...fromStates,
      );
      return Number(res.changes) === 1;
    } catch (e) {
      // Another case of the same order holds the lock.
      if (isUniqueViolation(e)) return false;
      throw e;
    }
  },
  /**
   * Explicit reopen of a closed case (e.g. INVOICE_EXPIRED → FOUND for a new analysis). Clears the analysis and the
   * current invoice fields; invoice_count and the event history are kept, so policy still sees earlier invoices.
   */
  reopen(merchantId: string, id: string, fromStates: readonly RecoveryCaseState[]): boolean {
    if (fromStates.length === 0) return false;
    const res = run(
      `UPDATE recovery_cases
          SET state = 'FOUND', reason = NULL, decision_json = NULL, plan_json = NULL, engine_json = NULL,
              invoice_id = NULL, invoice_url = NULL, invoice_status = NULL, invoice_amount_minor = NULL, invoice_expires_at = NULL,
              invoice_requested_at = NULL, recovered_payment_id = NULL, active_lock = NULL, sent_at = NULL, error = NULL,
              check_count = 0, last_checked_at = NULL, updated_at = ?
        WHERE merchant_id = ? AND id = ? AND state IN (${placeholders(fromStates.length)})`,
      nowIso(),
      merchantId,
      id,
      ...fromStates,
    );
    return Number(res.changes) === 1;
  },
};

function mapRecoveryEvent(r: Row): RecoveryEvent {
  return {
    id: String(r.id),
    merchantId: String(r.merchant_id),
    caseId: String(r.case_id),
    eventType: String(r.event_type),
    source: String(r.source) as RecoveryEventSource,
    title: String(r.title),
    metadata: json(s(r.metadata_json), null),
    createdAt: String(r.created_at),
  };
}

export const recoveryEvents = {
  add(e: { merchantId: string; caseId: string; eventType: string; source: RecoveryEventSource; title: string; metadata?: Record<string, unknown> | null; createdAt?: string }): RecoveryEvent {
    const id = newId();
    run(
      `INSERT INTO recovery_events (id, merchant_id, case_id, event_type, source, title, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      e.merchantId,
      e.caseId,
      e.eventType,
      e.source,
      e.title,
      e.metadata ? JSON.stringify(e.metadata) : null,
      e.createdAt ?? nowIso(),
    );
    return mapRecoveryEvent(one("SELECT * FROM recovery_events WHERE id = ?", id)!);
  },
  forCase(merchantId: string, caseId: string): RecoveryEvent[] {
    return all("SELECT * FROM recovery_events WHERE merchant_id = ? AND case_id = ? ORDER BY created_at, rowid", merchantId, caseId).map(
      mapRecoveryEvent,
    );
  },
  recent(merchantId: string, limit = 50): RecoveryEvent[] {
    return all("SELECT * FROM recovery_events WHERE merchant_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?", merchantId, limit).map(
      mapRecoveryEvent,
    );
  },
};
