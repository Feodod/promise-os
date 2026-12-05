import type { PromiseStatus } from "./types";

/**
 * Allowed Promise transitions. Invariants enforced here and by the callers:
 *  - PAID only from PAYMENT_PENDING (and only after get_payment === "succeeded", checked by the payment service);
 *  - FULFILLED only from monitoring states and only on a confirmed delivery event;
 *  - terminal states never move.
 */
const TRANSITIONS: Record<PromiseStatus, PromiseStatus[]> = {
  DRAFT: ["NEEDS_CLARIFICATION", "READY_FOR_APPROVAL", "CANCELLED"],
  NEEDS_CLARIFICATION: ["READY_FOR_APPROVAL", "CANCELLED"],
  READY_FOR_APPROVAL: ["APPROVED", "READY_FOR_APPROVAL", "CANCELLED"],
  // APPROVED -> FULFILLMENT_MONITORING only for explicit demo orders without payment (checked by caller).
  APPROVED: ["PAYMENT_PENDING", "READY_FOR_APPROVAL", "CANCELLED", "FULFILLMENT_MONITORING"],
  PAYMENT_PENDING: ["PAID", "APPROVED", "AWAITING_HUMAN", "CANCELLED"],
  PAID: ["FULFILLMENT_MONITORING"],
  FULFILLMENT_MONITORING: ["AT_RISK", "FULFILLED", "FAILED"],
  AT_RISK: ["RECOVERY_PROPOSED", "AWAITING_HUMAN", "FULFILLMENT_MONITORING", "FULFILLED", "FAILED"],
  RECOVERY_PROPOSED: ["FULFILLMENT_MONITORING", "AWAITING_HUMAN", "AT_RISK", "FULFILLED", "FAILED"],
  AWAITING_HUMAN: ["FULFILLMENT_MONITORING", "AT_RISK", "PAYMENT_PENDING", "PAID", "APPROVED", "FULFILLED", "FAILED", "CANCELLED"],
  FULFILLED: [],
  FAILED: [],
  CANCELLED: [],
};

export function canTransition(from: PromiseStatus, to: PromiseStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export class InvalidTransitionError extends Error {
  constructor(
    public readonly from: PromiseStatus,
    public readonly to: PromiseStatus,
  ) {
    super(`Недопустимый переход Promise: ${from} → ${to}`);
  }
}

export function assertTransition(from: PromiseStatus, to: PromiseStatus) {
  if (!canTransition(from, to)) throw new InvalidTransitionError(from, to);
}

export function isTerminal(status: PromiseStatus) {
  return TRANSITIONS[status].length === 0;
}

/** Statuses where fulfillment events (ETA, delivered) are meaningful. */
export const MONITORED_STATUSES: PromiseStatus[] = [
  "FULFILLMENT_MONITORING",
  "AT_RISK",
  "RECOVERY_PROPOSED",
  "AWAITING_HUMAN",
];

/**
 * Decide the status after a delivery-confirmed event. ETA alone never fulfils a Promise.
 * Late delivery fails the Promise (the buyer's critical condition was the deadline).
 */
export function statusAfterDelivered(
  current: PromiseStatus,
  deliveredAtIso: string,
  deadlineIso: string | null,
): PromiseStatus {
  if (!MONITORED_STATUSES.includes(current)) {
    throw new InvalidTransitionError(current, "FULFILLED");
  }
  if (deadlineIso && Date.parse(deliveredAtIso) > Date.parse(deadlineIso)) return "FAILED";
  return "FULFILLED";
}
