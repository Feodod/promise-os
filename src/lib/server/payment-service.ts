import "server-only";
import { ApiError } from "./context";
import { isUniqueViolation, nowIso, tx } from "./db";
import { env } from "./env";
import { experiments, payments, promises, recoveryCases, timeline, type Merchant, type PaymentRecord, type PromiseRecord } from "./repo";
import { ensureDiscovery, mcpCreatePayment, mcpGetPayment, mcpListPayments, type PaymentObject, type ReceiptPayload } from "./mcp/yookassa";
import { McpCallError } from "./mcp/client";
import { assertDeadlineAchievable, rebuildIfChanged } from "./promise-service";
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
/** A CREATING attempt without sentAt older than this was never sent (the process died before tools/call). */
const CREATING_UNSENT_STALE_MS = 60_000;
/** Extra time on top of the MCP timeouts before a sent CREATING attempt is treated as a lost response. */
const CREATING_SENT_MARGIN_MS = 30_000;
/** Clock skew allowed between us and YooKassa when matching payments by created_at during reconciliation. */
const RECONCILE_SKEW_MS = 30_000;
/** Status checks of an OUTCOME_UNKNOWN attempt run reconciliation (get_payments) at most this often. */
const RECONCILE_MIN_INTERVAL_MS = 10_000;
/** get_payments pages read per reconciliation (100 payments each); more pages left → the result is incomplete. */
const MAX_LIST_PAGES = 10;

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

/** Same as event(), but a repeated outcome (the latest event already has this type) is not logged again. */
function eventOnce(merchant: Merchant, promise: PromiseRecord, eventType: string, source: "LIVE_MCP" | "LIVE_APP", title: string) {
  if (timeline.forPromise(merchant.id, promise.id).at(-1)?.eventType === eventType) return;
  event(merchant, promise, eventType, source, title);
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

/**
 * A CREATING attempt normally lives only for the duration of one create_payment call.
 * UNSENT: no sentAt long after reservation → the request never left the app.
 * SENT:   sentAt older than connect + tools/call timeouts plus a margin → the response was lost.
 */
function staleCreating(attempt: PaymentRecord): "UNSENT" | "SENT" | null {
  if (attempt.attemptState !== "CREATING") return null;
  const now = Date.now();
  if (!attempt.sentAt) return now - Date.parse(attempt.createdAt) > CREATING_UNSENT_STALE_MS ? "UNSENT" : null;
  return now - Date.parse(attempt.sentAt) > 2 * env().MCP_CALL_TIMEOUT_MS + CREATING_SENT_MARGIN_MS ? "SENT" : null;
}

/** Recover an attempt stuck in CREATING (process died mid-call). Returns true if it changed anything. */
async function recoverStaleCreating(merchant: Merchant, promise: PromiseRecord, attempt: PaymentRecord): Promise<boolean> {
  const stale = staleCreating(attempt);
  if (!stale) return false;
  const changed = tx(() => {
    const cur = payments.get(merchant.id, attempt.id);
    if (!cur || cur.attemptState !== "CREATING" || !cur.activeLock) return false;
    if (stale === "UNSENT") {
      payments.update(merchant.id, attempt.id, { attemptState: "NOT_SENT", releaseLock: true, error: "Запрос create_payment не был отправлен (попытка зависла до отправки)" });
      const from = promises.get(merchant.id, promise.id)?.status;
      if (from === "PAYMENT_PENDING" || from === "AWAITING_HUMAN") promises.update(merchant.id, promise.id, from, { status: "APPROVED" });
    } else {
      payments.update(merchant.id, attempt.id, { attemptState: "OUTCOME_UNKNOWN", error: "Ответ create_payment не получен: попытка зависла после отправки" });
    }
    return true;
  });
  if (!changed) return false;
  if (stale === "UNSENT") {
    event(merchant, promise, "payment_not_sent", "LIVE_APP", "Попытка оплаты зависла до отправки create_payment — платёж не создавался. Блокировка снята, можно оплатить заново.");
  } else {
    event(merchant, promise, "payment_outcome_unknown", "LIVE_APP", "Попытка оплаты зависла после отправки create_payment: результат неизвестен. Повтор заблокирован, запускаем сверку.");
    await reconcileUnknown(merchant, promise.id).catch(() => undefined);
  }
  return true;
}

class ReusedAttempt extends Error {}

export type StartPaymentResult = { payment: PaymentRecord; promise: PromiseRecord; reused: boolean };

/**
 * A recovery invoice (sales-recovery module) for this order is being created, was sent or its outcome is unknown:
 * a second payment of the same order could charge the buyer twice, so the ordinary checkout is refused.
 */
function assertNoRecoveryInvoice(merchant: Merchant, promiseId: string): void {
  const held = recoveryCases.forPromise(merchant.id, promiseId).find((c) => c.activeLock);
  if (held) {
    throw new ApiError(409, "RECOVERY_INVOICE_ACTIVE", "По заказу уже выставлен повторный счёт (возврат продаж) — оплатите его по ссылке или дождитесь, пока он истечёт", {
      caseId: held.id,
      state: held.state,
    });
  }
}

export async function startPayment(merchant: Merchant, promiseId: string): Promise<StartPaymentResult> {
  let promise = promises.get(merchant.id, promiseId);
  if (!promise) throw new ApiError(404, "NOT_FOUND", "Promise не найден");

  // Idempotent behaviour for repeated clicks: return the active attempt.
  let existing = payments.activeForPromise(merchant.id, promise.id);
  // A stale CREATING attempt (crash mid-call) is recovered first: never sent → released, sent → reconciled.
  if (existing && (await recoverStaleCreating(merchant, promise, existing))) {
    promise = promises.get(merchant.id, promiseId)!;
    existing = payments.activeForPromise(merchant.id, promise.id);
  }
  if (existing) return { payment: existing, promise, reused: true };

  if (promise.status !== "APPROVED") throw new ApiError(409, "NOT_APPROVED", "Сначала подтвердите условия Promise");
  if (promise.approvedTermsHash !== promise.termsHash) throw new ApiError(409, "TERMS_CHANGED", "Условия изменились после согласия");
  if (promise.paymentMode !== "LIVE_MCP") throw new ApiError(409, "DEMO_ORDER", "Это демо-заказ без оплаты");
  assertNoRecoveryInvoice(merchant, promise.id);

  // Re-validate price/stock right before money moves.
  const changed = rebuildIfChanged(merchant, promise);
  if (changed) throw new ApiError(409, "TERMS_CHANGED", "Цена или наличие изменились — нужно новое согласие");
  // Never take money for a deadline that can no longer be met (time passed since the buyer agreed).
  assertDeadlineAchievable(merchant, promise);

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
      assertNoRecoveryInvoice(merchant, promiseId);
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
  const result = (): StartPaymentResult => ({ payment: payments.get(merchant.id, attempt.id)!, promise: promises.get(merchant.id, promise.id)!, reused: false });
  // create_payment is awaited: stale recovery or a staff decision may have resolved this attempt meanwhile.
  // Its answer is written only while the attempt is still the one in flight (CREATING and locked).
  const stillInFlight = () => {
    const cur = payments.get(merchant.id, attempt.id);
    return Boolean(cur && cur.attemptState === "CREATING" && cur.activeLock);
  };

  let created: PaymentObject;
  try {
    created = await mcpCreatePayment(merchant.id, promise.id, {
      amountValue: minorToAmountValue(attempt.amountMinor),
      currency: attempt.currency,
      description,
      receipt,
    });
  } catch (e) {
    const err = e instanceof McpCallError ? e : new McpCallError("OUTCOME_UNKNOWN", String(e));
    if (err.kind === "OUTCOME_UNKNOWN") {
      const marked = tx(() => {
        if (!stillInFlight()) return false;
        payments.update(merchant.id, attempt.id, { attemptState: "OUTCOME_UNKNOWN", error: err.message, rawResponse: err.providerPayload ?? null });
        return true;
      });
      if (!marked) {
        event(merchant, promise, "payment_answer_after_resolution", "LIVE_APP", `create_payment завершился без ответа (${err.message}) уже после решения по попытке — её состояние не меняем`);
        return result();
      }
      event(merchant, promise, "payment_outcome_unknown", "LIVE_APP", `Ответ create_payment потерян: ${err.message}. Повтор заблокирован, запускаем сверку.`);
      await reconcileUnknown(merchant, promise.id).catch(() => undefined);
      return result();
    }
    const released = tx(() => {
      if (!stillInFlight()) return false;
      payments.update(merchant.id, attempt.id, {
        attemptState: err.kind === "TOOL_ERROR" ? "REJECTED" : "NOT_SENT",
        releaseLock: true,
        error: err.message,
        rawResponse: err.providerPayload ?? null,
      });
      promises.update(merchant.id, promise.id, "PAYMENT_PENDING", { status: "APPROVED" });
      return true;
    });
    if (!released) {
      event(merchant, promise, "payment_answer_after_resolution", "LIVE_APP", `create_payment отклонён (${err.kind}: ${err.message}) уже после решения по попытке — её состояние не меняем`);
      return result();
    }
    event(merchant, promise, "payment_failed", err.kind === "TOOL_ERROR" ? "LIVE_MCP" : "LIVE_APP", `Платёж не создан (${err.kind}): ${err.message}`, { kind: err.kind, provider: err.providerPayload ?? null });
    throw new ApiError(err.kind === "AUTH" ? 401 : 502, `MCP_${err.kind}`, `Платёж не создан: ${err.message}`, { provider: err.providerPayload ?? null });
  }

  const mismatch = matchesTerms(created, attempt);
  const applied = tx(() => {
    if (!stillInFlight()) return false;
    if (mismatch) {
      payments.update(merchant.id, attempt.id, {
        externalPaymentId: created.id,
        providerStatus: created.status,
        attemptState: "MISMATCH",
        rawResponse: created,
        error: mismatch,
      });
      promises.update(merchant.id, promise.id, "PAYMENT_PENDING", { status: "AWAITING_HUMAN" });
      return true;
    }
    payments.update(merchant.id, attempt.id, {
      externalPaymentId: created.id,
      providerStatus: created.status,
      confirmationUrl: created.confirmation_url,
      attemptState: created.status === "canceled" ? "CANCELED" : "PENDING",
      rawResponse: created,
      error: null,
      ...(created.status === "canceled" ? { releaseLock: true } : {}),
    });
    // Provider cancelled immediately: the buyer may try again with a fresh attempt.
    if (created.status === "canceled") promises.update(merchant.id, promise.id, "PAYMENT_PENDING", { status: "APPROVED" });
    return true;
  });
  if (!applied) {
    event(
      merchant,
      promise,
      "payment_answer_after_resolution",
      "LIVE_MCP",
      `create_payment ответил уже после решения по попытке: в ЮKassa есть платёж ${created.id} (статус ${created.status}, ${created.amount.value} ${created.amount.currency}). Попытка не изменена — сопоставьте платёж или отмените / верните его в ЛК ЮKassa.`,
      { paymentId: created.id, status: created.status },
    );
    return result();
  }
  if (mismatch) {
    event(merchant, promise, "payment_mismatch", "LIVE_MCP", `create_payment вернул платёж ${created.id}, но ${mismatch}. Ссылка не показана, нужен сотрудник.`);
    return result();
  }
  event(merchant, promise, "payment_created", "LIVE_MCP", `create_payment: платёж ${created.id}, статус ${created.status}, ${created.amount.value} ${created.amount.currency}`, {
    paymentId: created.id,
    status: created.status,
    hasConfirmationUrl: Boolean(created.confirmation_url),
  });
  experiments.add({ merchantId: merchant.id, sessionId: promise.sessionId, mode: promise.mode, eventName: "payment_created" });
  if (created.status === "canceled") {
    event(merchant, promise, "payment_canceled", "LIVE_MCP", `ЮKassa сразу отменила платёж ${created.id} — можно попробовать оплатить снова`);
  }
  return result();
}

/** Called by the buyer page (polling with backoff) and by staff. Only get_payment can mark PAID. */
export async function refreshPayment(merchant: Merchant, promiseId: string, opts: { force?: boolean } = {}): Promise<{ payment: PaymentRecord | null; promise: PromiseRecord }> {
  const promise = promises.get(merchant.id, promiseId);
  if (!promise) throw new ApiError(404, "NOT_FOUND", "Promise не найден");
  const attempt = payments.activeForPromise(merchant.id, promise.id);
  if (!attempt) return { payment: payments.listByPromise(merchant.id, promise.id)[0] ?? null, promise };

  if (attempt.attemptState === "CREATING") {
    // Normally create_payment is still in flight; a stale one is recovered (released or reconciled).
    if (await recoverStaleCreating(merchant, promise, attempt)) {
      return { payment: payments.get(merchant.id, attempt.id), promise: promises.get(merchant.id, promise.id)! };
    }
    return { payment: attempt, promise };
  }
  if (attempt.attemptState === "OUTCOME_UNKNOWN") {
    // Every reconciliation calls get_payments: limit how often status checks (force included) can trigger it.
    const recent = attempt.lastCheckedAt && Date.now() - Date.parse(attempt.lastCheckedAt) < RECONCILE_MIN_INTERVAL_MS;
    if (!recent) {
      payments.update(merchant.id, attempt.id, { markChecked: true });
      await reconcileUnknown(merchant, promise.id);
    }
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
  // Terms are checked for every live status: a payment that differs from the approved terms never
  // exposes its confirmation link (a canceled one cannot be paid, so it is simply released below).
  const mismatch = p.status === "canceled" ? null : matchesTerms(p, attempt);
  payments.update(merchant.id, attempt.id, {
    providerStatus: p.status,
    markChecked: true,
    rawResponse: p,
    error: null,
    confirmationUrl: mismatch ? null : p.confirmation_url ?? attempt.confirmationUrl,
  });
  if (previous !== p.status) {
    event(merchant, promise, "payment_status", "LIVE_MCP", `get_payment: статус ${p.status}`, { paymentId: p.id, status: p.status });
  }

  if (mismatch) {
    payments.update(merchant.id, attempt.id, { attemptState: "MISMATCH", error: mismatch });
    tx(() => {
      if (promises.update(merchant.id, promise.id, "PAYMENT_PENDING", { status: "AWAITING_HUMAN" })) {
        const what = p.status === "succeeded" ? "PAID не ставим" : "ссылка на оплату скрыта";
        event(merchant, promise, "payment_mismatch", "LIVE_APP", `Платёж ${p.status}, но ${mismatch}. ${what} — нужен сотрудник.`);
      }
    });
  } else if (p.status === "succeeded") {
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
/**
 * Provider payments this attempt could have created, from get_payments (following next_cursor up to MAX_LIST_PAGES):
 * `related` carry the Promise code, are not older than the request (minus clock skew) and are not recorded on another
 * attempt; `matches` are the related ones that also match the terms. `complete` is false when pages were left unread.
 * Throws when get_payments fails.
 */
async function providerCandidates(merchant: Merchant, promise: PromiseRecord, attempt: PaymentRecord): Promise<{ related: PaymentObject[]; matches: PaymentObject[]; complete: boolean }> {
  const sent = Date.parse(attempt.sentAt ?? attempt.createdAt);
  const windowStart = sent - RECONCILE_SKEW_MS;
  const items: PaymentObject[] = [];
  let cursor: string | undefined;
  let complete = false;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const list = await mcpListPayments(merchant.id, {
      created_at_gte: new Date(windowStart).toISOString(),
      created_at_lte: new Date(sent + 15 * 60_000).toISOString(),
      limit: 100,
      cursor,
    });
    items.push(...list.items);
    if (!list.next_cursor) {
      complete = true;
      break;
    }
    cursor = list.next_cursor;
  }
  const related = items.filter(
    (p) =>
      (p.description ?? "").includes(promise.code) &&
      !(p.created_at && Date.parse(p.created_at) < windowStart) &&
      !payments.isExternalIdTaken(p.id, attempt.id),
  );
  return { related, matches: related.filter((p) => !matchesTerms(p, attempt)), complete };
}

export type ReconcileOutcome = "ADOPTED" | "NOT_FOUND" | "AMBIGUOUS" | "UNAVAILABLE" | "INCOMPLETE";

export async function reconcileUnknown(merchant: Merchant, promiseId: string): Promise<ReconcileOutcome> {
  const promise = promises.get(merchant.id, promiseId);
  const attempt = promise ? payments.activeForPromise(merchant.id, promiseId) : null;
  if (!promise || !attempt || attempt.attemptState !== "OUTCOME_UNKNOWN") return "NOT_FOUND";
  const caps = await ensureDiscovery(merchant.id);
  if (!caps.canListPayments) {
    eventOnce(merchant, promise, "reconcile_unavailable", "LIVE_APP", "Список платежей (get_payments) недоступен — сверку выполнит сотрудник");
    return "UNAVAILABLE";
  }
  let found: Awaited<ReturnType<typeof providerCandidates>>;
  try {
    found = await providerCandidates(merchant, promise, attempt);
  } catch (e) {
    eventOnce(merchant, promise, "reconcile_unavailable", "LIVE_APP", `get_payments не ответил (${e instanceof Error ? e.message : String(e)}) — сверка повторится позже`);
    return "UNAVAILABLE";
  }
  const { matches, complete } = found;
  if (!complete && matches.length <= 1) {
    // A truncated list proves nothing: a lone match may have twins on unread pages, no match is not "not found".
    eventOnce(
      merchant,
      promise,
      "reconcile_incomplete",
      "LIVE_APP",
      `Сверка неполная: get_payments вернул больше ${MAX_LIST_PAGES * 100} платежей за окно сверки. Найдите платёж с кодом ${promise.code} в ЛК ЮKassa и сопоставьте его по ID. Повтор create_payment заблокирован.`,
    );
    return "INCOMPLETE";
  }
  // get_payments was awaited: staff may have resolved the attempt meanwhile. Write only if it is still unknown.
  const stillUnknown = () => {
    const cur = payments.get(merchant.id, attempt.id);
    return Boolean(cur && cur.attemptState === "OUTCOME_UNKNOWN" && cur.activeLock && !cur.externalPaymentId);
  };
  if (matches.length === 1) {
    const p = matches[0];
    const adopted = tx(() => {
      if (!stillUnknown() || payments.isExternalIdTaken(p.id, attempt.id)) return false;
      payments.update(merchant.id, attempt.id, {
        externalPaymentId: p.id,
        providerStatus: p.status,
        confirmationUrl: p.confirmation_url,
        attemptState: "PENDING",
        rawResponse: p,
        error: null,
      });
      return true;
    });
    if (!adopted) {
      event(merchant, promise, "reconcile_skipped", "LIVE_APP", `Сверка нашла платёж ${p.id}, но попытка уже изменилась (решение сотрудника или другая сверка) — платёж не привязан, проверьте его в ЛК ЮKassa`, { paymentId: p.id });
      return "NOT_FOUND";
    }
    event(merchant, promise, "reconciled", "LIVE_MCP", `Сверка get_payments: найден ровно один платёж ${p.id} с кодом ${promise.code}`);
    return "ADOPTED";
  }
  if (matches.length > 1) {
    // The candidates are kept: these provider payments exist, so the lock stays until staff adopt one of them.
    const ids = matches.map((p) => p.id);
    const marked = tx(() => {
      if (!stillUnknown()) return false;
      payments.update(merchant.id, attempt.id, {
        attemptState: "MANUAL_REVIEW",
        rawResponse: { reconcileCandidates: matches },
        error: `Найдено ${matches.length} платежей с кодом ${promise.code}: ${ids.join(", ")}. Сопоставьте один из них.`,
      });
      if (promises.update(merchant.id, promise.id, "PAYMENT_PENDING", { status: "AWAITING_HUMAN" })) {
        event(merchant, promise, "reconcile_ambiguous", "LIVE_APP", `Сверка неоднозначна (${matches.length} совпадений: ${ids.join(", ")}) — нужен сотрудник`);
      }
      return true;
    });
    return marked ? "AMBIGUOUS" : "NOT_FOUND";
  }
  eventOnce(merchant, promise, "reconcile_not_found", "LIVE_MCP", "Сверка: платёж с кодом Promise пока не найден. Повтор create_payment заблокирован до решения сотрудника.");
  return "NOT_FOUND";
}

export type StaffPaymentDecision = { type: "confirm_not_created" } | { type: "adopt"; externalPaymentId: string } | { type: "cancel_mismatch" };

/**
 * Staff decision for an attempt stuck in OUTCOME_UNKNOWN / MANUAL_REVIEW / MISMATCH (or a stale CREATING).
 *  - confirm_not_created: only for OUTCOME_UNKNOWN without any known provider payment, and only after get_payments
 *    found none either (see assertNoProviderPayment); releases the lock.
 *  - adopt: links a provider payment after get_payment confirmed it belongs to this Promise and matches the terms.
 *  - cancel_mismatch: the Promise is cancelled (terminal, so no new create_payment ever), the attempt stays
 *    MISMATCH, and staff are told to refund / cancel the provider payment in the YooKassa dashboard.
 */
export async function staffResolvePayment(merchant: Merchant, promiseId: string, decision: StaffPaymentDecision) {
  let promise = promises.get(merchant.id, promiseId);
  let attempt = promise ? payments.activeForPromise(merchant.id, promiseId) : null;
  if (!promise || !attempt) throw new ApiError(404, "NOT_FOUND", "Нет активной попытки оплаты");

  if (attempt.attemptState === "CREATING") {
    const stuckId = attempt.id;
    if (!(await recoverStaleCreating(merchant, promise, attempt))) {
      throw new ApiError(409, "INVALID_STATE", "Платёж ещё создаётся — дождитесь ответа ЮKassa и обновите страницу");
    }
    promise = promises.get(merchant.id, promiseId)!;
    attempt = payments.activeForPromise(merchant.id, promiseId);
    if (!attempt) {
      // The request never left the app: the attempt is already closed and the Promise is back to APPROVED.
      if (decision.type === "confirm_not_created") return { promise, payment: payments.get(merchant.id, stuckId) };
      throw new ApiError(409, "INVALID_STATE", "Запрос create_payment не отправлялся — попытка закрыта, покупатель может оплатить заново");
    }
  }
  if (!["OUTCOME_UNKNOWN", "MANUAL_REVIEW", "MISMATCH"].includes(attempt.attemptState)) {
    throw new ApiError(409, "INVALID_STATE", "Попытка не требует ручного решения");
  }
  const from = promise.status;
  if (from !== "PAYMENT_PENDING" && from !== "AWAITING_HUMAN") {
    throw new ApiError(409, "INVALID_STATE", "Promise уже не ожидает решения по оплате");
  }

  if (decision.type === "confirm_not_created") {
    // Only a lost response with no provider payment known: MISMATCH has one, MANUAL_REVIEW found several.
    if (attempt.attemptState !== "OUTCOME_UNKNOWN" || attempt.externalPaymentId || attempt.providerStatus) {
      throw new ApiError(
        409,
        "PAYMENT_EXISTS",
        attempt.attemptState === "MISMATCH"
          ? `Платёж ${attempt.externalPaymentId ?? ""} в ЮKassa существует, но не совпадает с условиями. «Платёж не создан» недоступно: отмените Promise и при списании оформите возврат в ЛК ЮKassa.`
          : attempt.attemptState === "MANUAL_REVIEW"
            ? `Сверка нашла в ЮKassa несколько платежей этого Promise — «Платёж не создан» недоступно. ${attempt.error ?? ""}`.trim()
            : `Платёж ${attempt.externalPaymentId ?? ""} в ЮKassa уже существует — «Платёж не создан» недоступно.`,
      );
    }
    const sentAgo = Date.now() - Date.parse(attempt.sentAt ?? attempt.createdAt);
    if (sentAgo < env().RECONCILE_SETTLE_MS) {
      const waitSec = Math.ceil((env().RECONCILE_SETTLE_MS - sentAgo) / 1000);
      throw new ApiError(409, "TOO_EARLY", `ЮKassa может ещё обрабатывать запрос create_payment. Повторите сверку через ${waitSec} с, прежде чем подтверждать, что платёж не создан.`);
    }
    await assertNoProviderPayment(merchant, promise, attempt);
    // get_payments was awaited: reconciliation may have linked a payment meanwhile. Release only an unchanged attempt.
    const released = tx(() => {
      const cur = payments.get(merchant.id, attempt.id);
      if (!cur || cur.attemptState !== "OUTCOME_UNKNOWN" || !cur.activeLock || cur.externalPaymentId) return false;
      payments.update(merchant.id, attempt.id, { attemptState: "NOT_SENT", releaseLock: true, error: "Сотрудник подтвердил: платёж в ЮKassa не создан" });
      promises.update(merchant.id, promise.id, from, { status: "APPROVED" });
      return true;
    });
    if (!released) throw new ApiError(409, "INVALID_STATE", "Попытка оплаты изменилась во время проверки в ЮKassa — обновите страницу и проверьте снова");
    event(merchant, promise, "staff_resolved", "HUMAN", "Сотрудник проверил ЛК ЮKassa: платёж не создан. Разрешена новая попытка.");
  } else if (decision.type === "cancel_mismatch") {
    if (attempt.attemptState !== "MISMATCH") {
      throw new ApiError(409, "INVALID_STATE", "Отмена из-за расхождения доступна только для платежа, не совпавшего с условиями");
    }
    assertTransition(from, "CANCELLED");
    const cancelled = tx(() => {
      if (!promises.update(merchant.id, promise.id, from, { status: "CANCELLED" })) return false;
      // The attempt keeps MISMATCH for the record. The lock is released so the staff panel no longer offers
      // a decision; CANCELLED is terminal and startPayment requires APPROVED, so no new create_payment can start.
      payments.update(merchant.id, attempt.id, {
        releaseLock: true,
        error: `${attempt.error ?? "Платёж не совпадает с условиями"}. Promise отменён сотрудником.`,
      });
      return true;
    });
    if (!cancelled) throw new ApiError(409, "INVALID_STATE", "Статус Promise уже изменился");
    const paymentRef = attempt.externalPaymentId ? `платёж ${attempt.externalPaymentId}` : "платёж";
    const charged = attempt.providerStatus === "succeeded" || attempt.providerStatus === "waiting_for_capture";
    event(
      merchant,
      promise,
      "payment_mismatch_cancelled",
      "HUMAN",
      `Сотрудник отменил Promise: ${paymentRef} не совпадает с условиями (${attempt.error ?? "расхождение"}). Повторная оплата заблокирована. ${
        charged ? "Деньги списаны или заблокированы — оформите возврат" : "Если деньги были списаны, оформите возврат"
      } в личном кабинете ЮKassa.`,
      { paymentId: attempt.externalPaymentId, providerStatus: attempt.providerStatus },
    );
  } else {
    await staffAdoptPayment(merchant, promise, attempt, decision.externalPaymentId.trim());
  }
  return { promise: promises.get(merchant.id, promiseId)!, payment: payments.get(merchant.id, attempt.id) };
}

/**
 * Before staff may declare "not created", ask YooKassa again via get_payments. Any payment with this Promise's code
 * (matching the terms or not) blocks it. The check is skipped only when a successful tools/list confirmed that
 * get_payments is absent; if MCP is unreachable, needs re-auth or is not configured, nothing is known, so it is refused.
 */
async function assertNoProviderPayment(merchant: Merchant, promise: PromiseRecord, attempt: PaymentRecord) {
  const unavailable = (why: string) =>
    new ApiError(503, "MCP_UNAVAILABLE", `MCP ЮKassa недоступен (${why}) — проверить, создан ли платёж, нельзя. Повторите позже или проверьте подключение.`);
  const caps = await ensureDiscovery(merchant.id);
  if (!caps.canListPayments) {
    if (caps.configured && (caps.status === "HEALTHY" || caps.status === "MISSING_TOOLS")) return;
    throw unavailable(caps.message ?? caps.lastError ?? caps.status);
  }
  let found: Awaited<ReturnType<typeof providerCandidates>>;
  try {
    found = await providerCandidates(merchant, promise, attempt);
  } catch (e) {
    throw unavailable(`get_payments: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (found.related.length > 0) {
    const ids = found.related.map((p) => p.id).join(", ");
    throw new ApiError(409, "PAYMENT_EXISTS", `В ЮKassa найден платёж с кодом ${promise.code}: ${ids}. «Платёж не создан» недоступно — сопоставьте платёж по ID или отмените / верните его в ЛК ЮKassa.`);
  }
  if (!found.complete) {
    throw new ApiError(409, "RECONCILE_INCOMPLETE", `Список get_payments длиннее ${MAX_LIST_PAGES * 100} платежей — проверьте платёж с кодом ${promise.code} в ЛК ЮKassa и при наличии сопоставьте его по ID`);
  }
}

/** adopt: verify the payment with get_payment BEFORE anything (link, status) is stored or shown. */
async function staffAdoptPayment(merchant: Merchant, promise: PromiseRecord, attempt: PaymentRecord, externalPaymentId: string) {
  if (attempt.externalPaymentId && attempt.externalPaymentId !== externalPaymentId) {
    throw new ApiError(409, "PAYMENT_EXISTS", `У попытки уже есть платёж ${attempt.externalPaymentId} — другой платёж сопоставить нельзя`);
  }
  if (payments.isExternalIdTaken(externalPaymentId, attempt.id)) {
    throw new ApiError(409, "PAYMENT_ID_TAKEN", `Платёж ${externalPaymentId} уже привязан к другой попытке оплаты`);
  }
  let p: PaymentObject;
  try {
    p = await mcpGetPayment(merchant.id, promise.id, externalPaymentId);
  } catch (e) {
    throw new ApiError(502, "MCP_STATUS_UNAVAILABLE", `get_payment не подтвердил платёж ${externalPaymentId}: ${e instanceof Error ? e.message : String(e)}. Ничего не меняем.`);
  }
  if (p.id !== externalPaymentId || !(p.description ?? "").includes(promise.code)) {
    throw new ApiError(409, "FOREIGN_PAYMENT", `В описании платежа ${externalPaymentId} нет кода ${promise.code} — это не платёж этого Promise, сопоставление отклонено`);
  }
  // get_payment was awaited: the buyer's polling may have reconciled the attempt meanwhile, or another
  // staff member may have linked this id elsewhere. Re-check inside the write transaction.
  const assertUnchanged = () => {
    const cur = payments.get(merchant.id, attempt.id);
    if (!cur || cur.attemptState !== attempt.attemptState || cur.externalPaymentId !== attempt.externalPaymentId || cur.activeLock !== attempt.activeLock) {
      throw new ApiError(409, "INVALID_STATE", "Попытка оплаты изменилась во время проверки платежа — обновите страницу и проверьте снова");
    }
    if (payments.isExternalIdTaken(p.id, attempt.id)) {
      throw new ApiError(409, "PAYMENT_ID_TAKEN", `Платёж ${p.id} уже привязан к другой попытке оплаты`);
    }
    return promises.get(merchant.id, promise.id)!.status;
  };
  const mismatch = matchesTerms(p, attempt);
  if (mismatch) {
    tx(() => {
      const status = assertUnchanged();
      payments.update(merchant.id, attempt.id, {
        externalPaymentId: p.id,
        providerStatus: p.status,
        confirmationUrl: null,
        attemptState: "MISMATCH",
        rawResponse: p,
        error: mismatch,
      });
      if (status === "PAYMENT_PENDING") promises.update(merchant.id, promise.id, "PAYMENT_PENDING", { status: "AWAITING_HUMAN" });
    });
    event(merchant, promise, "payment_mismatch", "LIVE_MCP", `Сотрудник указал платёж ${p.id}, но get_payment: ${mismatch}. Ссылка на оплату не показана.`);
    throw new ApiError(409, "PAYMENT_MISMATCH", `Платёж ${p.id} не совпадает с условиями: ${mismatch}. Ссылка покупателю не показана.`);
  }
  tx(() => {
    const status = assertUnchanged();
    payments.update(merchant.id, attempt.id, {
      externalPaymentId: p.id,
      providerStatus: p.status,
      confirmationUrl: p.confirmation_url,
      attemptState: "PENDING",
      rawResponse: p,
      error: null,
    });
    if (status === "AWAITING_HUMAN") promises.update(merchant.id, promise.id, "AWAITING_HUMAN", { status: "PAYMENT_PENDING" });
  });
  event(merchant, promise, "staff_resolved", "HUMAN", `Сотрудник сопоставил платёж ${p.id}: get_payment подтвердил сумму ${p.amount.value} ${p.amount.currency}, статус ${p.status}`);
  // succeeded → PAID / canceled → released, through the same get_payment path as the buyer page.
  await refreshPayment(merchant, promise.id, { force: true }).catch(() => undefined);
}
