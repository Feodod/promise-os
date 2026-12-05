import "server-only";
import { ApiError } from "./context";
import { isUniqueViolation, tx } from "./db";
import { agentActions, payments, promises, refunds, timeline, type Merchant, type RefundRecord } from "./repo";
import { ensureDiscovery, mcpCreateRefund, mcpListRefunds, type Capabilities, type ReceiptPayload, type RefundObject } from "./mcp/yookassa";
import { McpCallError } from "./mcp/client";
import { env } from "./env";
import { amountValueToMinor, formatMoney, minorToAmountValue } from "@/lib/domain/money";
import { priceLines, type OrderLine } from "@/lib/domain/sales-recovery";

/**
 * Refunds are a risky financial operation: the agent never performs them on its own.
 * Buyer/agent can only *request*; a staff member approves; then create_refund is called through MCP
 * — and only if the connected MCP server actually lists create_refund (hackathon server does, the
 * public server does not). Otherwise the UI shows manual instructions for the YooKassa dashboard.
 */

function ev(merchant: Merchant, promiseId: string, eventType: string, source: "LIVE_MCP" | "LIVE_APP" | "HUMAN", title: string) {
  timeline.add({ merchantId: merchant.id, promiseId, eventType, source, actor: source === "HUMAN" ? "Сотрудник" : source === "LIVE_MCP" ? "ЮKassa MCP" : "PROMISE.OS", title });
}

/** Refund states that consume the paid amount: pending ones reserve it, MANUAL / CREATED / SUCCEEDED have spent it. */
const COUNTED_STATES: readonly RefundRecord["state"][] = ["REQUESTED", "APPROVED_SENDING", "OUTCOME_UNKNOWN", "MANUAL", "CREATED", "SUCCEEDED"];

const IN_PROGRESS_MESSAGE = "По этому платежу уже есть возврат в обработке — дождитесь решения сотрудника или сверки";

export function refundableMinor(
  merchant: Merchant,
  promiseId: string,
): { paymentId: string | null; externalPaymentId: string | null; paidMinor: number; refundedMinor: number; availableMinor: number; inProgress: boolean } {
  const paid = payments.listByPromise(merchant.id, promiseId).find((p) => p.attemptState === "SUCCEEDED");
  if (!paid) return { paymentId: null, externalPaymentId: null, paidMinor: 0, refundedMinor: 0, availableMinor: 0, inProgress: false };
  const list = refunds.listByPromise(merchant.id, promiseId);
  const refundedMinor = list.filter((r) => COUNTED_STATES.includes(r.state)).reduce((s, r) => s + r.amountMinor, 0);
  // A refund holding the payment lock (REQUESTED / APPROVED_SENDING / OUTCOME_UNKNOWN) blocks any new request,
  // so nothing is offered until it is decided or reconciled.
  const inProgress = list.some((r) => r.paymentId === paid.id && r.activeLock !== null);
  const availableMinor = inProgress ? 0 : Math.max(0, paid.amountMinor - refundedMinor);
  return { paymentId: paid.id, externalPaymentId: paid.externalPaymentId, paidMinor: paid.amountMinor, refundedMinor, availableMinor, inProgress };
}

export function requestRefund(merchant: Merchant, promiseId: string, amountMinor: number, reason: string, requestedBy: "Покупатель" | "Сотрудник"): RefundRecord {
  const p = promises.get(merchant.id, promiseId);
  if (!p) throw new ApiError(404, "NOT_FOUND", "Promise не найден");
  const r = refundableMinor(merchant, promiseId);
  if (!r.paymentId) throw new ApiError(409, "NOT_PAID", "Возврат возможен только для подтверждённой оплаты (succeeded)");
  const validAmount = Number.isSafeInteger(amountMinor) && amountMinor > 0;
  const remainingMinor = Math.max(0, r.paidMinor - r.refundedMinor);
  if (validAmount && amountMinor > remainingMinor) throw new ApiError(409, "OVER_REFUND", `Доступно к возврату ${formatMoney(remainingMinor)}`);
  if (r.inProgress) throw new ApiError(409, "REFUND_IN_PROGRESS", IN_PROGRESS_MESSAGE);
  if (!validAmount) throw new ApiError(400, "BAD_AMOUNT", "Некорректная сумма возврата");
  try {
    return tx(() => {
      const refund = refunds.insert({ merchantId: merchant.id, promiseId, paymentId: r.paymentId!, amountMinor, reason: reason.slice(0, 250), requestedBy });
      agentActions.add({
        merchantId: merchant.id,
        promiseId,
        actionType: "refund",
        proposal: { refundId: refund.id, amountMinor, reason },
        policyVerdict: { decision: "REQUIRE_HUMAN", summary: "Возврат — рискованная финансовая операция: всегда подтверждает сотрудник", checks: [] },
        decision: "REQUIRE_HUMAN",
        approvalRequired: true,
        status: "AWAITING_HUMAN",
      });
      ev(merchant, promiseId, "refund_requested", requestedBy === "Покупатель" ? "HUMAN" : "LIVE_APP", `${requestedBy} запросил возврат ${formatMoney(amountMinor)} — ждёт решения сотрудника`);
      return refund;
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new ApiError(409, "REFUND_IN_PROGRESS", IN_PROGRESS_MESSAGE);
    throw e;
  }
}

/**
 * Receipt of the refund. A full refund (the whole paid amount) repeats the order lines; when the payment was smaller
 * than the order (a discounted recovery invoice) the lines are discounted the same way the invoice was (priceLines),
 * so the items add up to the refunded amount. A partial refund is one line.
 */
function refundReceipt(merchant: Merchant, promiseId: string, amountMinor: number, paidMinor: number): ReceiptPayload | null {
  const cfg = merchant.config.receipt;
  if (!cfg.enabled) return null;
  const p = promises.get(merchant.id, promiseId)!;
  const contact = p.buyerContact;
  if (!contact || (!contact.email && !contact.phone)) throw new ApiError(400, "CONTACT_REQUIRED", "Нет контакта покупателя для чека возврата");
  const lines: OrderLine[] = [
    ...p.terms.items.map((i) => ({ description: i.title.slice(0, 128), unitMinor: i.unitPriceMinor, quantity: i.quantity, subject: cfg.paymentSubject })),
    ...(p.terms.deliveryOption.priceMinor > 0 ? [{ description: `Доставка: ${p.terms.deliveryOption.name}`.slice(0, 128), unitMinor: p.terms.deliveryOption.priceMinor, quantity: 1, subject: "service" }] : []),
  ];
  const orderTotal = lines.reduce((s, l) => s + l.unitMinor * l.quantity, 0);
  const full = amountMinor === paidMinor && paidMinor <= orderTotal;
  const items: ReceiptPayload["items"] = full
    ? priceLines(lines, paidMinor).map((l) => ({
        description: l.description,
        amount: { value: minorToAmountValue(l.finalUnitMinor), currency: p.currency },
        vat_code: cfg.vatCode,
        quantity: l.quantity,
        measure: "piece" as const,
        payment_subject: l.subject,
        payment_mode: cfg.paymentMode,
      }))
    : [{ description: `Частичный возврат: ${p.terms.items[0]?.title ?? "заказ"}`.slice(0, 128), amount: { value: minorToAmountValue(amountMinor), currency: p.currency }, vat_code: cfg.vatCode, quantity: 1, measure: "piece", payment_subject: cfg.paymentSubject, payment_mode: cfg.paymentMode }];
  return { customer: contact.email ? { email: contact.email } : { phone: contact.phone! }, items, internet: true, tax_system_code: cfg.taxSystemCode };
}

function alreadyDecided(): never {
  throw new ApiError(409, "INVALID_STATE", "Запрос уже обработан");
}

function stateFromProvider(status: string): "SUCCEEDED" | "CANCELED" | "CREATED" {
  return status === "succeeded" ? "SUCCEEDED" : status === "canceled" ? "CANCELED" : "CREATED";
}

type Preflight =
  | { go: true; externalPaymentId: string; currency: string; receipt: ReceiptPayload | null }
  | { go: false; state: "MANUAL" | "FAILED"; error: string; eventType: string; eventSource: "LIVE_MCP" | "LIVE_APP" | "HUMAN"; eventTitle: string };

/**
 * Refuses (503) while MCP is configured but its discovery is failing: whether create_refund exists is unknown then,
 * so the request goes back to REQUESTED instead of being turned into a manual refund.
 */
function assertDiscoveryKnown(caps: Capabilities) {
  if (!caps.configured || caps.status === "HEALTHY" || caps.status === "MISSING_TOOLS") return;
  throw new ApiError(
    503,
    "MCP_UNAVAILABLE",
    caps.status === "REAUTH_REQUIRED"
      ? "MCP ЮKassa отклонил токен — обновите подключение. Возврат не отправлен, запрос остаётся на решении"
      : "MCP ЮKassa сейчас недоступен — возврат не отправлен, запрос остаётся на решении. Повторите позже или проверьте подключение",
  );
}

function manual(error: string, eventTitle: string): Preflight {
  return { go: false, state: "MANUAL", error, eventType: "refund_manual", eventSource: "HUMAN", eventTitle };
}

/** Checks before create_refund. Nothing has been sent to YooKassa yet, so every stop here is safe. */
async function preflight(merchant: Merchant, refund: RefundRecord, caps: Capabilities): Promise<Preflight> {
  const payment = payments.get(merchant.id, refund.paymentId);
  if (!caps.configured) {
    return manual(
      "MCP ЮKassa не подключён — выполните возврат в личном кабинете ЮKassa",
      "Сотрудник одобрил возврат. MCP ЮKassa не подключён — возврат выполняется вручную в ЛК ЮKassa",
    );
  }
  if (!caps.canCreateRefund) {
    return manual(
      "create_refund не обнаружен в tools/list — выполните возврат в личном кабинете ЮKassa",
      "Сотрудник одобрил возврат. MCP не предоставляет create_refund — возврат выполняется вручную в ЛК ЮKassa",
    );
  }
  if (!payment?.externalPaymentId) {
    return manual(
      "У платежа нет ID ЮKassa — выполните возврат в личном кабинете ЮKassa",
      "Сотрудник одобрил возврат. У платежа нет ID ЮKassa — возврат выполняется вручную в ЛК ЮKassa",
    );
  }
  // Check provider-side refunds first (if readable) so we never exceed the paid amount.
  if (caps.canReadRefunds) {
    try {
      const list = await mcpListRefunds(merchant.id, refund.promiseId, { payment_id: payment.externalPaymentId, limit: 100 });
      const providerRefunded = list.items.filter((i) => i.status !== "canceled").reduce((s, i) => s + amountValueToMinor(String(i.amount.value)), 0);
      if (providerRefunded + refund.amountMinor > payment.amountMinor) {
        return {
          go: false,
          state: "FAILED",
          error: "Сумма возвратов превысит сумму платежа",
          eventType: "refund_blocked",
          eventSource: "LIVE_MCP",
          eventTitle: `get_refunds: уже возвращено ${formatMoney(providerRefunded)} — новый возврат превысит платёж`,
        };
      }
    } catch {
      /* read failure is not fatal: local accounting already bounds the amount */
    }
  }
  return { go: true, externalPaymentId: payment.externalPaymentId, currency: payment.currency, receipt: refundReceipt(merchant, refund.promiseId, refund.amountMinor, payment.amountMinor) };
}

export async function staffDecideRefund(merchant: Merchant, refundId: string, decision: "approve" | "reject") {
  const refund = refunds.get(merchant.id, refundId);
  if (!refund) throw new ApiError(404, "NOT_FOUND", "Запрос на возврат не найден");
  if (refund.state !== "REQUESTED") alreadyDecided();
  // Atomic claim before any await: of two concurrent decisions exactly one wins this guarded update,
  // and only the winner may go on (and, for approve, call create_refund).
  const claimed =
    decision === "reject"
      ? refunds.update(merchant.id, refundId, "REQUESTED", { state: "REJECTED_BY_STAFF", decidedBy: "staff", releaseLock: true })
      : refunds.update(merchant.id, refundId, "REQUESTED", { state: "APPROVED_SENDING", decidedBy: "staff" });
  if (!claimed) alreadyDecided();

  const markAction = (status: "REJECTED" | "APPROVED_APPLIED") => {
    const action = agentActions.forPromise(merchant.id, refund.promiseId).find((a) => a.actionType === "refund" && (a.proposal as { refundId?: string }).refundId === refundId);
    if (action) agentActions.setStatus(merchant.id, action.id, "AWAITING_HUMAN", status, "staff");
  };

  if (decision === "reject") {
    markAction("REJECTED");
    ev(merchant, refund.promiseId, "refund_rejected", "HUMAN", `Сотрудник отклонил возврат ${formatMoney(refund.amountMinor)}`);
    return refunds.get(merchant.id, refundId)!;
  }

  let caps: Capabilities;
  try {
    caps = await ensureDiscovery(merchant.id);
    assertDiscoveryKnown(caps);
  } catch (e) {
    // Nothing was sent and nothing recorded yet: give the request back so it can be approved once MCP is up.
    if (!refunds.update(merchant.id, refundId, "APPROVED_SENDING", { state: "REQUESTED" })) alreadyDecided();
    throw e;
  }
  markAction("APPROVED_APPLIED");
  ev(merchant, refund.promiseId, "refund_approved", "HUMAN", `Сотрудник одобрил возврат ${formatMoney(refund.amountMinor)}`);

  let pre: Preflight;
  try {
    pre = await preflight(merchant, refund, caps);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    pre = { go: false, state: "FAILED", error: `Возврат не отправлен: ${message}`, eventType: "refund_failed", eventSource: "LIVE_APP", eventTitle: `Возврат не отправлен в ЮKassa: ${message}` };
  }
  if (!pre.go) {
    // MANUAL: staff approved and refunds in the dashboard — the amount stays counted, the lock is released.
    if (!refunds.update(merchant.id, refundId, "APPROVED_SENDING", { state: pre.state, error: pre.error, releaseLock: true })) alreadyDecided();
    ev(merchant, refund.promiseId, pre.eventType, pre.eventSource, pre.eventTitle);
    return refunds.get(merchant.id, refundId)!;
  }

  try {
    const created = await mcpCreateRefund(merchant.id, refund.promiseId, {
      paymentId: pre.externalPaymentId,
      amountValue: minorToAmountValue(refund.amountMinor),
      currency: pre.currency,
      description: `${refund.reason}`.slice(0, 250),
      receipt: pre.receipt,
    });
    const settled = refunds.update(merchant.id, refundId, "APPROVED_SENDING", {
      state: stateFromProvider(created.status),
      externalRefundId: created.id,
      providerStatus: created.status,
      raw: created,
      error: null,
      releaseLock: true,
    });
    ev(
      merchant,
      refund.promiseId,
      "refund_created",
      "LIVE_MCP",
      settled
        ? `create_refund: возврат ${created.id}, статус ${created.status}, ${created.amount.value} ${created.amount.currency}`
        : `create_refund вернул возврат ${created.id} (${created.status}), но состояние запроса уже изменено — сопоставьте его при сверке`,
    );
  } catch (e) {
    const err = e instanceof McpCallError ? e : new McpCallError("OUTCOME_UNKNOWN", String(e));
    // A stale-send resolve may already have moved the row: then the guarded update does nothing,
    // and the timeline must say so instead of claiming a state change.
    const changedElsewhere = `create_refund завершился ошибкой (${err.kind}): ${err.message}, но состояние запроса уже изменено сверкой`;
    if (err.kind === "OUTCOME_UNKNOWN") {
      // The lock stays: no new refund for this payment until staff reconciles (staffResolveRefund).
      const moved = refunds.update(merchant.id, refundId, "APPROVED_SENDING", { state: "OUTCOME_UNKNOWN", error: err.message, raw: err.providerPayload ?? null });
      ev(merchant, refund.promiseId, "refund_unknown", "LIVE_APP", moved ? `Ответ create_refund потерян — повтор заблокирован, нужна сверка через get_refunds или ЛК` : changedElsewhere);
    } else {
      const moved = refunds.update(merchant.id, refundId, "APPROVED_SENDING", { state: "FAILED", error: err.message, raw: err.providerPayload ?? null, releaseLock: true });
      ev(merchant, refund.promiseId, "refund_failed", err.kind === "TOOL_ERROR" ? "LIVE_MCP" : "LIVE_APP", moved ? `Возврат не создан (${err.kind}): ${err.message}` : changedElsewhere);
    }
  }
  return refunds.get(merchant.id, refundId)!;
}

/* ------------------------------------------------------------------ */
/* Staff resolution of OUTCOME_UNKNOWN / MANUAL refunds                 */
/* ------------------------------------------------------------------ */

export type RefundResolution = { type: "reconcile" } | { type: "confirm_not_created" } | { type: "adopt"; externalRefundId: string };
export type RefundResolveOutcome = "ADOPTED" | "NOT_FOUND" | "AMBIGUOUS" | "CONFIRMED_NOT_CREATED";

/** An APPROVED_SENDING refund older than this was interrupted (the MCP call timeout is far shorter). */
const STALE_SENDING_MS = 10 * 60 * 1000;
/** Tolerated clock difference between our server and YooKassa when matching by created_at. */
const CLOCK_SKEW_MS = 2 * 60 * 1000;
const MAX_LIST_PAGES = 10;

/**
 * The payment id to check via get_refunds, or null when the provider check is skipped. It is skipped only when a
 * successful tools/list has confirmed that get_refunds is missing. If MCP is unreachable, needs re-auth or is
 * not configured, nothing is known about the provider side, so resolving is refused.
 */
function providerCheckPaymentId(caps: Capabilities, externalPaymentId: string | null): string | null {
  if (caps.canReadRefunds && externalPaymentId) return externalPaymentId;
  if (caps.configured && (caps.status === "HEALTHY" || caps.status === "MISSING_TOOLS")) return null;
  throw new ApiError(503, "MCP_UNAVAILABLE", "MCP ЮKassa недоступен — сверка с ЮKassa невозможна. Повторите позже или проверьте подключение");
}

/** Provider refunds of the payment. `complete` is false when the page limit was hit with more pages left. */
async function providerRefundsForPayment(merchant: Merchant, refund: RefundRecord, externalPaymentId: string): Promise<{ items: RefundObject[]; complete: boolean }> {
  const items: RefundObject[] = [];
  let cursor: string | undefined;
  let complete = false;
  try {
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const list = await mcpListRefunds(merchant.id, refund.promiseId, { payment_id: externalPaymentId, limit: 100, cursor });
      items.push(...list.items.filter((i) => i.payment_id === externalPaymentId));
      if (!list.next_cursor) {
        complete = true;
        break;
      }
      cursor = list.next_cursor;
    }
  } catch (e) {
    throw new ApiError(502, "MCP_ERROR", `Не удалось получить список возвратов get_refunds: ${e instanceof Error ? e.message : String(e)}`);
  }
  return { items, complete };
}

function listIncomplete(): never {
  throw new ApiError(409, "RECONCILE_INCOMPLETE", `Список get_refunds длиннее ${MAX_LIST_PAGES * 100} возвратов — проверьте возврат в ЛК ЮKassa и сопоставьте его по ID`);
}

/** Provider refunds that may be this request: same payment and amount, not canceled, created after the request, not linked elsewhere. */
function matchingRefunds(merchant: Merchant, refund: RefundRecord, items: RefundObject[]): RefundObject[] {
  const notBefore = Date.parse(refund.createdAt) - CLOCK_SKEW_MS;
  return items.filter((i) => {
    if (i.status === "canceled") return false;
    if (amountValueToMinor(String(i.amount.value)) !== refund.amountMinor) return false;
    const created = i.created_at ? Date.parse(i.created_at) : Number.NaN;
    if (Number.isFinite(created) && created < notBefore) return false;
    const linked = refunds.findByExternalId(merchant.id, i.id);
    return !linked || linked.id === refund.id;
  });
}

function adoptProviderRefund(merchant: Merchant, refund: RefundRecord, externalRefundId: string, provider: RefundObject | null, how: string) {
  const linked = refunds.findByExternalId(merchant.id, externalRefundId);
  if (linked && linked.id !== refund.id) throw new ApiError(409, "ALREADY_LINKED", `Возврат ${externalRefundId} уже сопоставлен с другим запросом`);
  const state = provider ? stateFromProvider(provider.status) : "CREATED";
  const ok = refunds.update(merchant.id, refund.id, refund.state, {
    state,
    externalRefundId,
    providerStatus: provider?.status ?? null,
    ...(provider ? { raw: provider } : {}),
    error: null,
    releaseLock: true,
  });
  if (!ok) alreadyDecided();
  ev(merchant, refund.promiseId, "refund_resolved", provider ? "LIVE_MCP" : "HUMAN", `${how}: возврат ${externalRefundId}${provider ? `, статус ${provider.status}` : ""}`);
}

export async function staffResolveRefund(merchant: Merchant, refundId: string, resolution: RefundResolution): Promise<{ refund: RefundRecord; outcome: RefundResolveOutcome }> {
  let refund = refunds.get(merchant.id, refundId);
  if (!refund) throw new ApiError(404, "NOT_FOUND", "Запрос на возврат не найден");
  if (refund.state === "APPROVED_SENDING") {
    if (Date.now() - Date.parse(refund.updatedAt) < STALE_SENDING_MS) throw new ApiError(409, "STILL_SENDING", "Возврат ещё отправляется в ЮKassa — повторите сверку через несколько минут");
    if (!refunds.update(merchant.id, refundId, "APPROVED_SENDING", { state: "OUTCOME_UNKNOWN", error: "Отправка create_refund прервана — результат неизвестен" })) alreadyDecided();
    ev(merchant, refund.promiseId, "refund_unknown", "LIVE_APP", "Отправка create_refund прервана — повтор заблокирован, нужна сверка");
    refund = refunds.get(merchant.id, refundId)!;
  }
  if (refund.state !== "OUTCOME_UNKNOWN" && refund.state !== "MANUAL") throw new ApiError(409, "INVALID_STATE", "Возврат не требует сверки");
  const current = refund;
  const caps = await ensureDiscovery(merchant.id);
  /** Non-null: verify against get_refunds for this payment; null: get_refunds is confirmed absent, staff checks the dashboard. */
  const checkPaymentId = providerCheckPaymentId(caps, payments.get(merchant.id, current.paymentId)?.externalPaymentId ?? null);
  const done = (outcome: RefundResolveOutcome) => ({ refund: refunds.get(merchant.id, refundId)!, outcome });

  if (resolution.type === "adopt") {
    const externalRefundId = resolution.externalRefundId.trim();
    let provider: RefundObject | null = null;
    if (checkPaymentId) {
      const list = await providerRefundsForPayment(merchant, current, checkPaymentId);
      provider = list.items.find((i) => i.id === externalRefundId) ?? null;
      if (!provider && !list.complete) listIncomplete();
      if (!provider) throw new ApiError(409, "REFUND_NOT_FOUND", `get_refunds не показывает возврат ${externalRefundId} по этому платежу`);
      if (amountValueToMinor(String(provider.amount.value)) !== current.amountMinor) {
        throw new ApiError(409, "AMOUNT_MISMATCH", `Сумма возврата ${externalRefundId} в ЮKassa (${provider.amount.value} ${provider.amount.currency}) не совпадает с запросом ${formatMoney(current.amountMinor)}`);
      }
    }
    adoptProviderRefund(merchant, current, externalRefundId, provider, provider ? "Сотрудник сопоставил возврат (проверено get_refunds)" : "Сотрудник сопоставил возврат из ЛК ЮKassa");
    return done("ADOPTED");
  }

  if (resolution.type === "reconcile") {
    if (!checkPaymentId) throw new ApiError(409, "RECONCILE_UNAVAILABLE", "get_refunds недоступен в MCP — проверьте ЛК ЮKassa и сопоставьте возврат вручную");
    const list = await providerRefundsForPayment(merchant, current, checkPaymentId);
    if (!list.complete) listIncomplete();
    const matches = matchingRefunds(merchant, current, list.items);
    if (matches.length === 1) {
      adoptProviderRefund(merchant, current, matches[0].id, matches[0], "Сверка get_refunds");
      return done("ADOPTED");
    }
    if (refunds.get(merchant.id, refundId)?.state !== current.state) alreadyDecided();
    if (matches.length === 0) {
      ev(merchant, current.promiseId, "refund_reconcile_not_found", "LIVE_MCP", `Сверка get_refunds: возврат ${formatMoney(current.amountMinor)} не найден`);
      return done("NOT_FOUND");
    }
    ev(merchant, current.promiseId, "refund_reconcile_ambiguous", "LIVE_MCP", `Сверка get_refunds неоднозначна (${matches.length} совпадений) — сопоставьте возврат вручную`);
    return done("AMBIGUOUS");
  }

  // confirm_not_created: refused while YooKassa may still be processing a lost create_refund.
  if (current.state === "OUTCOME_UNKNOWN") {
    const ago = Date.now() - Date.parse(current.updatedAt);
    if (ago < env().RECONCILE_SETTLE_MS) {
      throw new ApiError(409, "TOO_EARLY", `ЮKassa может ещё обрабатывать запрос create_refund. Повторите сверку через ${Math.ceil((env().RECONCILE_SETTLE_MS - ago) / 1000)} с, прежде чем подтверждать, что возврат не создан.`);
    }
  }
  // confirm_not_created: refused while get_refunds shows a refund that may be this one.
  if (checkPaymentId) {
    const list = await providerRefundsForPayment(merchant, current, checkPaymentId);
    const matches = matchingRefunds(merchant, current, list.items);
    if (matches.length > 0) {
      throw new ApiError(409, "PROVIDER_REFUND_EXISTS", `В ЮKassa найден подходящий возврат (${matches.map((m) => m.id).join(", ")}) — сопоставьте его вместо закрытия`);
    }
    // A truncated list cannot prove that the refund does not exist.
    if (!list.complete) listIncomplete();
  }
  if (!refunds.update(merchant.id, refundId, current.state, { state: "FAILED", error: "Сотрудник подтвердил: возврат в ЮKassa не создан", releaseLock: true })) alreadyDecided();
  ev(
    merchant,
    current.promiseId,
    "refund_resolved",
    "HUMAN",
    checkPaymentId ? "Сверка get_refunds: возврат не найден — сотрудник закрыл запрос как не созданный" : "Сотрудник проверил ЛК ЮKassa: возврат не создан — запрос закрыт",
  );
  return done("CONFIRMED_NOT_CREATED");
}
