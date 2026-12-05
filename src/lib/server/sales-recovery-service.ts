import "server-only";
import { ApiError } from "./context";
import { db, nowIso, tx } from "./db";
import { env } from "./env";
import {
  agentRuns,
  conversations,
  payments,
  promises,
  recoveryCases,
  recoveryEvents,
  timeline,
  type Conversation,
  type Merchant,
  type PaymentRecord,
  type PromiseRecord,
  type RecoveryCase,
  type RecoveryCaseState,
  type RecoveryEvent,
  type RecoveryEventSource,
} from "./repo";
import {
  ensureDiscovery,
  INVOICE_ID_LENGTH,
  mcpCreateInvoice,
  mcpGetInvoice,
  mcpGetPayment,
  mcpListPayments,
  type Capabilities,
  type InvoiceCartItem,
  type InvoiceObject,
  type PaymentObject,
  type ReceiptPayload,
} from "./mcp/yookassa";
import { McpCallError } from "./mcp/client";
import { DecisionError, decisionEngine, RECOVERY_QUESTIONS, toRecoveryDecisionInput, type DecisionEngine, type DecisionResult } from "./decisions";
import { assertDeadlineAchievable, freshDeliveryEtaIso, rebuildIfChanged } from "./promise-service";
import { refreshPayment } from "./payment-service";
import { startMonitoring } from "./fulfillment";
import { cachedCapabilities } from "./views";
import { redact } from "./security";
import {
  ACTION_LABELS,
  applyDiscount,
  DEFAULT_RECOVERY_POLICY,
  planRecovery,
  priceLines,
  REASON_LABELS,
  type OrderLine,
  type PricedLine,
  type RecoveryAction,
  type RecoveryPlan,
  type RecoveryPolicy,
  type RecoveryReason,
} from "@/lib/domain/sales-recovery";
import { amountValueToMinor, formatMoney, minorToAmountValue } from "@/lib/domain/money";
import { formatLocal } from "@/lib/domain/time";

/**
 * Sales Recovery: find unpaid orders, let the decision model read the situation, let deterministic policy decide,
 * and only then re-issue an invoice through YooKassa MCP (create_invoice), tracked with get_invoice + get_payment.
 *
 * Invariants (same spirit as payment-service):
 *  - the model returns probabilities only; amounts come from the order terms, discounts from the shop policy;
 *  - one create_invoice per case at a time: recovery_cases.active_lock (UNIQUE) is taken before the call;
 *  - a lost create_invoice answer → OUTCOME_UNKNOWN, never retried; staff resolve it (after RECONCILE_SETTLE_MS);
 *  - RECOVERED only after get_invoice.payment_details.status === "succeeded" AND get_payment(payment_details.id)
 *    returned "succeeded" with exactly the invoice amount;
 *  - sending the invoice link to the buyer is SIMULATED (no messenger / e-mail integration) and logged as such.
 */

/* ------------------------------------------------------------------ */
/* Constants                                                           */
/* ------------------------------------------------------------------ */

/** get_invoice is called at most this often per case unless forced. */
const MIN_STATUS_INTERVAL_MS = 2000;
/** The staff page (polled every 15 s) re-checks each sent invoice at most this often. */
const AUTO_REFRESH_INTERVAL_MS = 30_000;
/** An invoice that would have to be paid sooner than this (deadline cap) is not worth sending. */
const MIN_INVOICE_WINDOW_MS = 15 * 60_000;
/** A case stuck in INVOICE_CREATING longer than the MCP timeouts plus this margin lost its answer. */
const CREATING_STALE_MARGIN_MS = 30_000;
/** get_payments pages read per status during a scan (100 payments each); more pages → the scan is incomplete. */
const MAX_LIST_PAGES = 10;
/** Clock skew tolerated when checking invoice creation time / expiry against ours. */
const CLOCK_SKEW_MS = 5 * 60_000;
/** Maximum chat messages put into the model state (latest ones). */
const MAX_CHAT_MESSAGES = 30;

/** Promise statuses that mean "approved by the buyer, money not received". */
const UNPAID_PROMISE_STATUSES = ["APPROVED", "PAYMENT_PENDING"] as const;

const ANALYZABLE_STATES: readonly RecoveryCaseState[] = [
  "FOUND",
  "ANALYZED",
  "AWAITING_APPROVAL",
  "WAITING",
  "ESCALATED",
  "CLOSED_NO_CONTACT",
  "INVOICE_FAILED",
  "INVOICE_EXPIRED",
];
/** States whose invoice fields are cleared (reopen) before a new analysis. */
const REOPEN_BEFORE_ANALYSIS: readonly RecoveryCaseState[] = ["INVOICE_EXPIRED", "INVOICE_FAILED"];
const APPROVABLE_STATES: readonly RecoveryCaseState[] = ["AWAITING_APPROVAL", "INVOICE_FAILED"];
/** While an invoice may exist or is being created, the case cannot be dismissed or re-analyzed. */
const INVOICE_IN_MOTION: readonly RecoveryCaseState[] = ["INVOICE_CREATING", "INVOICE_SENT", "OUTCOME_UNKNOWN"];
const NOT_DISMISSABLE: readonly RecoveryCaseState[] = [...INVOICE_IN_MOTION, "RECOVERED", "DISMISSED", "CLOSED_NO_CONTACT"];

const REISSUE_ACTIONS: readonly RecoveryAction[] = ["REISSUE_INVOICE", "REISSUE_WITH_DISCOUNT"];

const STATE_FOR_ACTION: Record<RecoveryAction, RecoveryCaseState> = {
  REISSUE_INVOICE: "AWAITING_APPROVAL",
  REISSUE_WITH_DISCOUNT: "AWAITING_APPROVAL",
  WAIT: "WAITING",
  DO_NOT_CONTACT: "CLOSED_NO_CONTACT",
  ESCALATE_TO_MANAGER: "ESCALATED",
};

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

export function recoveryPolicy(merchant: Merchant): RecoveryPolicy {
  return merchant.config.salesRecovery ?? DEFAULT_RECOVERY_POLICY;
}

function event(merchant: Merchant, c: RecoveryCase, eventType: string, source: RecoveryEventSource, title: string, metadata?: Record<string, unknown>) {
  recoveryEvents.add({ merchantId: merchant.id, caseId: c.id, eventType, source, title, metadata: metadata ?? null });
}

/** Same as event(), but a repeated outcome (the latest event already has this type) is not logged again. */
function eventOnce(merchant: Merchant, c: RecoveryCase, eventType: string, source: RecoveryEventSource, title: string) {
  if (recoveryEvents.forCase(merchant.id, c.id).at(-1)?.eventType === eventType) return;
  event(merchant, c, eventType, source, title);
}

/** Mirror the key moments on the order's own timeline (the order page shows them). */
function orderEvent(merchant: Merchant, promiseId: string | null, eventType: string, source: "LIVE_MCP" | "LIVE_APP" | "HUMAN" | "SIMULATED", title: string, metadata?: Record<string, unknown>) {
  if (!promiseId) return;
  const actor = source === "LIVE_MCP" ? "ЮKassa MCP" : source === "HUMAN" ? "Сотрудник" : "Возврат продаж";
  timeline.add({ merchantId: merchant.id, promiseId, eventType, source, actor, title, metadata });
}

function loadCase(merchant: Merchant, caseId: string): RecoveryCase {
  const c = recoveryCases.get(merchant.id, caseId);
  if (!c) throw new ApiError(404, "NOT_FOUND", "Кейс возврата продажи не найден в текущем магазине");
  return c;
}

function reload(merchant: Merchant, caseId: string): RecoveryCase {
  return recoveryCases.get(merchant.id, caseId)!;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function isUnpaidStatus(status: string): boolean {
  return (UNPAID_PROMISE_STATUSES as readonly string[]).includes(status);
}

function hasSucceededPayment(merchant: Merchant, promiseId: string): boolean {
  return payments.listByPromise(merchant.id, promiseId).some((p) => p.attemptState === "SUCCEEDED");
}

function minutesSince(iso: string | null | undefined, now = Date.now()): number {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? Math.max(0, (now - t) / 60_000) : 0;
}

function formatAgo(minutes: number): string {
  if (minutes < 60) return `${Math.floor(minutes)} мин`;
  const h = Math.floor(minutes / 60);
  if (h < 48) return `${h} ч ${Math.floor(minutes % 60)} мин`;
  return `${Math.floor(h / 24)} дн ${h % 24} ч`;
}

function toMinorSafe(value: string | number): number | null {
  try {
    return amountValueToMinor(String(value));
  } catch {
    return null;
  }
}

/** PO-XXXXXX at the start of a payment / invoice description (codes are PO- + 6 characters). */
const CODE_RE = /^\s*(PO-[A-Z0-9]{6})(?![A-Z0-9])/i;

export function promiseCodeFromDescription(description: string | null | undefined): string | null {
  const m = CODE_RE.exec(description ?? "");
  return m ? m[1].toUpperCase() : null;
}

/* ------------------------------------------------------------------ */
/* PII masking for the model state                                     */
/* ------------------------------------------------------------------ */

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE_RE = /(?:\+7|\b8|\b7)[\s(-]*\d{3}[\s)-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}\b|\b\d{11,15}\b/g;

/**
 * Remove buyer contacts from text that goes to the model: known contact values of the order (address, name, e-mail,
 * phone) and anything that looks like an e-mail or phone number. Secrets are redacted as everywhere else.
 */
export function maskPiiText(text: string, contact?: { email?: string; phone?: string; address?: string; recipientName?: string } | null): string {
  let out = text;
  const known = [contact?.address, contact?.recipientName, contact?.email, contact?.phone].filter((v): v is string => typeof v === "string" && v.trim().length >= 3);
  for (const v of known) out = out.split(v.trim()).join("[скрыто]");
  out = out.replace(EMAIL_RE, "[e-mail скрыт]").replace(PHONE_RE, "[телефон скрыт]");
  return redact(out);
}

/* ------------------------------------------------------------------ */
/* Order context                                                       */
/* ------------------------------------------------------------------ */

function conversationFor(merchant: Merchant, promise: PromiseRecord): Conversation | null {
  const byPromise = db().prepare("SELECT id FROM conversations WHERE merchant_id = ? AND promise_id = ? ORDER BY updated_at DESC LIMIT 1").get(merchant.id, promise.id) as
    | { id: string }
    | undefined;
  const bySession =
    byPromise ??
    (db().prepare("SELECT id FROM conversations WHERE merchant_id = ? AND session_id = ? ORDER BY updated_at DESC LIMIT 1").get(merchant.id, promise.sessionId) as
      | { id: string }
      | undefined);
  return bySession ? conversations.get(merchant.id, bySession.id) : null;
}

function cancellationReason(raw: unknown): string | null {
  if (!raw || typeof raw !== "object") return null;
  const cd = (raw as { cancellation_details?: unknown }).cancellation_details;
  if (!cd || typeof cd !== "object") return null;
  const reason = (cd as { reason?: unknown }).reason;
  const party = (cd as { party?: unknown }).party;
  if (typeof reason !== "string") return null;
  return typeof party === "string" ? `${reason} (${party})` : reason;
}

/** Facts stored with the case when the scan found it (provider payment details for PROVIDER cases). */
type FoundFacts = {
  paymentCreatedAt?: string | null;
  paymentStatus?: string | null;
  paymentDescription?: string | null;
  cancellation?: string | null;
};

function foundFacts(merchant: Merchant, c: RecoveryCase): FoundFacts {
  const found = recoveryEvents.forCase(merchant.id, c.id).find((e) => e.eventType === "case_found");
  return (found?.metadata ?? {}) as FoundFacts;
}

/** Order age for the policy: since the buyer approved the terms (LOCAL / matched) or since the provider payment. */
function orderAgeMinutes(merchant: Merchant, c: RecoveryCase, promise: PromiseRecord | null): number {
  if (promise) return minutesSince(promise.approvedAt ?? promise.createdAt);
  return minutesSince(foundFacts(merchant, c).paymentCreatedAt ?? c.createdAt);
}

/**
 * Recovery invoices already created for this order (counted across reopens). One meaning everywhere: the policy
 * limit, the state text for the model, the UI check and the eval dataset (data/eval/build-sales-recovery-cases.mts)
 * all count recovery invoices only; the buyer's own checkout attempts are shown in the payment history instead.
 */
function invoicesSoFar(c: RecoveryCase): number {
  return c.invoiceCount;
}

/** Facts the policy needs besides the model answers (computed by code, fresh each time). */
function decisionFacts(merchant: Merchant, c: RecoveryCase, promise: PromiseRecord | null) {
  return { orderAgeMinutes: orderAgeMinutes(merchant, c, promise), invoicesSoFar: invoicesSoFar(c), amountMinor: orderAmountMinor(c, promise) };
}

/** The case holds the order's invoice lock (an invoice may exist / be payable): nothing else may happen until staff resolve it. */
function lockedError(): ApiError {
  return new ApiError(
    409,
    "INVOICE_LOCKED",
    "По кейсу есть счёт в ЮKassa, который мог быть оплачен или ещё доступен покупателю. Сначала сотрудник отменяет его в ЛК ЮKassa (или возвращает деньги) и снимает блокировку.",
  );
}

function orderAmountMinor(c: RecoveryCase, promise: PromiseRecord | null): number {
  return promise ? promise.amountMinor : c.amountMinor;
}

function paymentLine(merchant: Merchant, p: PaymentRecord): string {
  const reason = cancellationReason(p.rawResponse);
  const provider = p.providerStatus ? `статус в ЮKassa: ${p.providerStatus}` : "в ЮKassa не создан";
  return `- ${formatLocal(p.createdAt, merchant.timezone)}: попытка оплаты на ${formatMoney(p.amountMinor, p.currency)} — ${provider}; состояние попытки: ${p.attemptState}${
    reason ? `; причина отмены: ${reason}` : ""
  }`;
}

/**
 * The text the decision model reads ("state"): order terms, payment history, previous recovery invoices,
 * the buyer conversation and timeline highlights. No e-mail / phone / address / recipient name.
 */
export function buildRecoveryState(merchant: Merchant, c: RecoveryCase): string {
  const promise = c.promiseId ? promises.get(merchant.id, c.promiseId) : null;
  const contact = promise?.buyerContact ?? null;
  const lines: string[] = [];
  lines.push(`Магазин: ${merchant.name}`);
  if (promise) {
    const t = promise.terms;
    const age = orderAgeMinutes(merchant, c, promise);
    lines.push(`Заказ: ${promise.code}. Покупатель подтвердил условия, но заказ не оплачен.`);
    lines.push("Состав заказа:");
    for (const i of t.items) lines.push(`- ${i.title} × ${i.quantity} — ${formatMoney(i.lineTotalMinor, t.currency)}`);
    lines.push(`Доставка: ${t.deliveryOption.name} — ${t.deliveryOption.priceMinor > 0 ? formatMoney(t.deliveryOption.priceMinor, t.currency) : "бесплатно"}`);
    lines.push(`Итого по условиям заказа: ${formatMoney(promise.amountMinor, promise.currency)}`);
    lines.push(`Срок: ${t.deadlineText ?? (promise.deadlineAt ? formatLocal(promise.deadlineAt, merchant.timezone) : "не указан")}`);
    lines.push(`Условия подтверждены: ${promise.approvedAt ? formatLocal(promise.approvedAt, merchant.timezone) : "—"} (${formatAgo(age)} назад)`);
  } else {
    const f = foundFacts(merchant, c);
    lines.push(`Заказ ${c.promiseCode ?? "без кода"} найден только в ЮKassa: в PROMISE.OS нет его условий и переписки.`);
    lines.push(`Платёж ЮKassa: ${c.externalPaymentId ?? "—"} на ${formatMoney(c.amountMinor, c.currency)}`);
    if (f.paymentDescription) lines.push(`Описание платежа: ${f.paymentDescription}`);
  }

  lines.push("");
  lines.push("История оплаты:");
  if (promise) {
    const attempts = payments.listByPromise(merchant.id, promise.id).slice().reverse();
    if (attempts.length === 0) lines.push("- попыток оплаты в PROMISE.OS нет");
    for (const p of attempts) lines.push(paymentLine(merchant, p));
  }
  const f = foundFacts(merchant, c);
  if (c.externalPaymentId && f.paymentStatus) {
    lines.push(
      `- платёж ЮKassa ${c.externalPaymentId}${f.paymentCreatedAt ? ` от ${formatLocal(f.paymentCreatedAt, merchant.timezone)}` : ""}: статус ${f.paymentStatus}${
        f.cancellation ? `; причина отмены: ${f.cancellation}` : ""
      }`,
    );
  }
  const invoices = recoveryEvents.forCase(merchant.id, c.id).filter((e) => e.eventType === "invoice_created");
  lines.push(`Повторных счетов по этому заказу уже выставлено: ${c.invoiceCount}`);
  for (const e of invoices) {
    const m = e.metadata ?? {};
    lines.push(`- ${formatLocal(e.createdAt, merchant.timezone)}: счёт на ${typeof m.amountMinor === "number" ? formatMoney(m.amountMinor) : "—"}`);
  }

  lines.push("");
  const conv = promise ? conversationFor(merchant, promise) : null;
  if (!conv || conv.messages.length === 0) {
    lines.push("Переписки с покупателем нет.");
  } else {
    lines.push("Переписка с покупателем (контакты скрыты):");
    for (const m of conv.messages.slice(-MAX_CHAT_MESSAGES)) {
      const who = m.role === "user" ? "Покупатель" : "Магазин";
      const text = maskPiiText(m.content, contact).replace(/\s*\n+\s*/g, " / ").trim();
      lines.push(`[${formatLocal(m.at, merchant.timezone)}] ${who}: ${text}`);
    }
  }

  if (promise) {
    const highlights = timeline
      .forPromise(merchant.id, promise.id)
      .filter((e) => !e.eventType.startsWith("recovery_"))
      .slice(-8);
    if (highlights.length > 0) {
      lines.push("");
      lines.push("Ключевые события заказа:");
      for (const e of highlights) lines.push(`- ${formatLocal(e.occurredAt, merchant.timezone)}: ${maskPiiText(e.title, contact)}`);
    }
  }
  return lines.join("\n");
}

/* ------------------------------------------------------------------ */
/* Views                                                               */
/* ------------------------------------------------------------------ */

export type RecoveryCaseView = Omit<RecoveryCase, "merchantId" | "activeLock" | "plan"> & {
  plan: RecoveryPlan | null;
  locked: boolean;
  isDemo: boolean;
  orderCreatedAt: string | null;
  canAnalyze: boolean;
  canApprove: boolean;
  canRefresh: boolean;
  canResolve: boolean;
  canDismiss: boolean;
  /** Why the plan's invoice cannot be sent / why the case is blocked (Russian), shown under the actions. */
  blockedReason: string | null;
};

export type RecoveryCapabilitiesView = {
  canListPayments: boolean;
  canCreateInvoice: boolean;
  canReadInvoice: boolean;
  configured: boolean;
  status: string;
  message: string | null;
};

function capsView(caps: Capabilities): RecoveryCapabilitiesView {
  return {
    canListPayments: caps.canListPayments,
    canCreateInvoice: caps.canCreateInvoice === true,
    canReadInvoice: caps.canReadInvoice === true,
    configured: caps.configured,
    status: caps.status,
    message: caps.message ?? caps.lastError ?? null,
  };
}

function engineView(engine: DecisionEngine) {
  return { id: engine.id, model: engine.model, label: engine.label, status: engine.status };
}

function planOf(c: RecoveryCase): RecoveryPlan | null {
  const p = c.plan as RecoveryPlan | null;
  return p && typeof p === "object" && typeof p.action === "string" ? p : null;
}

function invoiceCreatingStale(c: RecoveryCase, now = Date.now()): boolean {
  if (c.state !== "INVOICE_CREATING") return false;
  const since = Date.parse(c.invoiceRequestedAt ?? c.updatedAt);
  return now - since > 2 * env().MCP_CALL_TIMEOUT_MS + CREATING_STALE_MARGIN_MS;
}

export function recoveryCaseView(
  merchant: Merchant,
  c: RecoveryCase,
  ctx: { caps: Capabilities; engine: DecisionEngine; policy: RecoveryPolicy },
): RecoveryCaseView {
  const promise = c.promiseId ? promises.get(merchant.id, c.promiseId) : null;
  const plan = planOf(c);
  const orderOpen = !promise || (isUnpaidStatus(promise.status) && !hasSucceededPayment(merchant, promise.id));
  const invoiceTools = ctx.caps.canCreateInvoice === true && ctx.caps.canReadInvoice === true;
  const locked = c.activeLock !== null;
  const paymentActive = Boolean(promise && payments.activeForPromise(merchant.id, promise.id));
  const reissuePlan = Boolean(plan && REISSUE_ACTIONS.includes(plan.action));
  const approvable = APPROVABLE_STATES.includes(c.state) && reissuePlan;
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { merchantId, activeLock, plan: _plan, ...rest } = c;
  return {
    ...rest,
    plan,
    locked,
    isDemo: Boolean(promise?.goal.startsWith("DEMO")),
    orderCreatedAt: promise ? promise.approvedAt ?? promise.createdAt : foundFacts(merchant, c).paymentCreatedAt ?? null,
    canAnalyze: ANALYZABLE_STATES.includes(c.state) && !locked && orderOpen && ctx.engine.status !== "NOT_CONFIGURED",
    canApprove: approvable && !locked && Boolean(promise) && orderOpen && !paymentActive && ctx.policy.enabled && invoiceTools,
    canRefresh: (c.state === "INVOICE_SENT" && Boolean(c.invoiceId) && ctx.caps.canReadInvoice === true) || invoiceCreatingStale(c),
    canResolve: c.state === "OUTCOME_UNKNOWN" || (c.state === "ESCALATED" && locked),
    canDismiss: !NOT_DISMISSABLE.includes(c.state) && !locked,
    blockedReason: blockedReason(c, { locked, approvable, hasOrder: Boolean(promise), orderOpen, paymentActive, policyEnabled: ctx.policy.enabled, caps: ctx.caps }),
  };
}

function blockedReason(
  c: RecoveryCase,
  f: { locked: boolean; approvable: boolean; hasOrder: boolean; orderOpen: boolean; paymentActive: boolean; policyEnabled: boolean; caps: Capabilities },
): string | null {
  if (c.state === "ESCALATED" && f.locked) {
    return "Счёт в ЮKassa заблокирован до решения сотрудника: он мог быть оплачен или ещё доступен покупателю. Отмените счёт в ЛК ЮKassa (или верните деньги), затем снимите блокировку — до этого новый счёт, оплата заказа и его отмена недоступны.";
  }
  if (!f.approvable) return null;
  if (!f.hasOrder) return "Заказ найден только в ЮKassa: в PROMISE.OS нет его условий — счёт выставляет менеджер вручную.";
  if (!f.orderOpen) return "Заказ уже оплачен или больше не ждёт оплаты — счёт не нужен.";
  if (f.paymentActive) {
    return "У заказа незавершённый платёж в ЮKassa — счёт выставить нельзя, пока он не завершится (иначе покупатель может заплатить дважды). Проверьте оплату на карточке заказа.";
  }
  if (!f.policyEnabled) return "Модуль возврата продаж выключен в политике магазина.";
  if (f.caps.canCreateInvoice !== true || f.caps.canReadInvoice !== true) {
    return !f.caps.configured
      ? "MCP ЮKassa не подключён — счёт не выставляется, фиктивный счёт не создаётся."
      : "create_invoice / get_invoice нет в MCP ЮKassa этого магазина — счёт не выставляется, фиктивный счёт не создаётся.";
  }
  return null;
}

function viewContext(merchant: Merchant, caps?: Capabilities) {
  return { caps: caps ?? cachedCapabilities(merchant.id), engine: decisionEngine(), policy: recoveryPolicy(merchant) };
}

/** Case + its events, as returned by every action route. */
export function caseResponse(merchant: Merchant, caseId: string, caps?: Capabilities): { case: RecoveryCaseView; events: RecoveryEvent[] } {
  const c = loadCase(merchant, caseId);
  return { case: recoveryCaseView(merchant, c, viewContext(merchant, caps)), events: recoveryEvents.forCase(merchant.id, c.id) };
}

/** Case detail: case, events and the exact text the model saw (or would see now, before the first analysis). */
export function caseDetail(merchant: Merchant, caseId: string) {
  recoverStaleCreating(merchant, loadCase(merchant, caseId));
  const c = loadCase(merchant, caseId);
  const stored = (c.decision as { state?: unknown } | null)?.state;
  const statePreview = typeof stored === "string" ? stored : buildRecoveryState(merchant, c);
  return { ...caseResponse(merchant, caseId), statePreview };
}

/**
 * Overview for the staff page. Capabilities come from the cached tools/list snapshot; a configured tenant that
 * was never discovered gets one tools/list (10-minute cache) so the invoice badges are not falsely "missing".
 */
export async function recoveryOverview(merchant: Merchant) {
  let caps = cachedCapabilities(merchant.id);
  if (caps.configured && !caps.lastCheckedAt) caps = await ensureDiscovery(merchant.id);
  const ctx = viewContext(merchant, caps);
  for (const c of recoveryCases.listByStates(merchant.id, ["INVOICE_CREATING"])) recoverStaleCreating(merchant, c);
  // Automatic payment tracking: every sent invoice is re-checked (get_invoice, + get_payment when paid) at most once
  // per AUTO_REFRESH_INTERVAL_MS while staff keep the page open. A failed check only records the error on the case.
  if (caps.canReadInvoice === true) {
    for (const c of recoveryCases.listByStates(merchant.id, ["INVOICE_SENT"])) {
      await refreshCase(merchant, c.id, { minIntervalMs: AUTO_REFRESH_INTERVAL_MS }).catch(() => undefined);
    }
  }
  return {
    engine: engineView(ctx.engine),
    capabilities: capsView(caps),
    policy: ctx.policy,
    cases: recoveryCases.list(merchant.id).map((c) => recoveryCaseView(merchant, c, ctx)),
  };
}

export function listCaseViews(merchant: Merchant, caps?: Capabilities): RecoveryCaseView[] {
  const ctx = viewContext(merchant, caps);
  return recoveryCases.list(merchant.id).map((c) => recoveryCaseView(merchant, c, ctx));
}

/* ------------------------------------------------------------------ */
/* Scan                                                                */
/* ------------------------------------------------------------------ */

export type ScanResult = { created: number; existing: number; providerChecked: boolean; providerNote: string | null };

function caseDescription(promise: PromiseRecord): string {
  return `${promise.code} · ${promise.goal}`.slice(0, 200);
}

function promiseByCode(code: string): { id: string; merchantId: string } | null {
  const r = db().prepare("SELECT id, merchant_id FROM promises WHERE code = ? LIMIT 1").get(code) as { id: string; merchant_id: string } | undefined;
  return r ? { id: r.id, merchantId: r.merchant_id } : null;
}

/** An approved, unpaid order that may be recovered: LIVE_MCP, approved/pending payment, no succeeded payment. */
function recoverablePromise(merchant: Merchant, promise: PromiseRecord): boolean {
  return promise.paymentMode === "LIVE_MCP" && isUnpaidStatus(promise.status) && !hasSucceededPayment(merchant, promise.id);
}

function registerCase(
  merchant: Merchant,
  input: Parameters<typeof recoveryCases.insertIfAbsent>[0],
  facts: FoundFacts & { via: "LOCAL" | "PROVIDER" },
  promise: PromiseRecord | null,
): boolean {
  const { case: c, created } = recoveryCases.insertIfAbsent(input);
  if (!created) return false;
  const where = facts.via === "LOCAL" ? "в заказах PROMISE.OS" : "в ЮKassa (get_payments)";
  const status = facts.via === "PROVIDER" ? `: платёж ${input.externalPaymentId} в статусе ${facts.paymentStatus ?? "—"}` : "";
  event(merchant, c, "case_found", facts.via === "PROVIDER" ? "LIVE_MCP" : "LIVE_APP", `Найден неоплаченный заказ ${input.promiseCode ?? ""} ${where}${status} — ${formatMoney(input.amountMinor, input.currency)}`.replace(/\s+/g, " "), {
    via: facts.via,
    paymentCreatedAt: facts.paymentCreatedAt ?? null,
    paymentStatus: facts.paymentStatus ?? null,
    paymentDescription: facts.paymentDescription ?? null,
    cancellation: facts.cancellation ?? null,
  });
  if (promise?.goal.startsWith("DEMO")) {
    event(merchant, c, "demo_order", "DEMO", "DEMO: заказ создан сидом для демонстрации (тестовый покупатель, переписка написана вручную)");
  }
  return true;
}

/**
 * Find unpaid orders: (1) local approved Promises without a succeeded payment, unpaid for at least
 * policy.minAgeMinutes and at most policy.maxAgeHours; (2) provider payments (get_payments) in status canceled /
 * pending in the same window whose description starts with a PO- code: matched to our orders, or listed as PROVIDER
 * cases when the code is unknown here (codes of another tenant are skipped). One case per order.
 * Orders that YooKassa shows as paid or being paid (succeeded / waiting_for_capture payment with their code, created
 * after the buyer approved the terms) are skipped even when PROMISE.OS does not know that payment.
 */
export async function scanUnpaid(merchant: Merchant): Promise<ScanResult> {
  const policy = recoveryPolicy(merchant);
  const now = Date.now();
  const minAgeMs = policy.minAgeMinutes * 60_000;
  const maxAgeMs = policy.maxAgeHours * 3_600_000;
  let created = 0;
  let existing = 0;
  // Orders already counted in this scan (a local order may also show up among provider payments).
  const counted = new Set<string>();

  // (0) provider payments first: candidates (canceled / pending) and settled ones (succeeded / waiting_for_capture).
  const caps = await ensureDiscovery(merchant.id);
  const candidates: PaymentObject[] = [];
  const settled: PaymentObject[] = [];
  let providerChecked = false;
  let providerNote: string | null = null;
  let complete = true;
  if (!caps.configured) {
    providerNote = `${caps.message ?? "MCP ЮKassa не подключён"} — проверены только заказы PROMISE.OS`;
  } else if (!caps.canListPayments) {
    providerNote =
      caps.status === "HEALTHY" || caps.status === "MISSING_TOOLS"
        ? "get_payments нет в tools/list — платежи в ЮKassa не проверялись, только заказы PROMISE.OS"
        : `MCP ЮKassa недоступен (${caps.lastError ?? caps.status}) — проверены только заказы PROMISE.OS`;
  } else {
    try {
      for (const status of ["canceled", "pending", "waiting_for_capture", "succeeded"]) {
        const isSettled = status === "succeeded" || status === "waiting_for_capture";
        let cursor: string | undefined;
        let done = false;
        for (let page = 0; page < MAX_LIST_PAGES; page++) {
          const list = await mcpListPayments(merchant.id, {
            status,
            created_at_gte: new Date(now - maxAgeMs).toISOString(),
            // A payment made just now still counts as "paid"; only unpaid candidates must be older than minAge.
            ...(isSettled ? {} : { created_at_lte: new Date(now - minAgeMs).toISOString() }),
            limit: 100,
            cursor,
          });
          (isSettled ? settled : candidates).push(...list.items.filter((p) => p.status === status));
          if (!list.next_cursor) {
            done = true;
            break;
          }
          cursor = list.next_cursor;
        }
        if (!done) complete = false;
      }
      providerChecked = true;
    } catch (e) {
      candidates.length = 0;
      settled.length = 0;
      providerNote = `get_payments не ответил (${errText(e)}) — проверены только заказы PROMISE.OS`;
    }
  }
  let skippedSettled = 0;
  /** A succeeded / waiting_for_capture YooKassa payment of this order made after the buyer approved the terms. */
  const settledAtProvider = (promise: PromiseRecord): boolean => {
    const since = Date.parse(promise.approvedAt ?? promise.createdAt) - CLOCK_SKEW_MS;
    return settled.some((p) => {
      if (promiseCodeFromDescription(p.description) !== promise.code) return false;
      const t = p.created_at ? Date.parse(p.created_at) : NaN;
      return !Number.isFinite(t) || t >= since; // unknown time → assume it is this order's payment (safe side)
    });
  };

  // (1) local orders
  const rows = db()
    .prepare(`SELECT id FROM promises WHERE merchant_id = ? AND payment_mode = 'LIVE_MCP' AND status IN ('APPROVED', 'PAYMENT_PENDING') ORDER BY created_at`)
    .all(merchant.id) as { id: string }[];
  for (const { id } of rows) {
    const promise = promises.get(merchant.id, id);
    if (!promise || !recoverablePromise(merchant, promise)) continue;
    const age = now - Date.parse(promise.approvedAt ?? promise.createdAt);
    if (!(age >= minAgeMs && age <= maxAgeMs)) continue;
    if (settledAtProvider(promise)) {
      if (!recoveryCases.findByPromiseCode(merchant.id, promise.code)) skippedSettled++;
      continue;
    }
    const isNew = registerCase(
      merchant,
      {
        merchantId: merchant.id,
        promiseId: promise.id,
        promiseCode: promise.code,
        source: "LOCAL",
        externalPaymentId: null,
        amountMinor: promise.amountMinor,
        currency: promise.currency,
        description: caseDescription(promise),
      },
      { via: "LOCAL" },
      promise,
    );
    counted.add(promise.id);
    if (isNew) created++;
    else existing++;
  }

  if (!providerChecked) return { created, existing, providerChecked: false, providerNote };

  // (2) provider payments
  let matched = 0;
  let foreign = 0;
  for (const p of candidates) {
    const code = promiseCodeFromDescription(p.description);
    if (!code) continue; // not an order of this app
    const amountMinor = toMinorSafe(p.amount.value);
    if (amountMinor === null) continue;
    const facts: FoundFacts & { via: "PROVIDER" } = {
      via: "PROVIDER",
      paymentCreatedAt: p.created_at ?? null,
      paymentStatus: p.status,
      paymentDescription: p.description ?? null,
      cancellation: cancellationReason(p),
    };
    const local = promiseByCode(code);
    if (local && local.merchantId !== merchant.id) {
      foreign++;
      continue; // an order of another tenant sharing the YooKassa shop
    }
    if (local) {
      const promise = promises.get(merchant.id, local.id);
      if (!promise || !recoverablePromise(merchant, promise)) continue;
      matched++;
      if (settledAtProvider(promise)) continue; // counted in (1) or older than the window
      const isNew = registerCase(
        merchant,
        {
          merchantId: merchant.id,
          promiseId: promise.id,
          promiseCode: promise.code,
          source: "PROVIDER",
          externalPaymentId: p.id,
          amountMinor: promise.amountMinor,
          currency: promise.currency,
          description: caseDescription(promise),
        },
        facts,
        promise,
      );
      if (isNew) created++;
      else if (!counted.has(promise.id)) existing++;
      counted.add(promise.id);
      continue;
    }
    // Unknown code: skip it when YooKassa already has a succeeded / waiting_for_capture payment with the same code.
    if (settled.some((s) => promiseCodeFromDescription(s.description) === code)) {
      if (!recoveryCases.findByPromiseCode(merchant.id, code)) skippedSettled++;
      continue;
    }
    const isNew = registerCase(
      merchant,
      {
        merchantId: merchant.id,
        promiseId: null,
        promiseCode: code,
        source: "PROVIDER",
        externalPaymentId: p.id,
        amountMinor,
        currency: p.amount.currency,
        description: (p.description ?? code).slice(0, 200),
      },
      facts,
      null,
    );
    if (isNew) created++;
    else existing++;
  }
  const window = `за ${policy.maxAgeHours} ч, старше ${policy.minAgeMinutes} мин`;
  let note = `ЮKassa: проверено платежей canceled/pending ${window}: ${candidates.length}; с кодом заказа этого магазина: ${matched}`;
  if (skippedSettled > 0) note += `; уже оплачены или оплачиваются в ЮKassa (пропущено): ${skippedSettled}`;
  if (foreign > 0) note += `; заказов другого магазина пропущено: ${foreign}`;
  if (!complete) note += `. Список длиннее ${MAX_LIST_PAGES * 100} платежей на статус — проверена только часть`;
  return { created, existing, providerChecked: true, providerNote: note };
}

/* ------------------------------------------------------------------ */
/* Analysis                                                            */
/* ------------------------------------------------------------------ */

function decisionSummary(result: DecisionResult): string {
  const r = result.answers.reason;
  const w = result.answers.wants_to_buy;
  const n = result.answers.asked_not_to_contact;
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  const parts: string[] = [];
  if (r?.kind === "choice") parts.push(`причина «${REASON_LABELS[r.choice as RecoveryReason] ?? r.choice}» (уверенность ${pct(r.confidence)})`);
  if (w?.kind === "noul") parts.push(`хочет купить ${pct(w.noul)}`);
  if (n?.kind === "noul") parts.push(`просил не писать ${pct(n.noul)}`);
  return parts.join(", ");
}

/** Close a case whose order got paid (or left the unpaid states) in the meantime. Returns true if it was closed. */
function closeIfOrderSettled(merchant: Merchant, c: RecoveryCase, promise: PromiseRecord | null): boolean {
  if (!promise) return false;
  if (isUnpaidStatus(promise.status) && !hasSucceededPayment(merchant, promise.id)) return false;
  if (INVOICE_IN_MOTION.includes(c.state) || c.state === "RECOVERED" || c.state === "DISMISSED") return false;
  const paid = hasSucceededPayment(merchant, promise.id);
  if (
    recoveryCases.update(merchant.id, c.id, c.state, {
      state: "DISMISSED",
      error: paid ? "Заказ уже оплачен обычным платежом" : `Заказ больше не ждёт оплаты (статус ${promise.status})`,
    })
  ) {
    event(
      merchant,
      c,
      "order_settled",
      "LIVE_APP",
      paid ? "Заказ уже оплачен обычным платежом — кейс закрыт, счёт не нужен" : `Заказ больше не ждёт оплаты (статус ${promise.status}) — кейс закрыт`,
    );
  }
  return true;
}

/**
 * Ask the decision model about the case, then let planRecovery decide. Stores the decision (with the exact state
 * text), engine info and plan; the case moves to AWAITING_APPROVAL / WAITING / CLOSED_NO_CONTACT / ESCALATED.
 * With policy.autoApprove and a plan that needs no human, the invoice is created right away (approveCase).
 */
export async function analyzeCase(merchant: Merchant, caseId: string): Promise<RecoveryCase> {
  let c = loadCase(merchant, caseId);
  if (!ANALYZABLE_STATES.includes(c.state)) {
    throw new ApiError(409, "INVALID_STATE", INVOICE_IN_MOTION.includes(c.state) ? "По кейсу уже выставлен или создаётся счёт — повторный анализ недоступен" : "Кейс закрыт — анализ недоступен");
  }
  if (c.activeLock) throw lockedError();
  const promise = c.promiseId ? promises.get(merchant.id, c.promiseId) : null;
  if (closeIfOrderSettled(merchant, c, promise)) throw new ApiError(409, "ORDER_SETTLED", "Заказ уже оплачен или больше не ждёт оплаты — кейс закрыт");

  const engine = decisionEngine();
  if (engine.status === "NOT_CONFIGURED") {
    throw new ApiError(503, "ENGINE_NOT_CONFIGURED", `Модель решений не настроена: ${engine.label}. Анализ невозможен.`);
  }
  if (REOPEN_BEFORE_ANALYSIS.includes(c.state)) {
    if (!recoveryCases.reopen(merchant.id, c.id, REOPEN_BEFORE_ANALYSIS)) throw new ApiError(409, "INVALID_STATE", "Кейс изменился — обновите страницу");
    event(merchant, c, "case_reopened", "LIVE_APP", "Кейс открыт заново для нового анализа (прежние счета учтены в лимите)");
    c = reload(merchant, c.id);
  }
  const startState = c.state;
  const state = buildRecoveryState(merchant, c);
  const facts = decisionFacts(merchant, c, promise);

  let result: DecisionResult;
  let input: ReturnType<typeof toRecoveryDecisionInput>;
  try {
    result = await engine.decide({ state, questions: RECOVERY_QUESTIONS });
    input = toRecoveryDecisionInput(result, facts);
  } catch (e) {
    const code = e instanceof DecisionError ? e.code : "PROVIDER_ERROR";
    agentRuns.add({
      merchantId: merchant.id,
      promiseId: c.promiseId,
      conversationId: null,
      kind: "sales_decision",
      provider: engine.id,
      model: engine.model,
      inputRedacted: state.slice(0, 8000),
      output: null,
      status: "ERROR",
      error: `${code}: ${errText(e)}`.slice(0, 500),
      latencyMs: null,
    });
    event(merchant, c, "analysis_failed", "LLM", `Модель (${engine.label}) не дала ответа: ${code} — ${errText(e)}. Статус кейса не изменён, можно повторить.`.slice(0, 500), { code });
    throw new ApiError(code === "TIMEOUT" ? 504 : 502, `DECISION_${code}`, `Модель решений не ответила (${code}): ${errText(e)}`.slice(0, 300));
  }
  agentRuns.add({
    merchantId: merchant.id,
    promiseId: c.promiseId,
    conversationId: null,
    kind: "sales_decision",
    provider: result.engine.id,
    model: result.engine.model,
    inputRedacted: state.slice(0, 8000),
    output: result.answers,
    status: "OK",
    error: null,
    latencyMs: result.latencyMs,
  });

  const policy = recoveryPolicy(merchant);
  const plan = planRecovery(input, policy);
  // A YooKassa-only order has no terms here: the app cannot build the invoice, so a re-issue plan goes to a manager.
  const providerOnly = !promise && REISSUE_ACTIONS.includes(plan.action);
  const next = providerOnly ? "ESCALATED" : STATE_FOR_ACTION[plan.action];
  const stored = { ...result, state, facts, policy };
  const updated = recoveryCases.update(merchant.id, c.id, startState, {
    state: next,
    reason: input.reason.choice,
    decision: stored,
    plan,
    engine: { ...result.engine, status: engine.status, latencyMs: result.latencyMs, usage: result.usage, cost: result.cost },
    error: providerOnly ? "Заказ найден только в ЮKassa: в PROMISE.OS нет его условий — счёт выставляет менеджер вручную" : null,
  });
  if (!updated) throw new ApiError(409, "CASE_CHANGED", "Кейс изменился во время анализа (одобрение или другой анализ) — обновите страницу");
  c = reload(merchant, c.id);
  const cost = result.cost.usd === null ? `стоимость не считается (${result.cost.basis})` : `$${result.cost.usd.toFixed(6)} (${result.cost.basis})`;
  event(merchant, c, "analysis", "LLM", `${result.engine.label}: ${decisionSummary(result)}. ${result.latencyMs} мс, ${cost}`.slice(0, 500), {
    engine: result.engine,
    latencyMs: result.latencyMs,
    usage: result.usage,
  });
  event(merchant, c, "plan", "LIVE_APP", `Политика магазина: ${plan.summary}`, { action: plan.action, discountPercent: plan.discountPercent, newAmountMinor: plan.newAmountMinor });
  if (providerOnly) event(merchant, c, "escalated_provider_only", "LIVE_APP", "Счёт приложение не выставит: заказ есть только в ЮKassa, условий в PROMISE.OS нет — передан менеджеру");

  if (policy.autoApprove && !plan.requiresHuman && REISSUE_ACTIONS.includes(plan.action)) {
    try {
      await approveCase(merchant, c.id, { kind: "AUTO", name: "Автоматически по политике" });
    } catch (e) {
      event(merchant, reload(merchant, c.id), "auto_approve_failed", "LIVE_APP", `Автоматический счёт не выставлен: ${errText(e)}`.slice(0, 500));
    }
  }
  return reload(merchant, c.id);
}

/* ------------------------------------------------------------------ */
/* Invoice                                                             */
/* ------------------------------------------------------------------ */

export type RecoveryActor = { kind: "HUMAN" | "AUTO"; name: string };

function orderLines(merchant: Merchant, promise: PromiseRecord): OrderLine[] {
  const lines: OrderLine[] = promise.terms.items.map((i) => ({
    description: i.title.slice(0, 128),
    unitMinor: i.unitPriceMinor,
    quantity: i.quantity,
    subject: merchant.config.receipt.paymentSubject,
  }));
  const d = promise.terms.deliveryOption;
  if (d.priceMinor > 0) lines.push({ description: `Доставка: ${d.name}`.slice(0, 128), unitMinor: d.priceMinor, quantity: 1, subject: "service" });
  return lines;
}

/** Re-exported for tests and callers that already import it from here (the pure version lives in the domain module). */
export { priceLines };

function invoiceCart(lines: PricedLine[], currency: string): InvoiceCartItem[] {
  return lines.map((l) => ({
    description: l.description,
    price: { value: minorToAmountValue(l.unitMinor), currency },
    ...(l.finalUnitMinor < l.unitMinor ? { discount_price: { value: minorToAmountValue(l.finalUnitMinor), currency } } : {}),
    quantity: l.quantity,
  }));
}

function invoiceReceipt(merchant: Merchant, promise: PromiseRecord, lines: PricedLine[]): ReceiptPayload | null {
  const r = merchant.config.receipt;
  if (!r.enabled) return null;
  const contact = promise.buyerContact;
  if (!contact || (!contact.email && !contact.phone)) throw new ApiError(400, "CONTACT_REQUIRED", "Для чека нужна почта или телефон покупателя — счёт не выставлен");
  return {
    customer: contact.email ? { email: contact.email } : { phone: contact.phone! },
    items: lines.map((l) => ({
      description: l.description,
      amount: { value: minorToAmountValue(l.finalUnitMinor), currency: promise.currency },
      vat_code: r.vatCode,
      quantity: l.quantity,
      measure: "piece" as const,
      payment_subject: l.subject,
      payment_mode: r.paymentMode,
    })),
    internet: true,
    tax_system_code: r.taxSystemCode,
  };
}

function invoiceDescription(promise: PromiseRecord, discountPercent: number): string {
  const titles = promise.terms.items.map((i) => i.title).join(", ");
  return `${promise.code} повторный счёт${discountPercent > 0 ? ` (−${discountPercent}%)` : ""}: ${titles}`.slice(0, 128);
}

function invoiceUnavailable(caps: Capabilities): ApiError {
  const missing = [caps.canCreateInvoice ? null : "create_invoice", caps.canReadInvoice ? null : "get_invoice"].filter(Boolean).join(" и ");
  const why = !caps.configured
    ? caps.message ?? "MCP ЮKassa не подключён"
    : caps.status === "ERROR" || caps.status === "REAUTH_REQUIRED"
      ? `MCP ЮKassa недоступен (${caps.lastError ?? caps.status})`
      : `${missing} нет в tools/list этого подключения`;
  return new ApiError(409, "INVOICE_UNAVAILABLE", `Выставить счёт нельзя: ${why}. Анализ работает, счёт не создан.`, { status: caps.status, tools: caps.tools });
}

/** Does the provider invoice match what we asked for? Returns a Russian problem text or null. */
function invoiceMismatch(inv: InvoiceObject, expectedMinor: number, currency: string, code: string | null): string | null {
  const minor = toMinorSafe(inv.amount.value);
  if (minor === null) return `сумма в ответе некорректна: ${inv.amount.value}`;
  if (minor !== expectedMinor) return `сумма ${formatMoney(minor)} ≠ ${formatMoney(expectedMinor)}`;
  if (inv.amount.currency !== currency) return `валюта ${inv.amount.currency} ≠ ${currency}`;
  if (code && inv.description && !inv.description.includes(code)) return `в описании счёта нет кода ${code}`;
  return null;
}

function safeUrl(url: string | null | undefined): string | null {
  return typeof url === "string" && /^https:\/\//i.test(url) ? url.slice(0, 2048) : null;
}

const PAYMENT_IN_PROGRESS_MESSAGE = "У заказа есть незавершённый платёж в ЮKassa — второй счёт не выставляем, чтобы не списать деньги дважды. Проверьте оплату позже.";

function assertPlanStillValid(merchant: Merchant, c: RecoveryCase, promise: PromiseRecord, plan: RecoveryPlan, policy: RecoveryPolicy): void {
  let fresh: RecoveryPlan;
  try {
    fresh = planRecovery(toRecoveryDecisionInput(c.decision as DecisionResult, decisionFacts(merchant, c, promise)), policy);
  } catch {
    throw new ApiError(409, "PLAN_STALE", "Сохранённый анализ неполный — проанализируйте заказ заново");
  }
  if (fresh.action !== plan.action || fresh.discountPercent !== plan.discountPercent || fresh.newAmountMinor !== plan.newAmountMinor) {
    throw new ApiError(409, "PLAN_STALE", `Правила магазина сейчас дают другое решение: «${ACTION_LABELS[fresh.action]}» — ${fresh.summary}. Проанализируйте заказ заново.`);
  }
}

/**
 * Payments of this order at YooKassa (description starts with its PO- code) created since the buyer approved the
 * terms — a payment created before that cannot be for this order. A succeeded one → the case goes to a manager
 * (ORDER_SETTLED); pending / waiting_for_capture → PAYMENT_IN_PROGRESS. Without get_payments only local data is used.
 */
async function assertNoProviderPayment(merchant: Merchant, c: RecoveryCase, promise: PromiseRecord, caps: Capabilities): Promise<void> {
  if (!caps.canListPayments) return;
  const since = new Date(Date.parse(promise.approvedAt ?? promise.createdAt) - CLOCK_SKEW_MS).toISOString();
  const own: PaymentObject[] = [];
  let complete = false;
  try {
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const list = await mcpListPayments(merchant.id, { created_at_gte: since, limit: 100, cursor });
      own.push(...list.items.filter((p) => promiseCodeFromDescription(p.description) === promise.code));
      if (!list.next_cursor) {
        complete = true;
        break;
      }
      cursor = list.next_cursor;
    }
  } catch (e) {
    throw new ApiError(502, "PROVIDER_CHECK_FAILED", `Не удалось проверить платежи заказа в ЮKassa (get_payments: ${errText(e)}) — счёт не выставлен, повторите позже`);
  }
  if (!complete) throw new ApiError(409, "PROVIDER_CHECK_INCOMPLETE", `Платежей с ${formatLocal(since, merchant.timezone)} больше ${MAX_LIST_PAGES * 100} — проверить заказ полностью нельзя, счёт выставляет менеджер`);
  const paid = own.find((p) => p.status === "succeeded");
  if (paid) {
    const why = `В ЮKassa уже есть успешный платёж ${paid.id} по заказу ${promise.code} (${paid.amount.value} ${paid.amount.currency})`;
    if (recoveryCases.update(merchant.id, c.id, APPROVABLE_STATES, { state: "ESCALATED", error: `${why} — повторный счёт не выставлен, сверьте оплату` })) {
      event(merchant, c, "provider_payment_found", "LIVE_MCP", `get_payments: ${why}. Повторный счёт не выставлен — нужен сотрудник: сверьте оплату заказа.`, { paymentId: paid.id });
    }
    throw new ApiError(409, "ORDER_SETTLED", `${why}. Повторный счёт не выставлен, кейс передан менеджеру.`);
  }
  const inFlight = own.find((p) => p.status === "pending" || p.status === "waiting_for_capture");
  if (inFlight) {
    const why = `в ЮKassa есть незавершённый платёж ${inFlight.id} по заказу (${inFlight.status})`;
    recoveryCases.update(merchant.id, c.id, APPROVABLE_STATES, { error: `Счёт не выставлен: ${why}` });
    throw new ApiError(409, "PAYMENT_IN_PROGRESS", `${PAYMENT_IN_PROGRESS_MESSAGE} (${why})`);
  }
}

/**
 * expires_at of the invoice: now + invoiceTtlHours, but never later than the last moment a payment still lets the
 * order meet its deadline (the same rule as the ordinary checkout: no money for a deadline that cannot be met).
 */
function invoiceExpiry(merchant: Merchant, promise: PromiseRecord, ttlHours: number, nowMs = Date.now()): string {
  let expires = nowMs + ttlHours * 3_600_000;
  if (promise.deadlineAt) {
    const deadline = Date.parse(promise.deadlineAt);
    const achievable = (t: number) => t < deadline && Date.parse(freshDeliveryEtaIso(merchant, promise, new Date(t).toISOString())) <= deadline;
    if (!achievable(expires)) {
      // Latest achievable payment moment in [now, expires] (ETA grows with time), to the minute.
      let lo = nowMs;
      let hi = expires;
      if (!achievable(lo)) assertDeadlineAchievable(merchant, promise, new Date(lo).toISOString());
      while (hi - lo > 60_000) {
        const mid = lo + Math.floor((hi - lo) / 2);
        if (achievable(mid)) lo = mid;
        else hi = mid;
      }
      expires = lo;
    }
    if (expires - nowMs < MIN_INVOICE_WINDOW_MS) {
      throw new ApiError(
        409,
        "DEADLINE_NOT_MET",
        `До срока ${formatLocal(promise.deadlineAt, merchant.timezone)} остаётся слишком мало времени: счёт пришлось бы оплатить быстрее чем за ${MIN_INVOICE_WINDOW_MS / 60_000} мин — не выставляем`,
      );
    }
  }
  return new Date(expires).toISOString();
}

/**
 * Create the recovery invoice (create_invoice) for an approved plan. The amount is recomputed from the CURRENT order
 * terms and the plan's policy discount and must equal the plan; a parallel or repeated approval returns the case
 * without a second create_invoice (UNIQUE active lock).
 */
export async function approveCase(merchant: Merchant, caseId: string, actor: RecoveryActor = { kind: "HUMAN", name: "Сотрудник" }): Promise<{ case: RecoveryCase; reused: boolean }> {
  let c = loadCase(merchant, caseId);
  if (INVOICE_IN_MOTION.includes(c.state) || c.state === "RECOVERED") return { case: c, reused: true };
  if (!APPROVABLE_STATES.includes(c.state)) throw new ApiError(409, "INVALID_STATE", "Счёт можно выставить только по одобряемому плану (после анализа)");
  if (c.activeLock) throw lockedError();
  const plan = planOf(c);
  if (!plan || !REISSUE_ACTIONS.includes(plan.action)) {
    throw new ApiError(409, "PLAN_NOT_REISSUE", `План «${plan ? ACTION_LABELS[plan.action] : "нет"}» не предусматривает счёт`);
  }
  if (!c.promiseId) throw new ApiError(409, "NO_ORDER_TERMS", "Заказ найден только в ЮKassa: в PROMISE.OS нет его условий — счёт выставляет менеджер вручную");
  let promise = promises.get(merchant.id, c.promiseId);
  if (!promise) throw new ApiError(404, "NOT_FOUND", "Заказ кейса не найден");

  // A pending payment of the order may have been paid or cancelled meanwhile: ask YooKassa before deciding.
  if (payments.activeForPromise(merchant.id, promise.id)) {
    await refreshPayment(merchant, promise.id, { force: true }).catch(() => undefined);
    promise = promises.get(merchant.id, promise.id)!;
  }
  if (closeIfOrderSettled(merchant, c, promise)) throw new ApiError(409, "ORDER_SETTLED", "Заказ уже оплачен или больше не ждёт оплаты — счёт не нужен, кейс закрыт");
  if (payments.activeForPromise(merchant.id, promise.id)) {
    throw new ApiError(409, "PAYMENT_IN_PROGRESS", PAYMENT_IN_PROGRESS_MESSAGE);
  }
  if (promise.status !== "APPROVED" || promise.approvedTermsHash !== promise.termsHash) {
    throw new ApiError(409, "TERMS_CHANGED", "Условия заказа изменились после согласия покупателя — нужен новый заказ");
  }
  if (rebuildIfChanged(merchant, promise)) throw new ApiError(409, "TERMS_CHANGED", "Цена или наличие изменились — нужно новое согласие покупателя, счёт не выставлен");
  assertDeadlineAchievable(merchant, promise);

  // Money comes from the order terms and the shop policy only, never from the model.
  const policy = recoveryPolicy(merchant);
  if (!policy.enabled) throw new ApiError(409, "POLICY_DISABLED", "Модуль возврата продаж выключен в политике магазина");
  if (plan.discountPercent > policy.maxDiscountPercent || (plan.discountPercent > 0 && plan.action !== "REISSUE_WITH_DISCOUNT")) {
    throw new ApiError(409, "PLAN_STALE", "Скидка в плане больше разрешённой политикой — проанализируйте заказ заново");
  }
  const amountMinor = plan.discountPercent > 0 ? applyDiscount(promise.amountMinor, plan.discountPercent) : promise.amountMinor;
  if (amountMinor !== plan.newAmountMinor || amountMinor > promise.amountMinor || amountMinor <= 0) {
    throw new ApiError(409, "PLAN_STALE", "Сумма заказа изменилась после анализа — проанализируйте заказ заново");
  }
  if (invoicesSoFar(c) >= policy.maxInvoicesPerOrder) {
    throw new ApiError(409, "INVOICE_LIMIT", `Лимит счетов на заказ (${policy.maxInvoicesPerOrder}) исчерпан — нужен менеджер`);
  }
  // The plan may be days old: time- and policy-dependent rules (age window, discount reasons, limits) are re-run with
  // the stored model answers, fresh facts and the CURRENT policy; any difference → analyse again.
  assertPlanStillValid(merchant, c, promise, plan, policy);

  const caps = await ensureDiscovery(merchant.id);
  if (!caps.canCreateInvoice || !caps.canReadInvoice) throw invoiceUnavailable(caps);

  // YooKassa may know payments of this order that PROMISE.OS does not (after a reset, a released attempt, a payment
  // made elsewhere): never put a second payable link next to them.
  await assertNoProviderPayment(merchant, c, promise, caps);

  const lines = priceLines(orderLines(merchant, promise), amountMinor);
  const cart = invoiceCart(lines, promise.currency);
  const receipt = invoiceReceipt(merchant, promise, lines);
  const description = invoiceDescription(promise, plan.discountPercent);
  const expiresAt = invoiceExpiry(merchant, promise, policy.invoiceTtlHours);

  // Reserve: state → INVOICE_CREATING + UNIQUE lock. A parallel approval loses here and gets the same case back.
  const reserved = tx(() => {
    // The buyer may have started the ordinary checkout while we awaited discovery: never run both at once.
    if (payments.activeForPromise(merchant.id, promise!.id)) {
      throw new ApiError(409, "PAYMENT_IN_PROGRESS", PAYMENT_IN_PROGRESS_MESSAGE);
    }
    // The buyer may have cancelled the order meanwhile (cancel is refused only once the lock below is taken).
    if (promises.get(merchant.id, promise!.id)?.status !== "APPROVED") {
      throw new ApiError(409, "ORDER_SETTLED", "Статус заказа изменился (оплачен или отменён) — счёт не выставлен");
    }
    if (!recoveryCases.beginInvoice(merchant.id, c.id, APPROVABLE_STATES)) return false;
    // The exact expires_at we send is remembered: it identifies this request's invoice when staff adopt one later.
    recoveryCases.update(merchant.id, c.id, "INVOICE_CREATING", { invoiceAmountMinor: amountMinor, invoiceExpiresAt: expiresAt });
    return true;
  });
  if (!reserved) {
    const cur = reload(merchant, c.id);
    if (INVOICE_IN_MOTION.includes(cur.state) || cur.state === "RECOVERED") return { case: cur, reused: true };
    throw new ApiError(409, "INVOICE_LOCKED", "У этого заказа уже есть активный счёт или кейс изменился — обновите страницу");
  }
  c = reload(merchant, c.id);
  if (actor.kind === "HUMAN") event(merchant, c, "approved", "HUMAN", `${actor.name} одобрил счёт на ${formatMoney(amountMinor)}`);
  else event(merchant, c, "approved", "LIVE_APP", `${actor.name}: счёт на ${formatMoney(amountMinor)} одобрен без сотрудника (autoApprove)`);
  event(merchant, c, "invoice_reserved", "LIVE_APP", `Счёт зарезервирован (${formatMoney(amountMinor)}${plan.discountPercent > 0 ? `, скидка ${plan.discountPercent}% по политике` : ""}), повторный create_invoice заблокирован`);

  const stillCreating = () => {
    const cur = recoveryCases.get(merchant.id, c.id);
    return Boolean(cur && cur.state === "INVOICE_CREATING" && cur.activeLock);
  };

  let inv: InvoiceObject;
  try {
    inv = await mcpCreateInvoice(merchant.id, promise.id, { amountValue: minorToAmountValue(amountMinor), currency: promise.currency, description, cart, expiresAt, receipt });
  } catch (e) {
    const err = e instanceof McpCallError ? e : new McpCallError("OUTCOME_UNKNOWN", errText(e));
    if (err.kind === "OUTCOME_UNKNOWN") {
      const marked = recoveryCases.update(merchant.id, c.id, "INVOICE_CREATING", { state: "OUTCOME_UNKNOWN", error: `Ответ create_invoice потерян: ${err.message}` });
      event(
        merchant,
        c,
        "invoice_outcome_unknown",
        "LIVE_APP",
        marked
          ? `Ответ create_invoice потерян (${err.message}). Счёт мог быть создан — повтор заблокирован. Проверьте ЛК ЮKassa и укажите ID счёта или подтвердите, что он не создан.`
          : `create_invoice завершился без ответа (${err.message}) уже после решения по кейсу — состояние не меняем`,
      );
      return { case: reload(merchant, c.id), reused: false };
    }
    const failed = recoveryCases.update(merchant.id, c.id, "INVOICE_CREATING", { state: "INVOICE_FAILED", releaseLock: true, error: `${err.kind}: ${err.message}` });
    event(
      merchant,
      c,
      "invoice_failed",
      err.kind === "TOOL_ERROR" ? "LIVE_MCP" : "LIVE_APP",
      failed ? `Счёт не создан (${err.kind}): ${err.message}` : `create_invoice отклонён (${err.kind}) уже после решения по кейсу — состояние не меняем`,
      { kind: err.kind },
    );
    throw new ApiError(err.kind === "AUTH" ? 401 : 502, `MCP_${err.kind}`, `Счёт не создан: ${err.message}`);
  }

  const mismatch = invoiceMismatch(inv, amountMinor, promise.currency, promise.code);
  const taken = recoveryCases.findByInvoiceId(inv.id);
  if (taken && taken.id !== c.id) {
    // The lock stays: a payable invoice may exist for this order. Staff cancel it in YooKassa and release the lock.
    recoveryCases.update(merchant.id, c.id, "INVOICE_CREATING", { state: "ESCALATED", error: `create_invoice вернул счёт ${inv.id}, уже привязанный к другому кейсу` });
    event(merchant, c, "invoice_conflict", "LIVE_MCP", `create_invoice вернул счёт ${inv.id}, который уже привязан к другому кейсу — ссылку не отправляем, блокировка сохранена, нужен сотрудник`, { invoiceId: inv.id });
    return { case: reload(merchant, c.id), reused: false };
  }
  if (mismatch) {
    const ok = recoveryCases.update(merchant.id, c.id, "INVOICE_CREATING", {
      state: "ESCALATED",
      invoiceId: inv.id,
      invoiceUrl: null,
      invoiceStatus: inv.status,
      countInvoice: true,
      // The lock stays: the invoice exists and may be payable. Staff cancel it in YooKassa, then release the lock.
      error: `Счёт ${inv.id} не совпадает с планом: ${mismatch}`,
    });
    event(
      merchant,
      c,
      "invoice_mismatch",
      "LIVE_MCP",
      `create_invoice вернул счёт ${inv.id}, но ${mismatch}. Ссылку покупателю не отправляем — отмените счёт в ЛК ЮKassa и снимите блокировку${ok ? "" : " (кейс уже изменился)"}`,
      { invoiceId: inv.id },
    );
    return { case: reload(merchant, c.id), reused: false };
  }
  const sentAt = nowIso();
  const applied = stillCreating() &&
    recoveryCases.update(merchant.id, c.id, "INVOICE_CREATING", {
      state: "INVOICE_SENT",
      invoiceId: inv.id,
      invoiceUrl: safeUrl(inv.url),
      invoiceStatus: inv.status,
      invoiceAmountMinor: amountMinor,
      invoiceExpiresAt: inv.expires_at ?? expiresAt,
      countInvoice: true,
      sentAt,
      error: null,
    });
  if (!applied) {
    event(merchant, c, "invoice_answer_after_resolution", "LIVE_MCP", `create_invoice ответил уже после решения по кейсу: в ЮKassa есть счёт ${inv.id} на ${inv.amount.value} ${inv.amount.currency}. Кейс не изменён — сопоставьте счёт или отмените его в ЛК ЮKassa.`, { invoiceId: inv.id });
    return { case: reload(merchant, c.id), reused: false };
  }
  c = reload(merchant, c.id);
  event(merchant, c, "invoice_created", "LIVE_MCP", `create_invoice: счёт ${inv.id} на ${inv.amount.value} ${inv.amount.currency}, статус ${inv.status}, действует до ${formatLocal(c.invoiceExpiresAt, merchant.timezone)}`, {
    invoiceId: inv.id,
    amountMinor,
    status: inv.status,
    discountPercent: plan.discountPercent,
  });
  event(merchant, c, "invoice_link_sent", "SIMULATED", "Ссылка на счёт отправлена покупателю (SIMULATED — интеграции с мессенджером нет)", { invoiceId: inv.id });
  orderEvent(merchant, promise.id, "recovery_invoice_created", "LIVE_MCP", `Возврат продаж: выставлен повторный счёт ${inv.id} на ${formatMoney(amountMinor)}${plan.discountPercent > 0 ? ` (скидка ${plan.discountPercent}% по политике магазина)` : ""}`, { invoiceId: inv.id });
  orderEvent(merchant, promise.id, "recovery_link_sent", "SIMULATED", "Ссылка на повторный счёт отправлена покупателю (SIMULATED — интеграции с мессенджером нет)");
  return { case: c, reused: false };
}

/* ------------------------------------------------------------------ */
/* Payment tracking                                                    */
/* ------------------------------------------------------------------ */

/** INVOICE_CREATING far beyond the MCP timeouts: the process died mid-call → the outcome is unknown. */
function recoverStaleCreating(merchant: Merchant, c: RecoveryCase): boolean {
  if (!invoiceCreatingStale(c)) return false;
  const moved = recoveryCases.update(merchant.id, c.id, "INVOICE_CREATING", { state: "OUTCOME_UNKNOWN", error: "create_invoice завис: ответ не получен" });
  if (moved) event(merchant, c, "invoice_outcome_unknown", "LIVE_APP", "create_invoice завис без ответа — результат неизвестен, повтор заблокирован. Нужна сверка сотрудником.");
  return moved;
}

/**
 * Money arrived through the recovery invoice: record it as the order's payment (SUCCEEDED attempt with the provider
 * payment id) and move the order to PAID → fulfillment, exactly like a normal confirmed payment. If the order already
 * has another active payment attempt, nothing is changed automatically (possible double payment → staff).
 */
function attachRecoveredPayment(merchant: Merchant, c: RecoveryCase, p: PaymentObject, amountMinor: number) {
  if (!c.promiseId) return;
  const promiseId = c.promiseId;
  const outcome = tx((): "ATTACHED" | "BUSY" | "TAKEN" | "STATUS" => {
    const promise = promises.get(merchant.id, promiseId);
    if (!promise || promise.status !== "APPROVED") return "STATUS";
    if (payments.activeForPromise(merchant.id, promiseId)) return "BUSY";
    if (payments.isExternalIdTaken(p.id, "")) return "TAKEN";
    const attempt = payments.insertReserved({ merchantId: merchant.id, promiseId, amountMinor, currency: promise.currency, description: p.description ?? c.description });
    payments.update(merchant.id, attempt.id, { externalPaymentId: p.id, providerStatus: p.status, attemptState: "SUCCEEDED", rawResponse: p, error: null, sentAt: c.invoiceRequestedAt ?? nowIso() });
    promises.update(merchant.id, promiseId, "APPROVED", { status: "PAYMENT_PENDING" });
    promises.update(merchant.id, promiseId, "PAYMENT_PENDING", { status: "PAID" });
    return "ATTACHED";
  });
  if (outcome === "ATTACHED") {
    orderEvent(merchant, promiseId, "paid", "LIVE_MCP", `Оплата по повторному счёту подтверждена: get_invoice → payment_details ${p.id}, get_payment.status = succeeded (${p.amount.value} ${p.amount.currency})`);
    startMonitoring(merchant, promiseId, "PAID");
    event(merchant, c, "order_paid", "LIVE_APP", "Заказ переведён в «Оплачен» и передан в исполнение");
  } else {
    const why =
      outcome === "BUSY"
        ? "у заказа есть другая активная попытка оплаты — возможна двойная оплата, проверьте и при необходимости оформите возврат"
        : outcome === "TAKEN"
          ? `платёж ${p.id} уже привязан к другой попытке`
          : "статус заказа уже не «Подтверждён»";
    event(merchant, c, "order_not_updated", "LIVE_APP", `Деньги получены, но заказ не переведён в «Оплачен» автоматически: ${why}`);
    orderEvent(merchant, promiseId, "recovery_paid_attention", "LIVE_APP", `Возврат продаж: счёт оплачен (платёж ${p.id}), но заказ не обновлён автоматически: ${why}`);
  }
}

/**
 * Check the invoice: get_invoice; RECOVERED only when payment_details.status is succeeded AND get_payment of that
 * payment is succeeded with exactly the invoice amount, created after our create_invoice request, and (for orders with
 * a deadline) at a moment the deadline was still achievable. canceled (or pending long past expires_at, with no payment
 * in flight) → INVOICE_EXPIRED. Any mismatch → ESCALATED with the lock kept: money may have moved, so no new invoice,
 * checkout or cancel until staff resolve it (resolveUnknown "release_lock").
 */
export async function refreshCase(merchant: Merchant, caseId: string, opts: { force?: boolean; minIntervalMs?: number } = {}): Promise<RecoveryCase> {
  let c = loadCase(merchant, caseId);
  if (c.state === "INVOICE_CREATING") {
    recoverStaleCreating(merchant, c);
    return reload(merchant, c.id);
  }
  if (c.state !== "INVOICE_SENT" || !c.invoiceId) return c;
  const interval = opts.minIntervalMs ?? MIN_STATUS_INTERVAL_MS;
  if (!opts.force && c.lastCheckedAt && Date.now() - Date.parse(c.lastCheckedAt) < interval) return c;
  const caps = await ensureDiscovery(merchant.id);
  if (!caps.canReadInvoice) throw invoiceUnavailable(caps);

  let inv: InvoiceObject;
  try {
    inv = await mcpGetInvoice(merchant.id, c.promiseId, c.invoiceId);
  } catch (e) {
    recoveryCases.update(merchant.id, c.id, "INVOICE_SENT", { markChecked: true, error: `get_invoice: ${errText(e)}` });
    throw new ApiError(502, "MCP_STATUS_UNAVAILABLE", `get_invoice недоступен: ${errText(e)}. Статус не меняем.`);
  }
  const expected = c.invoiceAmountMinor ?? c.amountMinor;
  const previous = c.invoiceStatus;
  recoveryCases.update(merchant.id, c.id, "INVOICE_SENT", {
    invoiceStatus: inv.status,
    markChecked: true,
    error: null,
    ...(inv.expires_at ? { invoiceExpiresAt: inv.expires_at } : {}),
  });
  c = reload(merchant, c.id);
  if (previous !== inv.status) event(merchant, c, "invoice_status", "LIVE_MCP", `get_invoice: статус счёта ${inv.status}`, { invoiceId: inv.id, status: inv.status });

  /** Something is wrong with money that may already have moved: keep the lock (no new invoice / checkout), staff decide. */
  const escalate = (eventType: string, error: string, title: string, metadata?: Record<string, unknown>) => {
    if (recoveryCases.update(merchant.id, c.id, "INVOICE_SENT", { state: "ESCALATED", error })) event(merchant, c, eventType, "LIVE_MCP", title, metadata);
    return reload(merchant, c.id);
  };

  const mismatch = invoiceMismatch(inv, expected, c.currency, c.promiseCode);
  if (mismatch) {
    return escalate("invoice_mismatch", `Счёт ${inv.id}: ${mismatch}`, `get_invoice: счёт ${inv.id} не совпадает с выставленным (${mismatch}). Оплату не засчитываем, блокировка сохранена — нужен сотрудник.`);
  }

  const pd = inv.payment_details;
  if (pd && pd.status === "succeeded") {
    let p: PaymentObject;
    try {
      p = await mcpGetPayment(merchant.id, c.promiseId, pd.id);
    } catch (e) {
      recoveryCases.update(merchant.id, c.id, "INVOICE_SENT", { error: `get_payment: ${errText(e)}` });
      throw new ApiError(502, "MCP_STATUS_UNAVAILABLE", `Счёт оплачен по данным get_invoice, но get_payment не подтвердил платёж ${pd.id}: ${errText(e)}. Статус не меняем.`);
    }
    const paidMinor = toMinorSafe(p.amount.value);
    if (p.id !== pd.id || p.status !== "succeeded" || paidMinor !== expected || p.amount.currency !== c.currency) {
      const why =
        p.status !== "succeeded" ? `get_payment: статус ${p.status}` : `get_payment: сумма ${p.amount.value} ${p.amount.currency} ≠ ${minorToAmountValue(expected)} ${c.currency}`;
      if (p.status === "succeeded") {
        return escalate("payment_mismatch", why, `Платёж ${pd.id} по счёту не совпадает: ${why}. «Продажа возвращена» не ставим, блокировка сохранена — нужен сотрудник.`, { paymentId: pd.id });
      }
      eventOnce(merchant, c, "payment_not_confirmed", "LIVE_MCP", `get_invoice сообщает об оплате, но ${why} — ждём подтверждения`);
      return reload(merchant, c.id);
    }
    // The payment must be younger than our create_invoice request: an older one belongs to another (earlier) invoice.
    const paidAt = p.created_at ? Date.parse(p.created_at) : NaN;
    const requestedAt = Date.parse(c.invoiceRequestedAt ?? c.sentAt ?? c.createdAt);
    if (!Number.isFinite(paidAt) || paidAt < requestedAt - CLOCK_SKEW_MS) {
      const why = !Number.isFinite(paidAt) ? `get_payment не вернул время создания платежа ${p.id}` : `платёж ${p.id} создан ${formatLocal(p.created_at!, merchant.timezone)} — раньше, чем был запрошен этот счёт`;
      return escalate("payment_mismatch", why, `${why}. «Продажа возвращена» не ставим, блокировка сохранена — нужен сотрудник.`, { paymentId: p.id });
    }
    // Paid after the promised deadline became unachievable: money is there, but the order cannot be kept as agreed.
    const promise = c.promiseId ? promises.get(merchant.id, c.promiseId) : null;
    if (promise?.deadlineAt) {
      try {
        assertDeadlineAchievable(merchant, promise, p.created_at!);
      } catch (e) {
        const why = `оплата ${p.id} пришла, когда срок ${formatLocal(promise.deadlineAt, merchant.timezone)} уже был недостижим`;
        escalate("paid_after_deadline", `${why}: ${errText(e)}`.slice(0, 500), `${why}. Заказ не переводится в «Оплачен» автоматически — решите с покупателем (возврат денег в ЛК ЮKassa), блокировка сохранена.`, { paymentId: p.id });
        orderEvent(merchant, promise.id, "recovery_paid_attention", "LIVE_APP", `Возврат продаж: счёт оплачен (платёж ${p.id}), но срок заказа уже недостижим — нужен сотрудник`);
        return reload(merchant, c.id);
      }
    }
    const done = recoveryCases.update(merchant.id, c.id, "INVOICE_SENT", { state: "RECOVERED", recoveredPaymentId: p.id, releaseLock: true, error: null });
    if (done) {
      c = reload(merchant, c.id);
      event(merchant, c, "recovered", "LIVE_MCP", `Продажа возвращена: get_invoice → платёж ${p.id}, get_payment.status = succeeded, ${p.amount.value} ${p.amount.currency}`, { paymentId: p.id });
      attachRecoveredPayment(merchant, c, p, expected);
    }
    return reload(merchant, c.id);
  }

  // A payment on the invoice is still in flight (pending / waiting_for_capture): never expire the case under it.
  if (pd && pd.status !== "canceled") {
    eventOnce(merchant, c, "payment_in_progress", "LIVE_MCP", `get_invoice: по счёту идёт платёж ${pd.id} (${pd.status}) — ждём его завершения, счёт не закрываем`);
    return reload(merchant, c.id);
  }

  const expiredAt = inv.expires_at ?? c.invoiceExpiresAt;
  const pastExpiry = inv.status === "pending" && expiredAt && Date.now() - Date.parse(expiredAt) > CLOCK_SKEW_MS;
  if (inv.status === "canceled" || pastExpiry) {
    if (recoveryCases.update(merchant.id, c.id, "INVOICE_SENT", { state: "INVOICE_EXPIRED", releaseLock: true })) {
      event(merchant, c, "invoice_expired", "LIVE_MCP", inv.status === "canceled" ? `Счёт ${inv.id} отменён (canceled) — не оплачен` : `Срок счёта ${inv.id} истёк — не оплачен`);
    }
  }
  return reload(merchant, c.id);
}

/* ------------------------------------------------------------------ */
/* Staff decisions                                                     */
/* ------------------------------------------------------------------ */

export function dismissCase(merchant: Merchant, caseId: string, actor = "Сотрудник"): RecoveryCase {
  const c = loadCase(merchant, caseId);
  if (NOT_DISMISSABLE.includes(c.state)) {
    throw new ApiError(
      409,
      "INVALID_STATE",
      INVOICE_IN_MOTION.includes(c.state) ? "По кейсу создаётся или выставлен счёт — закрыть его сейчас нельзя" : "Кейс уже закрыт",
    );
  }
  if (c.activeLock) throw lockedError();
  if (!recoveryCases.update(merchant.id, c.id, c.state, { state: "DISMISSED", error: null })) throw new ApiError(409, "CASE_CHANGED", "Кейс изменился — обновите страницу");
  event(merchant, c, "dismissed", "HUMAN", `${actor}: покупателя не беспокоим, кейс закрыт`);
  return reload(merchant, c.id);
}

export type ResolveDecision = { type: "confirm_not_created" } | { type: "adopt"; invoiceId: string } | { type: "release_lock" };

/**
 * Staff decisions:
 *  - confirm_not_created (OUTCOME_UNKNOWN, lost create_invoice answer): only after RECONCILE_SETTLE_MS since the
 *    request (YooKassa may still be processing it); the lock is released, the case goes to INVOICE_FAILED;
 *  - adopt (OUTCOME_UNKNOWN): the invoice id from the YooKassa dashboard is verified with get_invoice (amount, currency,
 *    order code) and must be THIS request's invoice: its expires_at equals the one we sent (pending invoices), or its
 *    payment was created after our request (paid invoices have no expires_at in the live schema); then its payment
 *    is checked the usual way;
 *  - release_lock (ESCALATED with the lock kept after a mismatch): get_invoice must show the invoice is no longer
 *    payable (canceled / paid / expired); staff confirm they cancelled it or settled the money with the buyer.
 *    The case goes to INVOICE_FAILED without the lock.
 */
export async function resolveUnknown(merchant: Merchant, caseId: string, decision: ResolveDecision, actor = "Сотрудник"): Promise<RecoveryCase> {
  let c = loadCase(merchant, caseId);
  recoverStaleCreating(merchant, c);
  c = reload(merchant, c.id);
  if (decision.type === "release_lock") return releaseLock(merchant, c, actor);
  if (c.state !== "OUTCOME_UNKNOWN") throw new ApiError(409, "INVALID_STATE", "Кейс не требует сверки счёта");

  if (decision.type === "confirm_not_created") {
    const since = Date.now() - Date.parse(c.invoiceRequestedAt ?? c.updatedAt);
    if (since < env().RECONCILE_SETTLE_MS) {
      const waitSec = Math.ceil((env().RECONCILE_SETTLE_MS - since) / 1000);
      throw new ApiError(409, "TOO_EARLY", `ЮKassa может ещё обрабатывать create_invoice. Подождите ${waitSec} с и проверьте ЛК ЮKassa, прежде чем подтверждать, что счёт не создан.`);
    }
    if (!recoveryCases.update(merchant.id, c.id, "OUTCOME_UNKNOWN", { state: "INVOICE_FAILED", releaseLock: true, error: "Сотрудник подтвердил: счёт в ЮKassa не создан" })) {
      throw new ApiError(409, "CASE_CHANGED", "Кейс изменился — обновите страницу");
    }
    event(merchant, c, "resolved_not_created", "HUMAN", `${actor} проверил ЛК ЮKassa: счёт не создан. Блокировка снята, счёт можно выставить заново.`);
    return reload(merchant, c.id);
  }

  const invoiceId = decision.invoiceId.trim();
  if (invoiceId.length !== INVOICE_ID_LENGTH) throw new ApiError(400, "BAD_INVOICE_ID", `ID счёта ЮKassa содержит ${INVOICE_ID_LENGTH} символов`);
  const taken = recoveryCases.findByInvoiceId(invoiceId);
  if (taken && taken.id !== c.id) throw new ApiError(409, "INVOICE_ID_TAKEN", `Счёт ${invoiceId} уже привязан к другому кейсу`);
  const caps = await ensureDiscovery(merchant.id);
  if (!caps.canReadInvoice) throw invoiceUnavailable(caps);
  let inv: InvoiceObject;
  try {
    inv = await mcpGetInvoice(merchant.id, c.promiseId, invoiceId);
  } catch (e) {
    throw new ApiError(502, "MCP_STATUS_UNAVAILABLE", `get_invoice не подтвердил счёт ${invoiceId}: ${errText(e)}. Ничего не меняем.`);
  }
  const expected = c.invoiceAmountMinor ?? planOf(c)?.newAmountMinor ?? c.amountMinor;
  const mismatch = invoiceMismatch(inv, expected, c.currency, c.promiseCode);
  if (mismatch) throw new ApiError(409, "INVOICE_MISMATCH", `Счёт ${inv.id} не подходит: ${mismatch}. Сопоставление отклонено.`);
  if (c.promiseCode && !inv.description) throw new ApiError(409, "INVOICE_MISMATCH", `В счёте ${inv.id} нет описания с кодом ${c.promiseCode} — сопоставление отклонено`);
  if (inv.created_at && c.invoiceRequestedAt && Date.parse(inv.created_at) < Date.parse(c.invoiceRequestedAt) - CLOCK_SKEW_MS) {
    throw new ApiError(409, "INVOICE_MISMATCH", `Счёт ${inv.id} создан раньше запроса — это другой счёт`);
  }
  await assertSameRequest(merchant, c, inv);
  const ok = tx(() => {
    const again = recoveryCases.findByInvoiceId(inv.id);
    if (again && again.id !== c.id) return false;
    return recoveryCases.update(merchant.id, c.id, "OUTCOME_UNKNOWN", {
      state: "INVOICE_SENT",
      invoiceId: inv.id,
      invoiceUrl: safeUrl(inv.url),
      invoiceStatus: inv.status,
      invoiceAmountMinor: expected,
      invoiceExpiresAt: inv.expires_at ?? c.invoiceExpiresAt,
      countInvoice: true,
      sentAt: nowIso(),
      error: null,
    });
  });
  if (!ok) throw new ApiError(409, "CASE_CHANGED", "Кейс изменился во время проверки счёта — обновите страницу");
  c = reload(merchant, c.id);
  event(merchant, c, "resolved_adopted", "HUMAN", `${actor} сопоставил счёт ${inv.id}: get_invoice подтвердил ${inv.amount.value} ${inv.amount.currency}, статус ${inv.status}`, { invoiceId: inv.id });
  event(merchant, c, "invoice_created", "LIVE_MCP", `Счёт ${inv.id} на ${inv.amount.value} ${inv.amount.currency} привязан к кейсу`, { invoiceId: inv.id, amountMinor: expected, status: inv.status });
  event(merchant, c, "invoice_link_sent", "SIMULATED", "Ссылка на счёт отправлена покупателю (SIMULATED — интеграции с мессенджером нет)", { invoiceId: inv.id });
  await refreshCase(merchant, c.id, { force: true }).catch(() => undefined);
  return reload(merchant, c.id);
}

/**
 * The invoice staff want to adopt must be the one our lost create_invoice created, not an older invoice of the same
 * order code (DEMO codes repeat after a reset; the YooKassa test shop keeps earlier invoices). Amount and code alone
 * cannot tell them apart, so: a pending invoice carries expires_at, which we chose to the millisecond and stored at
 * the reserve; a paid invoice (no expires_at in the live schema) is identified by its payment's created_at.
 */
async function assertSameRequest(merchant: Merchant, c: RecoveryCase, inv: InvoiceObject): Promise<void> {
  const refuse = (why: string) => new ApiError(409, "INVOICE_MISMATCH", `${why} — сопоставление отклонено`);
  if (inv.expires_at) {
    const sent = c.invoiceExpiresAt ? Date.parse(c.invoiceExpiresAt) : NaN;
    if (!Number.isFinite(sent)) throw refuse("Срок действия, отправленный в create_invoice, не сохранён, проверить, что это тот же счёт, нельзя");
    if (Math.abs(Date.parse(inv.expires_at) - sent) > CLOCK_SKEW_MS) {
      throw refuse(`Счёт ${inv.id} действует до ${formatLocal(inv.expires_at, merchant.timezone)}, а запрошенный — до ${formatLocal(c.invoiceExpiresAt!, merchant.timezone)}: это другой счёт`);
    }
    return;
  }
  const pd = inv.payment_details;
  if (!pd || pd.status !== "succeeded") {
    throw refuse(`Счёт ${inv.id} в статусе ${inv.status} без срока действия и без оплаты: проверить, что это счёт этого запроса, нельзя. Если он отменён и других счетов нет — подтвердите «Счёт не создан»`);
  }
  let p: PaymentObject;
  try {
    p = await mcpGetPayment(merchant.id, c.promiseId, pd.id);
  } catch (e) {
    throw new ApiError(502, "MCP_STATUS_UNAVAILABLE", `get_payment не ответил по платежу ${pd.id} счёта ${inv.id}: ${errText(e)}. Ничего не меняем.`);
  }
  const paidAt = p.created_at ? Date.parse(p.created_at) : NaN;
  const requestedAt = c.invoiceRequestedAt ? Date.parse(c.invoiceRequestedAt) : NaN;
  if (!Number.isFinite(paidAt) || !Number.isFinite(requestedAt) || paidAt < requestedAt - CLOCK_SKEW_MS) {
    throw refuse(`Счёт ${inv.id} оплачен платежом ${p.id}${p.created_at ? ` от ${formatLocal(p.created_at, merchant.timezone)}` : ""} — раньше потерянного запроса create_invoice: это другой (прежний) счёт`);
  }
}

async function releaseLock(merchant: Merchant, c: RecoveryCase, actor: string): Promise<RecoveryCase> {
  if (c.state !== "ESCALATED" || !c.activeLock) throw new ApiError(409, "INVALID_STATE", "У кейса нет заблокированного счёта");
  let status: string | null = null;
  if (c.invoiceId) {
    const caps = await ensureDiscovery(merchant.id);
    if (!caps.canReadInvoice) throw invoiceUnavailable(caps);
    let inv: InvoiceObject;
    try {
      inv = await mcpGetInvoice(merchant.id, c.promiseId, c.invoiceId);
    } catch (e) {
      throw new ApiError(502, "MCP_STATUS_UNAVAILABLE", `get_invoice не ответил по счёту ${c.invoiceId}: ${errText(e)}. Блокировка сохранена.`);
    }
    const expiresAt = inv.expires_at ?? c.invoiceExpiresAt;
    const expired = Boolean(expiresAt) && Date.now() - Date.parse(expiresAt!) > CLOCK_SKEW_MS;
    if (inv.status === "pending" && !expired) {
      throw new ApiError(
        409,
        "INVOICE_STILL_PAYABLE",
        `Счёт ${inv.id} ещё можно оплатить (статус pending${inv.payment_details ? `, платёж ${inv.payment_details.status}` : ""}). Сначала отмените его в ЛК ЮKassa, затем снимите блокировку.`,
      );
    }
    status = inv.status;
  }
  const paid = status === "succeeded";
  const note = paid
    ? `счёт ${c.invoiceId} оплачен — сотрудник подтвердил, что деньги возвращены покупателю или заказ решён вручную`
    : c.invoiceId
      ? `get_invoice: счёт ${c.invoiceId} больше не оплачивается (${status})`
      : "счёта, привязанного к кейсу, нет — сотрудник проверил ЛК ЮKassa";
  if (!recoveryCases.update(merchant.id, c.id, "ESCALATED", { state: "INVOICE_FAILED", releaseLock: true, invoiceStatus: status ?? c.invoiceStatus, error: `Блокировка снята сотрудником: ${note}` })) {
    throw new ApiError(409, "CASE_CHANGED", "Кейс изменился — обновите страницу");
  }
  event(merchant, c, "lock_released", "HUMAN", `${actor} снял блокировку: ${note}. Новый счёт — только после нового одобрения сотрудником (план перепроверяется по текущим правилам магазина).`, { invoiceId: c.invoiceId, status });
  orderEvent(merchant, c.promiseId, "recovery_lock_released", "HUMAN", `Возврат продаж: блокировка повторного счёта снята сотрудником (${note})`);
  return reload(merchant, c.id);
}
