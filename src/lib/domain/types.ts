export const PROMISE_STATUSES = [
  "DRAFT",
  "NEEDS_CLARIFICATION",
  "READY_FOR_APPROVAL",
  "APPROVED",
  "PAYMENT_PENDING",
  "PAID",
  "FULFILLMENT_MONITORING",
  "AT_RISK",
  "RECOVERY_PROPOSED",
  "AWAITING_HUMAN",
  "FULFILLED",
  "FAILED",
  "CANCELLED",
] as const;
export type PromiseStatus = (typeof PROMISE_STATUSES)[number];

/** Local lifecycle of one payment attempt. The raw provider status is stored separately. */
export const PAYMENT_ATTEMPT_STATES = [
  "CREATING", // reserved locally, MCP request about to be / being sent
  "PENDING", // provider returned a payment, not yet succeeded
  "SUCCEEDED", // get_payment returned "succeeded"
  "CANCELED", // provider returned "canceled"
  "NOT_SENT", // failed before the request left the app (connect / discovery error)
  "REJECTED", // provider answered with an error: no payment was created
  "OUTCOME_UNKNOWN", // request was sent, response lost (timeout / network)
  "MISMATCH", // provider response does not match the approved terms
  "MANUAL_REVIEW", // reconciliation could not decide unambiguously
] as const;
export type PaymentAttemptState = (typeof PAYMENT_ATTEMPT_STATES)[number];

/** States that hold the per-Promise lock: no second create_payment is allowed while any exists. */
export const ACTIVE_ATTEMPT_STATES: PaymentAttemptState[] = [
  "CREATING",
  "PENDING",
  "SUCCEEDED",
  "OUTCOME_UNKNOWN",
  "MISMATCH",
  "MANUAL_REVIEW",
];

export const EVENT_SOURCES = ["LIVE_MCP", "LIVE_APP", "SIMULATED", "HUMAN", "LLM"] as const;
export type EventSource = (typeof EVENT_SOURCES)[number];

export const SOURCE_LABEL: Record<EventSource, string> = {
  LIVE_MCP: "LIVE MCP",
  LIVE_APP: "LIVE APP",
  SIMULATED: "SIMULATED",
  HUMAN: "HUMAN",
  LLM: "LLM",
};

export type SessionMode = "BASELINE" | "PROMISE_AI";

export type PaymentMode = "LIVE_MCP" | "DEMO_NO_PAYMENT";

export const PROMISE_STATUS_LABEL: Record<PromiseStatus, string> = {
  DRAFT: "Черновик",
  NEEDS_CLARIFICATION: "Нужно уточнение",
  READY_FOR_APPROVAL: "Ждёт согласия покупателя",
  APPROVED: "Условия согласованы",
  PAYMENT_PENDING: "Ожидает оплаты",
  PAID: "Оплачено",
  FULFILLMENT_MONITORING: "Исполнение под контролем",
  AT_RISK: "Под угрозой",
  RECOVERY_PROPOSED: "Предложено решение",
  AWAITING_HUMAN: "Ждёт решения сотрудника",
  FULFILLED: "Исполнено",
  FAILED: "Не исполнено",
  CANCELLED: "Отменено",
};

export const PAYMENT_STATE_LABEL: Record<PaymentAttemptState, string> = {
  CREATING: "Создаётся",
  PENDING: "Ожидает оплаты покупателем",
  SUCCEEDED: "Оплачено (succeeded)",
  CANCELED: "Отменён (canceled)",
  NOT_SENT: "Не отправлен",
  REJECTED: "Отклонён ЮKassa",
  OUTCOME_UNKNOWN: "Результат неизвестен",
  MISMATCH: "Не совпадает с условиями",
  MANUAL_REVIEW: "Ручная сверка",
};
