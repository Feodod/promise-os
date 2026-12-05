import "server-only";
import crypto from "node:crypto";
import { ApiError } from "./context";
import { tx, newId, nowIso } from "./db";
import {
  agentRuns,
  catalog,
  conversations,
  experiments,
  promises,
  recoveryCases,
  timeline,
  type CartLine,
  type DeliveryState,
  type Merchant,
  type PromiseRecord,
  type PromiseTerms,
} from "./repo";
import { hashTerms } from "./security";
import { estimateEta } from "./agent/catalog-search";
import type { Offer } from "./agent/assistant";
import { assertTransition } from "@/lib/domain/promise-state";
import { formatMoney, multiplyMinor, sumMinor } from "@/lib/domain/money";
import type { BuyerContact, BuyerIntent, DeliveryOption } from "@/lib/domain/schemas";
import type { SessionMode } from "@/lib/domain/types";
import { formatLocal } from "@/lib/domain/time";

/**
 * Build Promise terms from the catalog *now*. Used at creation, at approval and right before payment,
 * so a price/stock change after the buyer saw the card always requires a new consent (U08).
 */
export function buildTerms(
  merchant: Merchant,
  lines: CartLine[],
  deliveryOptionId: string,
  deadlineIso: string | null,
  deadlineText: string | null,
  etaAnchorIso?: string,
): { terms: PromiseTerms; itemRows: { catalogItemId: string; sku: string; title: string; quantity: number; unitPriceMinor: number; lineTotalMinor: number }[] } {
  if (lines.length === 0) throw new ApiError(400, "EMPTY_ORDER", "В заказе нет товаров");
  const option = merchant.config.deliveryOptions.find((o) => o.id === deliveryOptionId);
  if (!option) throw new ApiError(400, "UNKNOWN_DELIVERY", "Неизвестный способ доставки");

  const itemRows = lines.map((line) => {
    const item = catalog.getBySku(merchant.id, line.sku);
    if (!item || !item.active) throw new ApiError(409, "ITEM_UNAVAILABLE", `Товар ${line.sku} недоступен`);
    if (!Number.isSafeInteger(line.quantity) || line.quantity <= 0 || line.quantity > 50) throw new ApiError(400, "BAD_QUANTITY", "Некорректное количество");
    if (item.stock < line.quantity) throw new ApiError(409, "OUT_OF_STOCK", `«${item.name}»: в наличии ${item.stock} шт.`);
    if (item.currency !== merchant.currency) throw new ApiError(409, "CURRENCY_MISMATCH", "Валюта товара не совпадает с валютой магазина");
    return {
      catalogItemId: item.id,
      sku: item.sku,
      title: item.name,
      quantity: line.quantity,
      unitPriceMinor: item.priceMinor,
      lineTotalMinor: multiplyMinor(item.priceMinor, line.quantity),
      prep: Number(item.attributes.prepMinutes ?? 30),
      attributes: item.attributes,
    };
  });
  const slowest = itemRows.reduce((a, b) => (b.prep > a.prep ? b : a));
  const etaIso = estimateEta({ attributes: slowest.attributes }, option, etaAnchorIso ?? nowIso());
  const amountMinor = sumMinor([...itemRows.map((r) => r.lineTotalMinor), option.priceMinor]);

  const conditions = [
    "Цена и состав зафиксированы; их изменение потребует вашего нового согласия.",
    "ETA доставки — прогноз, а не гарантия. Статус «исполнено» ставится только по подтверждению доставки.",
    "Деньги списываются только после вашего подтверждения на странице ЮKassa.",
  ];
  if (deadlineIso) conditions.unshift(`Критичное условие: доставить до ${formatLocal(deadlineIso, merchant.timezone)}.`);
  else if (deadlineText) {
    // The buyer named a deadline that could not be turned into a date and time: it is not enforced, say so.
    conditions.unshift(`Срок «${deadlineText}» не подтверждён: его не удалось перевести в точные дату и время, поэтому магазин его не проверяет и не гарантирует.`);
  }
  if (merchant.policy.allowedActions.includes("replace_delivery_provider")) {
    conditions.push(
      `При риске опоздания магазин может за свой счёт (до ${formatMoney(merchant.policy.rescueBudgetMinor)}) сменить курьера. Замена товара — только с вашего согласия.`,
    );
  }

  const terms: PromiseTerms = {
    items: itemRows.map((r) => ({ sku: r.sku, title: r.title, quantity: r.quantity, unitPriceMinor: r.unitPriceMinor, lineTotalMinor: r.lineTotalMinor })),
    deliveryOption: { id: option.id, name: option.name, provider: option.provider, priceMinor: option.priceMinor, etaIso },
    amountMinor,
    currency: merchant.currency,
    deadlineIso,
    deadlineText,
    substitutionPolicy: merchant.policy.requireBuyerConsentForItemChange ? "Замена товара только с согласия покупателя" : "Магазин может заменить товар на равноценный",
    conditions,
    merchantName: merchant.name,
  };
  return { terms, itemRows: itemRows.map((r) => ({ catalogItemId: r.catalogItemId, sku: r.sku, title: r.title, quantity: r.quantity, unitPriceMinor: r.unitPriceMinor, lineTotalMinor: r.lineTotalMinor })) };
}

/**
 * Delivery ETA forecast if the order were handed over *now* (prep of the slowest item + delivery option ETA).
 * The creation-time ETA goes stale while the buyer hesitates; approval, payment and the start of
 * monitoring must use this fresh forecast.
 */
export function freshDeliveryEtaIso(merchant: Merchant, promise: PromiseRecord, now: string = nowIso()): string {
  const optionId = promise.delivery.optionId || promise.terms.deliveryOption.id;
  const option = merchant.config.deliveryOptions.find((o) => o.id === optionId);
  if (!option) {
    // Unknown option (config changed): keep the originally forecast lead time, counted from now.
    const leadMs = Math.max(0, Date.parse(promise.terms.deliveryOption.etaIso) - Date.parse(promise.createdAt));
    return new Date(Date.parse(now) + leadMs).toISOString();
  }
  let latest: string | null = null;
  for (const line of promise.terms.items) {
    const item = catalog.getBySku(merchant.id, line.sku);
    const eta = estimateEta({ attributes: item?.attributes ?? {} }, option, now);
    if (latest === null || Date.parse(eta) > Date.parse(latest)) latest = eta;
  }
  return latest ?? estimateEta({ attributes: {} }, option, now);
}

const PREP_ONLY: DeliveryOption = { id: "prep-only", name: "prep", provider: "prep", etaMinutes: 0, priceMinor: 0 };

/**
 * When the slowest item of the order is ready to hand to a courier if preparation starts at `startIso`.
 * Same prep inputs as freshDeliveryEtaIso (estimateEta with a zero-minute delivery leg).
 */
export function orderReadyAtIso(merchant: Merchant, promise: PromiseRecord, startIso: string): string {
  let latest: string | null = null;
  for (const line of promise.terms.items) {
    const item = catalog.getBySku(merchant.id, line.sku);
    const ready = estimateEta({ attributes: item?.attributes ?? {} }, PREP_ONLY, startIso);
    if (latest === null || Date.parse(ready) > Date.parse(latest)) latest = ready;
  }
  return latest ?? estimateEta({ attributes: {} }, PREP_ONLY, startIso);
}

/** Refuses (409 DEADLINE_NOT_MET) when the buyer's deadline can no longer be met with a fresh ETA. */
export function assertDeadlineAchievable(merchant: Merchant, promise: PromiseRecord, now: string = nowIso()): void {
  if (!promise.deadlineAt) return;
  const etaIso = freshDeliveryEtaIso(merchant, promise, now);
  if (Date.parse(promise.deadlineAt) <= Date.parse(now) || Date.parse(etaIso) > Date.parse(promise.deadlineAt)) {
    throw new ApiError(
      409,
      "DEADLINE_NOT_MET",
      `Срок ${formatLocal(promise.deadlineAt, merchant.timezone)} больше не выполним: доставка успеет не раньше ${formatLocal(etaIso, merchant.timezone)}. Оформите заказ заново`,
      { deadlineIso: promise.deadlineAt, etaIso },
    );
  }
}

/** Terms hash excludes the ETA forecast (it moves with time) but includes everything the buyer agrees to. */
export function termsFingerprint(terms: PromiseTerms): string {
  const { deliveryOption, ...rest } = terms;
  return hashTerms({ ...rest, deliveryOption: { ...deliveryOption, etaIso: undefined } });
}

function newCode(): string {
  return `PO-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
}

function insertPromise(
  merchant: Merchant,
  sessionId: string,
  mode: SessionMode,
  goal: string,
  intent: BuyerIntent | null,
  built: ReturnType<typeof buildTerms>,
  priority: string,
): PromiseRecord {
  const now = nowIso();
  const delivery: DeliveryState = {
    optionId: built.terms.deliveryOption.id,
    provider: built.terms.deliveryOption.provider,
    etaIso: built.terms.deliveryOption.etaIso,
    etaIsForecast: true,
    deliveredAt: null,
    simulated: true,
  };
  const record: PromiseRecord = {
    id: newId(),
    merchantId: merchant.id,
    sessionId,
    mode,
    code: newCode(),
    goal: goal.slice(0, 300),
    intent,
    terms: built.terms,
    termsVersion: 1,
    termsHash: termsFingerprint(built.terms),
    amountMinor: built.terms.amountMinor,
    currency: built.terms.currency,
    deadlineAt: built.terms.deadlineIso,
    timezone: merchant.timezone,
    priority,
    status: "READY_FOR_APPROVAL",
    paymentMode: "LIVE_MCP",
    buyerContact: null,
    approvedAt: null,
    approvedTermsHash: null,
    rescueSpentMinor: 0,
    delivery,
    createdAt: now,
    updatedAt: now,
  };
  tx(() => {
    promises.insert(record, built.itemRows);
    timeline.add({
      merchantId: merchant.id,
      promiseId: record.id,
      eventType: "promise_created",
      source: "LIVE_APP",
      actor: "PROMISE.OS",
      title: `Promise ${record.code} создан: ${built.terms.items.map((i) => i.title).join(", ")} · ${formatMoney(record.amountMinor)}`,
      metadata: { mode, termsVersion: 1 },
    });
  });
  return record;
}

export function createPromiseFromOffer(merchant: Merchant, sessionId: string, conversationId: string, sku: string): PromiseRecord {
  const conv = conversations.get(merchant.id, conversationId);
  if (!conv || conv.sessionId !== sessionId) throw new ApiError(404, "NOT_FOUND", "Диалог не найден");
  // The offer must be one the server itself produced in this conversation — never client-supplied data.
  const offers = (conv.offers as Offer[] | null) ?? [];
  const offer = offers.find((o) => o.sku === sku);
  if (!offer) throw new ApiError(400, "UNKNOWN_OFFER", "Этого варианта нет среди предложенных");
  const intent = conv.intent;
  const deadlineIso = offer.deadlineIso;
  const built = buildTerms(merchant, [{ sku: offer.sku, quantity: offer.quantity }], offer.delivery.optionId, deadlineIso, intent?.deadlineText ?? intent?.deadlineLocalTime ?? null);
  const budgetMinor = intentBudget(conv);
  if (budgetMinor !== null && built.terms.amountMinor > budgetMinor) {
    throw new ApiError(409, "OVER_BUDGET", `Сумма ${formatMoney(built.terms.amountMinor)} превышает ваш бюджет ${formatMoney(budgetMinor)}`);
  }
  if (deadlineIso && Date.parse(built.terms.deliveryOption.etaIso) > Date.parse(deadlineIso)) {
    throw new ApiError(409, "DEADLINE_NOT_MET", "Вариант больше не успевает к сроку — запросите подбор заново");
  }
  const record = insertPromise(merchant, sessionId, "PROMISE_AI", intent?.goal ?? "Покупка через ассистента", intent, built, intent?.priority ?? "OTHER");
  conv.promiseId = record.id;
  conversations.save(conv);
  agentRuns.linkConversationToPromise(merchant.id, conversationId, record.id);
  experiments.add({ merchantId: merchant.id, sessionId, mode: "PROMISE_AI", eventName: "user_action", metadata: { type: "choose_offer" } });
  experiments.add({ merchantId: merchant.id, sessionId, mode: "PROMISE_AI", eventName: "promise_created", metadata: { promiseId: record.id } });
  return record;
}

function intentBudget(conv: { intent: BuyerIntent | null }): number | null {
  const b = conv.intent?.budgetMaxMajor;
  return b && b > 0 ? Math.round(b) * 100 : null;
}

export function createPromiseFromCart(merchant: Merchant, sessionId: string, lines: CartLine[], deliveryOptionId: string): PromiseRecord {
  const built = buildTerms(merchant, lines, deliveryOptionId, null, null);
  const record = insertPromise(merchant, sessionId, "BASELINE", "Заказ из каталога", null, built, "OTHER");
  experiments.add({ merchantId: merchant.id, sessionId, mode: "BASELINE", eventName: "promise_created", metadata: { promiseId: record.id } });
  return record;
}

/**
 * Explicit buyer consent. The client must echo the exact terms version+hash it displayed.
 * If the catalog changed in the meantime, a new version is issued and consent is refused.
 */
export function approvePromise(
  merchant: Merchant,
  promise: PromiseRecord,
  input: { termsVersion: number; termsHash: string; contact: BuyerContact },
): PromiseRecord {
  if (promise.status !== "READY_FOR_APPROVAL") throw new ApiError(409, "INVALID_STATE", "Promise не ожидает согласия");
  if (input.termsVersion !== promise.termsVersion || input.termsHash !== promise.termsHash) {
    throw new ApiError(409, "TERMS_CHANGED", "Условия изменились — проверьте карточку и подтвердите заново");
  }
  const rebuilt = rebuildIfChanged(merchant, promise);
  if (rebuilt) throw new ApiError(409, "TERMS_CHANGED", "Цена или наличие изменились — показана новая версия условий");
  if (merchant.config.receipt.enabled && !input.contact.email && !input.contact.phone) {
    throw new ApiError(400, "CONTACT_REQUIRED", "Для чека нужна почта или телефон");
  }
  // Consent to a deadline that can no longer be met would take money for a broken promise.
  assertDeadlineAchievable(merchant, promise);
  assertTransition(promise.status, "APPROVED");
  const now = nowIso();
  const okUpdate = tx(() => {
    const updated = promises.update(merchant.id, promise.id, "READY_FOR_APPROVAL", {
      status: "APPROVED",
      approvedAt: now,
      approvedTermsHash: promise.termsHash,
      buyerContact: input.contact,
    });
    if (updated) {
      timeline.add({
        merchantId: merchant.id,
        promiseId: promise.id,
        eventType: "buyer_approved",
        source: "HUMAN",
        actor: "Покупатель",
        title: `Покупатель подтвердил условия v${promise.termsVersion}: ${formatMoney(promise.amountMinor)}`,
        metadata: { termsHash: promise.termsHash },
      });
    }
    return updated;
  });
  if (!okUpdate) throw new ApiError(409, "INVALID_STATE", "Статус Promise уже изменился");
  experiments.add({ merchantId: merchant.id, sessionId: promise.sessionId, mode: promise.mode, eventName: "user_action", metadata: { type: "approve" } });
  experiments.add({ merchantId: merchant.id, sessionId: promise.sessionId, mode: promise.mode, eventName: "approved" });
  return promises.get(merchant.id, promise.id)!;
}

/**
 * Re-validate terms against the catalog. If anything the buyer agreed to changed, store a new
 * version (status back to READY_FOR_APPROVAL) and return it; otherwise return null.
 */
export function rebuildIfChanged(merchant: Merchant, promise: PromiseRecord): PromiseRecord | null {
  let built: ReturnType<typeof buildTerms>;
  try {
    built = buildTerms(
      merchant,
      promise.terms.items.map((i) => ({ sku: i.sku, quantity: i.quantity })),
      promise.terms.deliveryOption.id,
      promise.terms.deadlineIso,
      promise.terms.deadlineText,
      promise.createdAt,
    );
  } catch (e) {
    if (e instanceof ApiError && ["ITEM_UNAVAILABLE", "OUT_OF_STOCK"].includes(e.code)) throw e;
    throw e;
  }
  const hash = termsFingerprint(built.terms);
  if (hash === promise.termsHash) return null;
  const from = promise.status;
  if (!["READY_FOR_APPROVAL", "APPROVED"].includes(from)) throw new ApiError(409, "TERMS_CHANGED", "Условия изменились после оплаты — нужен сотрудник");
  const ok = promises.update(merchant.id, promise.id, from, {
    status: "READY_FOR_APPROVAL",
    terms: built.terms,
    termsVersion: promise.termsVersion + 1,
    termsHash: hash,
    amountMinor: built.terms.amountMinor,
    approvedAt: null,
    approvedTermsHash: null,
  });
  if (ok) {
    timeline.add({
      merchantId: merchant.id,
      promiseId: promise.id,
      eventType: "terms_changed",
      source: "LIVE_APP",
      actor: "PROMISE.OS",
      title: `Условия изменились (каталог) → версия ${promise.termsVersion + 1}, нужно новое согласие`,
      metadata: { oldAmount: promise.amountMinor, newAmount: built.terms.amountMinor },
    });
  }
  return promises.get(merchant.id, promise.id);
}

export function cancelPromise(merchant: Merchant, promise: PromiseRecord, actor: "Покупатель" | "Сотрудник") {
  if (!["READY_FOR_APPROVAL", "APPROVED", "DRAFT", "NEEDS_CLARIFICATION"].includes(promise.status)) {
    throw new ApiError(409, "INVALID_STATE", "Отменить можно только до начала оплаты");
  }
  assertTransition(promise.status, "CANCELLED");
  // A recovery invoice (sales recovery) may be payable right now: cancelling would let the buyer pay for a cancelled order.
  const held = recoveryCases.forPromise(merchant.id, promise.id).find((c) => c.activeLock);
  if (held) {
    throw new ApiError(409, "RECOVERY_INVOICE_ACTIVE", "По заказу выставлен повторный счёт (возврат продаж) — отменить заказ сейчас нельзя: счёт ещё можно оплатить. Дождитесь, пока он истечёт, или свяжитесь с магазином", {
      caseId: held.id,
      state: held.state,
    });
  }
  if (promises.update(merchant.id, promise.id, promise.status, { status: "CANCELLED" })) {
    timeline.add({ merchantId: merchant.id, promiseId: promise.id, eventType: "cancelled", source: "HUMAN", actor, title: `${actor} отменил Promise до оплаты` });
  }
}
