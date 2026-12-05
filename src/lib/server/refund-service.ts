import "server-only";
import { ApiError } from "./context";
import { isUniqueViolation, tx } from "./db";
import { agentActions, payments, promises, refunds, timeline, type Merchant, type RefundRecord } from "./repo";
import { ensureDiscovery, mcpCreateRefund, mcpListRefunds, type ReceiptPayload } from "./mcp/yookassa";
import { McpCallError } from "./mcp/client";
import { amountValueToMinor, formatMoney, minorToAmountValue } from "@/lib/domain/money";

/**
 * Refunds are a risky financial operation: the agent never performs them on its own.
 * Buyer/agent can only *request*; a staff member approves; then create_refund is called through MCP
 * — and only if the connected MCP server actually lists create_refund (hackathon server does, the
 * public server does not). Otherwise the UI shows manual instructions for the YooKassa dashboard.
 */

function ev(merchant: Merchant, promiseId: string, eventType: string, source: "LIVE_MCP" | "LIVE_APP" | "HUMAN", title: string) {
  timeline.add({ merchantId: merchant.id, promiseId, eventType, source, actor: source === "HUMAN" ? "Сотрудник" : source === "LIVE_MCP" ? "ЮKassa MCP" : "PROMISE.OS", title });
}

export function refundableMinor(merchant: Merchant, promiseId: string): { paymentId: string | null; externalPaymentId: string | null; paidMinor: number; refundedMinor: number; availableMinor: number } {
  const paid = payments.listByPromise(merchant.id, promiseId).find((p) => p.attemptState === "SUCCEEDED");
  if (!paid) return { paymentId: null, externalPaymentId: null, paidMinor: 0, refundedMinor: 0, availableMinor: 0 };
  const refundedMinor = refunds
    .listByPromise(merchant.id, promiseId)
    .filter((r) => ["CREATED", "SUCCEEDED", "APPROVED_SENDING", "OUTCOME_UNKNOWN", "REQUESTED"].includes(r.state))
    .reduce((s, r) => s + r.amountMinor, 0);
  return { paymentId: paid.id, externalPaymentId: paid.externalPaymentId, paidMinor: paid.amountMinor, refundedMinor, availableMinor: Math.max(0, paid.amountMinor - refundedMinor) };
}

export function requestRefund(merchant: Merchant, promiseId: string, amountMinor: number, reason: string, requestedBy: "Покупатель" | "Сотрудник"): RefundRecord {
  const p = promises.get(merchant.id, promiseId);
  if (!p) throw new ApiError(404, "NOT_FOUND", "Promise не найден");
  const r = refundableMinor(merchant, promiseId);
  if (!r.paymentId) throw new ApiError(409, "NOT_PAID", "Возврат возможен только для подтверждённой оплаты (succeeded)");
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) throw new ApiError(400, "BAD_AMOUNT", "Некорректная сумма возврата");
  if (amountMinor > r.availableMinor) throw new ApiError(409, "OVER_REFUND", `Доступно к возврату ${formatMoney(r.availableMinor)}`);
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
    if (isUniqueViolation(e)) throw new ApiError(409, "REFUND_IN_PROGRESS", "По этому платежу уже есть необработанный запрос на возврат");
    throw e;
  }
}

function refundReceipt(merchant: Merchant, promiseId: string, amountMinor: number): ReceiptPayload | null {
  const cfg = merchant.config.receipt;
  if (!cfg.enabled) return null;
  const p = promises.get(merchant.id, promiseId)!;
  const contact = p.buyerContact;
  if (!contact || (!contact.email && !contact.phone)) throw new ApiError(400, "CONTACT_REQUIRED", "Нет контакта покупателя для чека возврата");
  const full = amountMinor === p.amountMinor;
  const items: ReceiptPayload["items"] = full
    ? [
        ...p.terms.items.map((i) => ({ description: i.title.slice(0, 128), amount: { value: minorToAmountValue(i.unitPriceMinor), currency: p.currency }, vat_code: cfg.vatCode, quantity: i.quantity, measure: "piece" as const, payment_subject: cfg.paymentSubject, payment_mode: cfg.paymentMode })),
        ...(p.terms.deliveryOption.priceMinor > 0
          ? [{ description: `Доставка: ${p.terms.deliveryOption.name}`.slice(0, 128), amount: { value: minorToAmountValue(p.terms.deliveryOption.priceMinor), currency: p.currency }, vat_code: cfg.vatCode, quantity: 1, measure: "piece" as const, payment_subject: "service", payment_mode: cfg.paymentMode }]
          : []),
      ]
    : [{ description: `Частичный возврат: ${p.terms.items[0]?.title ?? "заказ"}`.slice(0, 128), amount: { value: minorToAmountValue(amountMinor), currency: p.currency }, vat_code: cfg.vatCode, quantity: 1, measure: "piece", payment_subject: cfg.paymentSubject, payment_mode: cfg.paymentMode }];
  return { customer: contact.email ? { email: contact.email } : { phone: contact.phone! }, items, internet: true, tax_system_code: cfg.taxSystemCode };
}

export async function staffDecideRefund(merchant: Merchant, refundId: string, decision: "approve" | "reject") {
  const refund = refunds.get(merchant.id, refundId);
  if (!refund) throw new ApiError(404, "NOT_FOUND", "Запрос на возврат не найден");
  if (refund.state !== "REQUESTED") throw new ApiError(409, "INVALID_STATE", "Запрос уже обработан");
  const action = agentActions.forPromise(merchant.id, refund.promiseId).find((a) => a.actionType === "refund" && (a.proposal as { refundId?: string }).refundId === refundId);

  if (decision === "reject") {
    refunds.update(merchant.id, refundId, "REQUESTED", { state: "REJECTED_BY_STAFF", decidedBy: "staff", releaseLock: true });
    if (action) agentActions.setStatus(merchant.id, action.id, "AWAITING_HUMAN", "REJECTED", "staff");
    ev(merchant, refund.promiseId, "refund_rejected", "HUMAN", `Сотрудник отклонил возврат ${formatMoney(refund.amountMinor)}`);
    return refunds.get(merchant.id, refundId)!;
  }

  const caps = await ensureDiscovery(merchant.id);
  const payment = payments.get(merchant.id, refund.paymentId);
  if (!caps.canCreateRefund || !payment?.externalPaymentId) {
    refunds.update(merchant.id, refundId, "REQUESTED", { state: "MANUAL", decidedBy: "staff", error: "create_refund не обнаружен в tools/list — выполните возврат в личном кабинете ЮKassa" });
    if (action) agentActions.setStatus(merchant.id, action.id, "AWAITING_HUMAN", "APPROVED_APPLIED", "staff");
    ev(merchant, refund.promiseId, "refund_manual", "HUMAN", "Сотрудник одобрил возврат. MCP не предоставляет create_refund — возврат выполняется вручную в ЛК ЮKassa");
    return refunds.get(merchant.id, refundId)!;
  }

  // Check provider-side refunds first (if readable) so we never exceed the paid amount.
  if (caps.canReadRefunds) {
    try {
      const list = await mcpListRefunds(merchant.id, refund.promiseId, { payment_id: payment.externalPaymentId, limit: 100 });
      const providerRefunded = list.items.filter((i) => i.status !== "canceled").reduce((s, i) => s + amountValueToMinor(String(i.amount.value)), 0);
      if (providerRefunded + refund.amountMinor > payment.amountMinor) {
        refunds.update(merchant.id, refundId, "REQUESTED", { state: "FAILED", decidedBy: "staff", error: "Сумма возвратов превысит сумму платежа", releaseLock: true });
        ev(merchant, refund.promiseId, "refund_blocked", "LIVE_MCP", `get_refunds_list: уже возвращено ${formatMoney(providerRefunded)} — новый возврат превысит платёж`);
        return refunds.get(merchant.id, refundId)!;
      }
    } catch {
      /* read failure is not fatal: local accounting already bounds the amount */
    }
  }

  refunds.update(merchant.id, refundId, "REQUESTED", { state: "APPROVED_SENDING", decidedBy: "staff" });
  if (action) agentActions.setStatus(merchant.id, action.id, "AWAITING_HUMAN", "APPROVED_APPLIED", "staff");
  ev(merchant, refund.promiseId, "refund_approved", "HUMAN", `Сотрудник одобрил возврат ${formatMoney(refund.amountMinor)}`);
  try {
    const created = await mcpCreateRefund(merchant.id, refund.promiseId, {
      paymentId: payment.externalPaymentId,
      amountValue: minorToAmountValue(refund.amountMinor),
      currency: payment.currency,
      description: `${refund.reason}`.slice(0, 250),
      receipt: refundReceipt(merchant, refund.promiseId, refund.amountMinor),
    });
    const state = created.status === "succeeded" ? "SUCCEEDED" : created.status === "canceled" ? "CANCELED" : "CREATED";
    refunds.update(merchant.id, refundId, "APPROVED_SENDING", { state, externalRefundId: created.id, providerStatus: created.status, raw: created, releaseLock: true });
    ev(merchant, refund.promiseId, "refund_created", "LIVE_MCP", `create_refund: возврат ${created.id}, статус ${created.status}, ${created.amount.value} ${created.amount.currency}`);
  } catch (e) {
    const err = e instanceof McpCallError ? e : new McpCallError("OUTCOME_UNKNOWN", String(e));
    if (err.kind === "OUTCOME_UNKNOWN") {
      refunds.update(merchant.id, refundId, "APPROVED_SENDING", { state: "OUTCOME_UNKNOWN", error: err.message, raw: err.providerPayload ?? null });
      ev(merchant, refund.promiseId, "refund_unknown", "LIVE_APP", `Ответ create_refund потерян — повтор заблокирован, проверьте get_refunds_list/ЛК`);
    } else {
      refunds.update(merchant.id, refundId, "APPROVED_SENDING", { state: "FAILED", error: err.message, raw: err.providerPayload ?? null, releaseLock: true });
      ev(merchant, refund.promiseId, "refund_failed", err.kind === "TOOL_ERROR" ? "LIVE_MCP" : "LIVE_APP", `Возврат не создан (${err.kind}): ${err.message}`);
    }
  }
  return refunds.get(merchant.id, refundId)!;
}
