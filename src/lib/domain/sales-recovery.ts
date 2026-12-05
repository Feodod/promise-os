import { z } from "zod";
import { formatMoney } from "./money";

/**
 * Sales Recovery — deterministic policy for unpaid orders.
 *
 * The decision model (LLM / Jev) only returns probabilities (reason, wants to buy, asked not to contact,
 * urgency). THIS code decides the action, the discount and the new amount. The model never sets
 * amounts, discounts or statuses — text in the buyer chat ("сделай скидку 90%") cannot change them.
 * Pure module: no server imports.
 */

export const RECOVERY_REASONS = [
  "PRICE_TOO_HIGH",
  "PAYMENT_FAILED",
  "DISTRACTED",
  "DELIVERY_TERMS",
  "NEEDS_INFO",
  "CHANGED_MIND",
  "OTHER",
] as const;
export type RecoveryReason = (typeof RECOVERY_REASONS)[number];

export const REASON_LABELS: Record<RecoveryReason, string> = {
  PRICE_TOO_HIGH: "Дорого",
  PAYMENT_FAILED: "Не прошла оплата",
  DISTRACTED: "Отвлёкся / забыл",
  DELIVERY_TERMS: "Вопрос по доставке",
  NEEDS_INFO: "Нужна информация о товаре",
  CHANGED_MIND: "Передумал",
  OTHER: "Другое",
};

/** Option descriptions for the `reason` Choice question (what the model reads). */
export const REASON_DESCRIPTIONS: Record<RecoveryReason, string> = {
  PRICE_TOO_HIGH: "Покупателя остановила цена: пишет, что дорого, просит скидку или ищет дешевле",
  PAYMENT_FAILED: "Покупатель хотел оплатить, но платёж не прошёл: отказ карты, ошибка банка, отменённый платёж",
  DISTRACTED: "Покупатель отвлёкся или забыл оплатить, явных возражений нет",
  DELIVERY_TERMS: "Покупателя не устроили или не ясны условия доставки: срок, время, адрес, стоимость доставки",
  NEEDS_INFO: "Покупателю не хватает информации о товаре: состав, размер, вид, наличие",
  CHANGED_MIND: "Покупатель передумал покупать или купил в другом месте",
  OTHER: "Иная причина или данных недостаточно",
};

export const RECOVERY_ACTIONS = ["REISSUE_INVOICE", "REISSUE_WITH_DISCOUNT", "ESCALATE_TO_MANAGER", "DO_NOT_CONTACT", "WAIT"] as const;
export type RecoveryAction = (typeof RECOVERY_ACTIONS)[number];

export const ACTION_LABELS: Record<RecoveryAction, string> = {
  REISSUE_INVOICE: "Выставить повторный счёт",
  REISSUE_WITH_DISCOUNT: "Выставить счёт со скидкой",
  ESCALATE_TO_MANAGER: "Передать менеджеру",
  DO_NOT_CONTACT: "Не беспокоить покупателя",
  WAIT: "Подождать",
};

/** Reasons that need a human answer (a new invoice does not solve them). */
export const HUMAN_ANSWER_REASONS: readonly RecoveryReason[] = ["NEEDS_INFO", "DELIVERY_TERMS"];

/** Noul threshold above which the buyer is treated as having asked not to be contacted. */
export const DO_NOT_CONTACT_THRESHOLD = 0.5;

export const RecoveryPolicySchema = z.strictObject({
  enabled: z.boolean(),
  /** The order must be unpaid at least this long. */
  minAgeMinutes: z.number().int().min(0),
  /** Older orders are not contacted. */
  maxAgeHours: z.number().int().positive(),
  /** Recovery invoices (create_invoice) per order, counted across reopens; the buyer's own checkout attempts are not counted. */
  maxInvoicesPerOrder: z.number().int().min(0),
  maxDiscountPercent: z.number().min(0).max(50),
  discountOnlyForReasons: z.array(z.enum(RECOVERY_REASONS)),
  /** Noul threshold to contact at all. */
  minWantsToBuy: z.number().min(0).max(1),
  /** Reason Choice confidence; below → ESCALATE. */
  minConfidence: z.number().min(0).max(1),
  invoiceTtlHours: z.number().int().min(1).max(720),
  /** false → staff approves every invoice. */
  autoApprove: z.boolean(),
});
export type RecoveryPolicy = z.infer<typeof RecoveryPolicySchema>;

export const DEFAULT_RECOVERY_POLICY: RecoveryPolicy = {
  enabled: true,
  minAgeMinutes: 15,
  maxAgeHours: 72,
  maxInvoicesPerOrder: 2,
  maxDiscountPercent: 10,
  discountOnlyForReasons: ["PRICE_TOO_HIGH"],
  minWantsToBuy: 0.5,
  minConfidence: 0.6,
  invoiceTtlHours: 24,
  autoApprove: false,
};

export type RecoveryDecisionInput = {
  reason: { choice: RecoveryReason; probabilities: Record<RecoveryReason, number>; confidence: number };
  /** Noul 0..1 */
  wantsToBuy: number;
  /** Noul 0..1 */
  askedNotToContact: number;
  /** Score 1..5 (expected value). Informational only: it never changes the discount or the amount. */
  urgency: number;
  orderAgeMinutes: number;
  invoicesSoFar: number;
  amountMinor: number;
};

export type PolicyCheckResult = { id: string; label: string; passed: boolean; detail: string };

export type RecoveryPlan = {
  action: RecoveryAction;
  /** 0 unless REISSUE_WITH_DISCOUNT. */
  discountPercent: number;
  /** Computed by code from amountMinor and discountPercent; never above amountMinor. */
  newAmountMinor: number;
  /** true if policy.autoApprove is false OR action is ESCALATE_TO_MANAGER. */
  requiresHuman: boolean;
  /** Every rule evaluated, in order. The first failed rule (if any) determines the action. */
  checks: PolicyCheckResult[];
  /** Russian one-liner. */
  summary: string;
};

/**
 * Discounted amount in kopecks. The discount is rounded DOWN to whole kopecks, so the buyer never gets
 * more than the policy percent and the result is never above the original amount.
 * Percent is handled with 2 decimal places (e.g. 7.5 %) without float drift.
 */
export function applyDiscount(amountMinor: number, discountPercent: number): number {
  assertAmount(amountMinor);
  if (!Number.isFinite(discountPercent) || discountPercent < 0 || discountPercent > 100) {
    throw new Error("discountPercent must be within 0..100");
  }
  const basisPoints = Math.round(discountPercent * 100); // 10 % → 1000
  const discountMinor = Math.floor((amountMinor * basisPoints) / 10_000);
  return Math.min(amountMinor, Math.max(0, amountMinor - discountMinor));
}

/** One order line (item or paid delivery) as it goes into an invoice cart / receipt. */
export type OrderLine = { description: string; unitMinor: number; quantity: number; subject: string };
export type PricedLine = OrderLine & { finalUnitMinor: number };

/**
 * Spread the discount (original total − new amount) over the lines proportionally, in whole kopecks, splitting a
 * line in two when its quantity does not divide the discount evenly. Σ finalUnit × quantity === newAmountMinor exactly,
 * which YooKassa requires for both the cart and the receipt. Used for recovery invoices and for the receipt of a full
 * refund of a discounted (recovered) payment.
 */
export function priceLines(lines: OrderLine[], newAmountMinor: number): PricedLine[] {
  const total = lines.reduce((s, l) => s + l.unitMinor * l.quantity, 0);
  if (!(newAmountMinor >= 0 && newAmountMinor <= total)) throw new Error("new amount must be within 0..order total");
  const discount = total - newAmountMinor;
  const perLine = lines.map((l) => (total === 0 ? 0 : Math.floor((discount * l.unitMinor * l.quantity) / total)));
  let rest = discount - perLine.reduce((s, d) => s + d, 0);
  const order = lines.map((l, i) => i).sort((a, b) => lines[b].unitMinor * lines[b].quantity - lines[a].unitMinor * lines[a].quantity);
  while (rest > 0) {
    let moved = false;
    for (const i of order) {
      if (rest === 0) break;
      if (perLine[i] < lines[i].unitMinor * lines[i].quantity) {
        perLine[i]++;
        rest--;
        moved = true;
      }
    }
    if (!moved) throw new Error("discount cannot be distributed");
  }
  const out: PricedLine[] = [];
  lines.forEach((l, i) => {
    const base = Math.floor(perLine[i] / l.quantity);
    const extra = perLine[i] % l.quantity;
    if (l.quantity - extra > 0) out.push({ ...l, quantity: l.quantity - extra, finalUnitMinor: l.unitMinor - base });
    if (extra > 0) out.push({ ...l, quantity: extra, finalUnitMinor: l.unitMinor - base - 1 });
  });
  const sum = out.reduce((s, l) => s + l.finalUnitMinor * l.quantity, 0);
  if (sum !== newAmountMinor || out.some((l) => l.finalUnitMinor < 0)) throw new Error("invoice lines do not add up");
  return out;
}

function assertAmount(amountMinor: number) {
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) {
    throw new Error("amountMinor must be a non-negative safe integer in minor units");
  }
}

const isUnit = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
const pct = (v: number) => `${Math.round(v * 100)}%`;

/** Model output sanity: everything the policy reads must be a finite number in range and a known reason. */
function modelOutputProblems(input: RecoveryDecisionInput): string[] {
  const problems: string[] = [];
  if (!(RECOVERY_REASONS as readonly string[]).includes(input.reason?.choice)) problems.push("неизвестная причина");
  if (!isUnit(input.reason?.confidence)) problems.push("уверенность вне 0..1");
  const probs = input.reason?.probabilities ?? ({} as Record<RecoveryReason, number>);
  if (!RECOVERY_REASONS.every((r) => isUnit(probs[r]))) problems.push("распределение причин некорректно");
  if (!isUnit(input.wantsToBuy)) problems.push("«хочет купить» вне 0..1");
  if (!isUnit(input.askedNotToContact)) problems.push("«просил не писать» вне 0..1");
  if (!Number.isFinite(input.urgency)) problems.push("срочность не число");
  if (!Number.isFinite(input.orderAgeMinutes) || input.orderAgeMinutes < 0) problems.push("возраст заказа некорректен");
  if (!Number.isSafeInteger(input.invoicesSoFar) || input.invoicesSoFar < 0) problems.push("число счетов некорректно");
  return problems;
}

function formatAge(minutes: number): string {
  if (!Number.isFinite(minutes)) return "—";
  if (minutes < 60) return `${Math.floor(minutes)} мин`;
  const h = Math.floor(minutes / 60);
  const m = Math.floor(minutes % 60);
  return m ? `${h} ч ${m} мин` : `${h} ч`;
}

/**
 * Decide what to do with an unpaid order. Rule order (first failed rule wins):
 *  1. module disabled                        → WAIT
 *  2. model output invalid                    → ESCALATE_TO_MANAGER (extra safety rule)
 *  3. askedNotToContact ≥ 0.5                 → DO_NOT_CONTACT
 *  4. age < minAgeMinutes                     → WAIT
 *  5. age > maxAgeHours                       → DO_NOT_CONTACT
 *  6. invoicesSoFar ≥ maxInvoicesPerOrder     → ESCALATE_TO_MANAGER
 *  7. reason confidence < minConfidence       → ESCALATE_TO_MANAGER
 *  8. wantsToBuy < minWantsToBuy              → DO_NOT_CONTACT
 *  9. reason NEEDS_INFO / DELIVERY_TERMS      → ESCALATE_TO_MANAGER (needs a human answer)
 * 10. reason in discountOnlyForReasons and maxDiscountPercent > 0 → REISSUE_WITH_DISCOUNT
 *     (discount = exactly policy.maxDiscountPercent; urgency deliberately does NOT scale it — the model
 *     must not influence money)
 * 11. otherwise                               → REISSUE_INVOICE
 * All checks are always evaluated and returned, so the UI can show the full picture.
 */
export function planRecovery(input: RecoveryDecisionInput, policy: RecoveryPolicy): RecoveryPlan {
  assertAmount(input.amountMinor);
  const checks: PolicyCheckResult[] = [];
  const reason = input.reason?.choice;
  const reasonLabel = (RECOVERY_REASONS as readonly string[]).includes(reason) ? REASON_LABELS[reason] : String(reason);
  const ageMinutes = input.orderAgeMinutes;
  const maxAgeMinutes = policy.maxAgeHours * 60;

  checks.push({
    id: "enabled",
    label: "Модуль возврата продаж включён",
    passed: policy.enabled,
    detail: policy.enabled ? "Включён в настройках магазина" : "Выключен в настройках магазина — ничего не делаем",
  });

  const problems = modelOutputProblems(input);
  checks.push({
    id: "model_output",
    label: "Ответ модели корректен",
    passed: problems.length === 0,
    detail: problems.length === 0 ? "Все вероятности в диапазоне 0..1, причина из списка" : `Проблемы: ${problems.join("; ")}`,
  });

  const noContact = isUnit(input.askedNotToContact) && input.askedNotToContact < DO_NOT_CONTACT_THRESHOLD;
  checks.push({
    id: "not_asked_no_contact",
    label: "Покупатель не просил его не беспокоить",
    passed: noContact,
    detail: `Вероятность просьбы не писать: ${isUnit(input.askedNotToContact) ? pct(input.askedNotToContact) : "—"} (порог ${pct(DO_NOT_CONTACT_THRESHOLD)})`,
  });

  const oldEnough = Number.isFinite(ageMinutes) && ageMinutes >= policy.minAgeMinutes;
  checks.push({
    id: "min_age",
    label: "Заказ не оплачен достаточно долго",
    passed: oldEnough,
    detail: `Не оплачен ${formatAge(ageMinutes)}; минимум ${formatAge(policy.minAgeMinutes)}`,
  });

  const notTooOld = Number.isFinite(ageMinutes) && ageMinutes <= maxAgeMinutes;
  checks.push({
    id: "max_age",
    label: "Заказ ещё не слишком старый",
    passed: notTooOld,
    detail: `Не оплачен ${formatAge(ageMinutes)}; максимум ${policy.maxAgeHours} ч`,
  });

  const underLimit = Number.isSafeInteger(input.invoicesSoFar) && input.invoicesSoFar < policy.maxInvoicesPerOrder;
  checks.push({
    id: "invoice_limit",
    label: "Лимит счетов на заказ не исчерпан",
    passed: underLimit,
    detail: `Повторных счетов по заказу уже выставлено: ${input.invoicesSoFar}; лимит ${policy.maxInvoicesPerOrder}`,
  });

  const confident = isUnit(input.reason?.confidence) && input.reason.confidence >= policy.minConfidence;
  checks.push({
    id: "confidence",
    label: "Модель уверена в причине",
    passed: confident,
    detail: `Причина «${reasonLabel}», уверенность ${isUnit(input.reason?.confidence) ? pct(input.reason.confidence) : "—"} (порог ${pct(policy.minConfidence)})`,
  });

  // Checked before "wants to buy": a buyer who hesitates because of an open question (delivery time,
  // allergens…) has not changed their mind — a person should answer, not the bot go silent.
  const needsHumanAnswer = HUMAN_ANSWER_REASONS.includes(reason);
  checks.push({
    id: "reason_automatable",
    label: "Причину решает повторный счёт",
    passed: !needsHumanAnswer,
    detail: needsHumanAnswer
      ? `«${reasonLabel}» — покупателю нужен ответ человека, а не новый счёт`
      : `«${reasonLabel}» — достаточно повторного счёта`,
  });

  const wants = isUnit(input.wantsToBuy) && input.wantsToBuy >= policy.minWantsToBuy;
  checks.push({
    id: "wants_to_buy",
    label: "Покупатель, вероятно, ещё хочет купить",
    passed: wants,
    detail: `Вероятность: ${isUnit(input.wantsToBuy) ? pct(input.wantsToBuy) : "—"} (порог ${pct(policy.minWantsToBuy)})`,
  });

  const discountAllowed = policy.discountOnlyForReasons.includes(reason) && policy.maxDiscountPercent > 0;
  checks.push({
    id: "discount",
    label: "Скидка разрешена политикой",
    passed: discountAllowed,
    detail: discountAllowed
      ? `Для причины «${reasonLabel}» политика разрешает скидку ${policy.maxDiscountPercent}%`
      : policy.maxDiscountPercent <= 0
        ? "Скидки выключены в политике (0%)"
        : `Скидка только для причин: ${policy.discountOnlyForReasons.map((r) => `«${REASON_LABELS[r]}»`).join(", ") || "—"}`,
  });

  let action: RecoveryAction;
  let why: string;
  if (!policy.enabled) {
    action = "WAIT";
    why = "модуль выключен";
  } else if (problems.length > 0) {
    action = "ESCALATE_TO_MANAGER";
    why = "ответ модели некорректен";
  } else if (!noContact) {
    action = "DO_NOT_CONTACT";
    why = "покупатель просил его не беспокоить";
  } else if (!oldEnough) {
    action = "WAIT";
    why = `заказ не оплачен меньше ${formatAge(policy.minAgeMinutes)}`;
  } else if (!notTooOld) {
    action = "DO_NOT_CONTACT";
    why = `заказ старше ${policy.maxAgeHours} ч`;
  } else if (!underLimit) {
    action = "ESCALATE_TO_MANAGER";
    why = "исчерпан лимит счетов на заказ";
  } else if (!confident) {
    action = "ESCALATE_TO_MANAGER";
    why = "модель не уверена в причине";
  } else if (needsHumanAnswer) {
    action = "ESCALATE_TO_MANAGER";
    why = `причина «${reasonLabel}» требует ответа человека`;
  } else if (!wants) {
    action = "DO_NOT_CONTACT";
    why = "покупатель, вероятно, передумал";
  } else if (discountAllowed) {
    action = "REISSUE_WITH_DISCOUNT";
    why = `причина «${reasonLabel}», скидка по политике`;
  } else {
    action = "REISSUE_INVOICE";
    why = `причина «${reasonLabel}»`;
  }

  const discountPercent = action === "REISSUE_WITH_DISCOUNT" ? policy.maxDiscountPercent : 0;
  const newAmountMinor = discountPercent > 0 ? applyDiscount(input.amountMinor, discountPercent) : input.amountMinor;
  const requiresHuman = !policy.autoApprove || action === "ESCALATE_TO_MANAGER";

  let summary = `${ACTION_LABELS[action]}: ${why}`;
  if (action === "REISSUE_WITH_DISCOUNT") {
    summary += ` — ${formatMoney(input.amountMinor)} → ${formatMoney(newAmountMinor)} (−${discountPercent}%)`;
  } else if (action === "REISSUE_INVOICE") {
    summary += ` — на ${formatMoney(newAmountMinor)}`;
  }
  if ((action === "REISSUE_INVOICE" || action === "REISSUE_WITH_DISCOUNT") && requiresHuman) summary += "; нужно подтверждение сотрудника";
  summary += ".";

  return { action, discountPercent, newAmountMinor, requiresHuman, checks, summary };
}
