import "server-only";
import { ApiError } from "./context";
import { isUniqueViolation, nowIso, tx } from "./db";
import { experiments, payments, promises, timeline, type Merchant, type PaymentRecord, type PromiseRecord } from "./repo";
import { ensureDiscovery, mcpCreatePayment, mcpGetPayment, mcpListPayments, type PaymentObject, type ReceiptPayload } from "./mcp/yookassa";
import { McpCallError } from "./mcp/client";
import { rebuildIfChanged } from "./promise-service";
import { startMonitoring } from "./fulfillment";
import { amountValueToMinor, formatMoney, minorToAmountValue } from "@/lib/domain/money";
import { assertTransition } from "@/lib/domain/promise-state";

/**
 * Payment orchestration over YooKassa MCP.
 * Invariants:
 *  - at most one active attempt per Promise (UNIQUE active_lock), so double clicks never create two payments;
 *  - a lost response becomes OUTCOME_UNKNOWN and is reconciled, never retried blindly;
 *  - Promise becomes PAID only after get_payment returned status "succeeded" with the expected amount.
 */

const MIN_STATUS_INTERVAL_MS = 2000;

export function paymentDescription(merchant: Merchant, promise: PromiseRecord): string {
  const title = promise.terms.items.map((i) => i.title).join(", ");
  return `${promise.code} ${merchant.name}: ${title}`.slice(0, 128);
}

export function buildReceipt(merchant: Merchant, promise: PromiseRecord): ReceiptPayload | null {
  const r = merchant.config.receipt;
  if (!r.enabled) return null;
  const contact = promise.buyerContact;
  if (!contact || (!contact.email && !contact.phone)) throw new ApiError(400, "CONTACT_REQUIRED", "Для чека нужна почта или телефон покупателя");
  const items: ReceiptPayload["items"] = promise.terms.items.map((i) => ({
    description: i.title.slice(0, 128),
    amount: { value: minorToAmountValue(i.unitPriceMinor), currency: promise.currency },
    vat_code: r.vatCode,
    quantity: i.quantity,
    measure: "piece",
    payment_subject: r.paymentSubject,
    payment_mode: r.paymentMode,
  }));
  if (promise.terms.deliveryOption.priceMinor > 0) {
    items.push({
      description: `Доставка: ${promise.terms.deliveryOption.name}`.slice(0, 128),
      amount: { value: minorToAmountValue(promise.terms.deliveryOption.priceMinor), currency: promise.currency },
      vat_code: r.vatCode,
      quantity: 1,
      measure: "piece",
      payment_subject: "service",
      payment_mode: r.paymentMode,
    });
  }
  return {
    customer: contact.email ? { email: contact.email } : { phone: contact.phone! },
    items,
    internet: true,
    tax_system_code: r.taxSystemCode,
  };
}

function event(merchant: Merchant, promise: PromiseRecord, eventType: string, source: "LIVE_MCP" | "LIVE_APP" | "HUMAN", title: string, metadata?: Record<string, unknown>) {
  timeline.add({ merchantId: merchant.id, promiseId: promise.id, eventType, source, actor: source === "LIVE_MCP" ? "ЮKassa MCP" : source === "HUMAN" ? "Сотрудник" : "PROMISE.OS", title, metadata });
}

/** Does the provider's payment match what the buyer approved? */
function matchesTerms(p: PaymentObject, attempt: PaymentRecord): string | null {
  let providerMinor: number;
  try {
    providerMinor = amountValueToMinor(String(p.amount.value));
  } catch {
    return `сумма в ответе некорректна: ${p.amount.value}`;
  }
  if (providerMinor !== attempt.amountMinor) return `сумма ${formatMoney(providerMinor)} ≠ ${formatMoney(attempt.amountMinor)}`;
  if (p.amount.currency !== attempt.currency) return `валюта ${p.amount.currency} ≠ ${attempt.currency}`;
  if (p.description && p.description !== attempt.description) return "описание платежа не совпадает";
  return null;
}

class ReusedAttempt extends Error {}

export type StartPaymentResult = { payment: PaymentRecord; promise: PromiseRecord; reused: boolean };

export async function startPayment(merchant: Merchant, promiseId: string): Promise<StartPaymentResult> {
  let promise = promises.get(merchant.id, promiseId);
  if (!promise) throw new ApiError(404, "NOT_FOUND", "Promise не найден");

  // Idempotent behaviour for repeated clicks: return the active attempt.
  const existing = payments.activeForPromise(merchant.id, promise.id);
  if (existing) return { payment: existing, promise, reused: true };

  if (promise.status !== "APPROVED") throw new ApiError(409, "NOT_APPROVED", "Сначала подтвердите условия Promise");
  if (promise.approvedTermsHash !== promise.termsHash) throw new ApiError(409, "TERMS_CHANGED", "Условия изменились после согласия");
  if (promise.paymentMode !== "LIVE_MCP") throw new ApiError(409, "DEMO_ORDER", "Это демо-заказ без оплаты");

  // Re-validate price/stock right before money moves.
  const changed = rebuildIfChanged(merchant, promise);
  if (changed) throw new ApiError(409, "TERMS_CHANGED", "Цена или наличие изменились — нужно новое согласие");

  const caps = await ensureDiscovery(merchant.id);
  if (!caps.liveCheckout) {
    throw new ApiError(409, "LIVE_CHECKOUT_UNAVAILABLE", caps.message ?? caps.lastError ?? "MCP ЮKassa недоступен: create_payment/get_payment не обнаружены через tools/list", {
      status: caps.status,
      tools: caps.tools,
    });
  }

  const description = paymentDescription(merchant, promise);
  const receipt = buildReceipt(merchant, promise);

  // Reserve the attempt and move the Promise atomically. UNIQUE(active_lock) stops a parallel request.
  let attempt: PaymentRecord;
  try {
    attempt = tx(() => {
      const fresh = promises.get(merchant.id, promiseId)!;
      // A parallel click already reserved the attempt while we awaited discovery: surface it as a reuse.
      if (fresh.status === "PAYMENT_PENDING" && payments.activeForPromise(merchant.id, promiseId)) throw new ReusedAttempt();
      if (fresh.status !== "APPROVED") throw new ApiError(409, "INVALID_STATE", "Статус Promise уже изменился");
      assertTransition("APPROVED", "PAYMENT_PENDING");
      const reserved = payments.insertReserved({ merchantId: merchant.id, promiseId, amountMinor: fresh.amountMinor, currency: fresh.currency, description });
      promises.update(merchant.id, promiseId, "APPROVED", { status: "PAYMENT_PENDING" });
      return reserved;
    });
  } catch (e) {
    if (isUniqueViolation(e) || e instanceof ReusedAttempt) {
      const active = payments.activeForPromise(merchant.id, promiseId);
      if (active) return { payment: active, promise: promises.get(merchant.id, promiseId)!, reused: true };
    }
    throw e;
  }
  promise = promises.get(merchant.id, promiseId)!;
  event(merchant, promise, "payment_reserved", "LIVE_APP", `Попытка оплаты зарезервирована (${formatMoney(attempt.amountMinor)}), повторный create_payment заблокирован`);

  payments.update(merchant.id, attempt.id, { sentAt: nowIso() });
  try {
    const created = await mcpCreatePayment(merchant.id, promise.id, {
      amountValue: minorToAmountValue(attempt.amountMinor),
      currency: attempt.currency,
      description,
      receipt,
    });
    const mismatch = matchesTerms(created, attempt);
    if (mismatch) {
      payments.update(merchant.id, attempt.id, {
        externalPaymentId: created.id,
        providerStatus: created.status,
        attemptState: "MISMATCH",
        rawResponse: created,
        error: mismatch,
      });
      promises.update(merchant.id, promise.id, "PAYMENT_PENDING", { status: "AWAITING_HUMAN" });
      event(merchant, promise, "payment_mismatch", "LIVE_MCP", `create_payment вернул платёж ${created.id}, но ${mismatch}. Ссылка не показана, нужен сотрудник.`);
    } else {
      payments.update(merchant.id, attempt.id, {
        externalPaymentId: created.id,
        providerStatus: created.status,
        confirmationUrl: created.confirmation_url,
        attemptState: created.status === "canceled" ? "CANCELED" : "PENDING",
        rawResponse: created,
        error: null,
        ...(created.status === "canceled" ? { releaseLock: true } : {}),
      });
      event(merchant, promise, "payment_created", "LIVE_MCP", `create_payment: платёж ${created.id}, статус ${created.status}, ${created.amount.value} ${created.amount.currency}`, {
        paymentId: created.id,
        status: created.status,
        hasConfirmationUrl: Boolean(created.confirmation_url),
      });
      experiments.add({ merchantId: merchant.id, sessionId: promise.sessionId, mode: promise.mode, eventName: "payment_created" });
      if (created.status === "canceled") {
        // Provider cancelled immediately: the buyer may try again with a fresh attempt.
        promises.update(merchant.id, promise.id, "PAYMENT_PENDING", { status: "APPROVED" });
        event(merchant, promise, "payment_canceled", "LIVE_MCP", `ЮKassa сразу отменила платёж ${created.id} — можно попробовать оплатить снова`);
      }
    }
  } catch (e) {
    const err = e instanceof McpCallError ? e : new McpCallError("OUTCOME_UNKNOWN", String(e));
    if (err.kind === "OUTCOME_UNKNOWN") {
      payments.update(merchant.id, attempt.id, { attemptState: "OUTCOME_UNKNOWN", error: err.message, rawResponse: err.providerPayload ?? null });
      event(merchant, promise, "payment_outcome_unknown", "LIVE_APP", `Ответ create_payment потерян: ${err.message}. Повтор заблокирован, запускаем сверку.`);
      await reconcileUnknown(merchant, promise.id).catch(() => undefined);
    } else {
      payments.update(merchant.id, attempt.id, {
        attemptState: err.kind === "TOOL_ERROR" ? "REJECTED" : "NOT_SENT",
        releaseLock: true,
        error: err.message,
        rawResponse: err.providerPayload ?? null,
      });
      promises.update(merchant.id, promise.id, "PAYMENT_PENDING", { status: "APPROVED" });
      event(merchant, promise, "payment_failed", err.kind === "TOOL_ERROR" ? "LIVE_MCP" : "LIVE_APP", `Платёж не создан (${err.kind}): ${err.message}`, { kind: err.kind, provider: err.providerPayload ?? null });
      throw new ApiError(err.kind === "AUTH" ? 401 : 502, `MCP_${err.kind}`, `Платёж не создан: ${err.message}`, { provider: err.providerPayload ?? null });
    }
  }
  return { payment: payments.get(merchant.id, attempt.id)!, promise: promises.get(merchant.id, promise.id)!, reused: false };
}

/** Called by the buyer page (polling with backoff) and by staff. Only get_payment can mark PAID. */
export async function refreshPayment(merchant: Merchant, promiseId: string, opts: { force?: boolean } = {}): Promise<{ payment: PaymentRecord | null; promise: PromiseRecord }> {
  const promise = promises.get(merchant.id, promiseId);
  if (!promise) throw new ApiError(404, "NOT_FOUND", "Promise не найден");
  const attempt = payments.activeForPromise(merchant.id, promise.id);
  if (!attempt) return { payment: payments.listByPromise(merchant.id, promise.id)[0] ?? null, promise };

  if (attempt.attemptState === "OUTCOME_UNKNOWN") {
    await reconcileUnknown(merchant, promise.id);
    return { payment: payments.get(merchant.id, attempt.id), promise: promises.get(merchant.id, promise.id)! };
  }
  if (attempt.attemptState !== "PENDING" || !attempt.externalPaymentId) {
    return { payment: attempt, promise };
  }
  if (!opts.force && attempt.lastCheckedAt && Date.now() - Date.parse(attempt.lastCheckedAt) < MIN_STATUS_INTERVAL_MS) {
    return { payment: attempt, promise };
  }

  let p: PaymentObject;
  try {
    p = await mcpGetPayment(merchant.id, promise.id, attempt.externalPaymentId);
  } catch (e) {
    payments.update(merchant.id, attempt.id, { markChecked: true, error: e instanceof Error ? e.message : String(e) });
    throw new ApiError(502, "MCP_STATUS_UNAVAILABLE", `get_payment недоступен: ${e instanceof Error ? e.message : String(e)}. Статус не меняем.`);
  }
  const previous = attempt.providerStatus;
  payments.update(merchant.id, attempt.id, { providerStatus: p.status, markChecked: true, rawResponse: p, error: null, confirmationUrl: p.confirmation_url ?? attempt.confirmationUrl });
  if (previous !== p.status) {
    event(merchant, promise, "payment_status", "LIVE_MCP", `get_payment: статус ${p.status}`, { paymentId: p.id, status: p.status });
  }

  if (p.status === "succeeded") {
    const mismatch = matchesTerms(p, attempt);
    if (mismatch) {
      payments.update(merchant.id, attempt.id, { attemptState: "MISMATCH", error: mismatch });
      tx(() => {
        if (promises.update(merchant.id, promise.id, "PAYMENT_PENDING", { status: "AWAITING_HUMAN" })) {
          event(merchant, promise, "payment_mismatch", "LIVE_APP", `Платёж succeeded, но ${mismatch}. PAID не ставим — нужен сотрудник.`);
        }
      });
    } else {
      payments.update(merchant.id, attempt.id, { attemptState: "SUCCEEDED" });
      const moved = tx(() => {
        const ok = promises.update(merchant.id, promise.id, "PAYMENT_PENDING", { status: "PAID" });
        if (ok) event(merchant, promise, "paid", "LIVE_MCP", `Оплата подтверждена: get_payment.status = succeeded (${p.amount.value} ${p.amount.currency})`);
        return ok;
      });
      if (moved) {
        experiments.add({ merchantId: merchant.id, sessionId: promise.sessionId, mode: promise.mode, eventName: "payment_succeeded" });
        startMonitoring(merchant, promise.id, "PAID");
      }
    }
  } else if (p.status === "canceled") {
    payments.update(merchant.id, attempt.id, { attemptState: "CANCELED", releaseLock: true });
    tx(() => {
      if (promises.update(merchant.id, promise.id, "PAYMENT_PENDING", { status: "APPROVED" })) {
        event(merchant, promise, "payment_canceled", "LIVE_MCP", "Платёж отменён (canceled). Promise не оплачен; покупатель может создать новый платёж.");
      }
    });
  }
  return { payment: payments.get(merchant.id, attempt.id), promise: promises.get(merchant.id, promise.id)! };
}

/**
 * Reconcile a lost create_payment response via get_payments: match by the unique Promise code
 * in the description + exact amount within the time window. Ambiguity → staff.
 */
export async function reconcileUnknown(merchant: Merchant, promiseId: string): Promise<"ADOPTED" | "NOT_FOUND" | "AMBIGUOUS" | "UNAVAILABLE"> {
  const promise = promises.get(merchant.id, promiseId);
  const attempt = promise ? payments.activeForPromise(merchant.id, promiseId) : null;
  if (!promise || !attempt || attempt.attemptState !== "OUTCOME_UNKNOWN") return "NOT_FOUND";
  const caps = await ensureDiscovery(merchant.id);
  if (!caps.canListPayments) {
    event(merchant, promise, "reconcile_unavailable", "LIVE_APP", "Список платежей (get_payments) недоступен — сверку выполнит сотрудник");
    return "UNAVAILABLE";
  }
  const sent = Date.parse(attempt.sentAt ?? attempt.createdAt);
  let items: PaymentObject[] = [];
  try {
    const list = await mcpListPayments(merchant.id, {
      created_at_gte: new Date(sent - 2 * 60_000).toISOString(),
      created_at_lte: new Date(sent + 15 * 60_000).toISOString(),
      limit: 100,
    });
    items = list.items;
  } catch {
    return "UNAVAILABLE";
  }
  const matches = items.filter((p) => (p.description ?? "").includes(promise.code) && !matchesTerms(p, attempt));
  if (matches.length === 1) {
    const p = matches[0];
    payments.update(merchant.id, attempt.id, {
      externalPaymentId: p.id,
      providerStatus: p.status,
      confirmationUrl: p.confirmation_url,
      attemptState: "PENDING",
      rawResponse: p,
      error: null,
    });
    event(merchant, promise, "reconciled", "LIVE_MCP", `Сверка get_payments: найден ровно один платёж ${p.id} с кодом ${promise.code}`);
    return "ADOPTED";
  }
  if (matches.length > 1) {
    payments.update(merchant.id, attempt.id, { attemptState: "MANUAL_REVIEW", error: `Найдено ${matches.length} платежей с кодом ${promise.code}` });
    tx(() => {
      if (promises.update(merchant.id, promise.id, "PAYMENT_PENDING", { status: "AWAITING_HUMAN" })) {
        event(merchant, promise, "reconcile_ambiguous", "LIVE_APP", `Сверка неоднозначна (${matches.length} совпадений) — нужен сотрудник`);
      }
    });
    return "AMBIGUOUS";
  }
  event(merchant, promise, "reconcile_not_found", "LIVE_MCP", "Сверка: платёж с кодом Promise пока не найден. Повтор create_payment заблокирован до решения сотрудника.");
  return "NOT_FOUND";
}

/** Staff decision for an attempt stuck in OUTCOME_UNKNOWN / MANUAL_REVIEW / MISMATCH. */
export async function staffResolvePayment(
  merchant: Merchant,
  promiseId: string,
  decision: { type: "confirm_not_created" } | { type: "adopt"; externalPaymentId: string },
) {
  const promise = promises.get(merchant.id, promiseId);
  const attempt = promise ? payments.activeForPromise(merchant.id, promiseId) : null;
  if (!promise || !attempt) throw new ApiError(404, "NOT_FOUND", "Нет активной попытки оплаты");
  if (!["OUTCOME_UNKNOWN", "MANUAL_REVIEW", "MISMATCH"].includes(attempt.attemptState)) {
    throw new ApiError(409, "INVALID_STATE", "Попытка не требует ручного решения");
  }
  if (decision.type === "confirm_not_created") {
    payments.update(merchant.id, attempt.id, { attemptState: "NOT_SENT", releaseLock: true, error: "Сотрудник подтвердил: платёж в ЮKassa не создан" });
    const from = promise.status;
    if (from === "PAYMENT_PENDING" || from === "AWAITING_HUMAN") promises.update(merchant.id, promise.id, from, { status: "APPROVED" });
    event(merchant, promise, "staff_resolved", "HUMAN", "Сотрудник проверил ЛК ЮKassa: платёж не создан. Разрешена новая попытка.");
  } else {
    payments.update(merchant.id, attempt.id, { externalPaymentId: decision.externalPaymentId, attemptState: "PENDING", error: null });
    if (promise.status === "AWAITING_HUMAN") promises.update(merchant.id, promise.id, "AWAITING_HUMAN", { status: "PAYMENT_PENDING" });
    event(merchant, promise, "staff_resolved", "HUMAN", `Сотрудник сопоставил платёж ${decision.externalPaymentId}; статус проверим через get_payment`);
    await refreshPayment(merchant, promiseId, { force: true }).catch(() => undefined);
  }
  return { promise: promises.get(merchant.id, promiseId)!, payment: payments.get(merchant.id, attempt.id) };
}
