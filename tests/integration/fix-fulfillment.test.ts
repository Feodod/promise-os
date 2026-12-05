import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CONTACT, approvedPromise, installFake, merchant, paidPromise, promiseFromChat, resetWorld } from "../fixtures/flow";
import type { FakeYooKassaMcp } from "../fixtures/fake-yookassa-mcp";
import { setTransportFactoryForTests } from "@/lib/server/mcp/client";
import { simulateDelayAndRecover, simulateDelivered, staffDecideRecovery, startDemoOrderWithoutPayment } from "@/lib/server/fulfillment";
import { approvePromise } from "@/lib/server/promise-service";
import { refreshPayment, startPayment } from "@/lib/server/payment-service";
import { requestRefund } from "@/lib/server/refund-service";
import { agentActions, merchants, promises, timeline } from "@/lib/server/repo";
import { ApiError } from "@/lib/server/context";

let fake: FakeYooKassaMcp;

beforeAll(() => {
  fake = installFake();
});
afterAll(() => setTransportFactoryForTests(null));
beforeEach(() => resetWorld(fake));
afterEach(() => {
  vi.useRealTimers();
});

/** Only the wall clock is faked: timers used by the MCP fake keep working. */
function setClock(iso: string) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(iso));
}

function minutesFrom(iso: string, minutes: number) {
  return new Date(Date.parse(iso) + minutes * 60_000).toISOString();
}

async function expectApiError(p: Promise<unknown> | (() => unknown), code: string): Promise<ApiError> {
  let err: unknown;
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ApiError);
  expect((err as ApiError).code).toBe(code);
  return err as ApiError;
}

function recoveryActions(merchantId: string, promiseId: string) {
  return agentActions.forPromise(merchantId, promiseId).filter((a) => a.actionType === "recovery");
}

describe("#7: deadline and ETA are re-checked when time has passed", () => {
  it("approval after the deadline can no longer be met → 409 DEADLINE_NOT_MET, status unchanged", async () => {
    const m = merchant();
    const { promise } = await promiseFromChat(m);
    expect(promise.deadlineAt).toBeTruthy();
    // 30 minutes before the deadline: prep + courier cannot make it any more.
    setClock(minutesFrom(promise.deadlineAt!, -30));
    await expectApiError(() => approvePromise(m, promise, { termsVersion: promise.termsVersion, termsHash: promise.termsHash, contact: CONTACT }), "DEADLINE_NOT_MET");
    expect(promises.get(m.id, promise.id)!.status).toBe("READY_FOR_APPROVAL");

    // Past the deadline as well.
    setClock(minutesFrom(promise.deadlineAt!, 60));
    await expectApiError(() => approvePromise(m, promise, { termsVersion: promise.termsVersion, termsHash: promise.termsHash, contact: CONTACT }), "DEADLINE_NOT_MET");
  });

  it("monitoring recomputes the ETA from now (not the creation-time forecast)", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    const creationEta = p.delivery.etaIso;
    // Demo order started 2 hours later, still comfortably before tomorrow's deadline.
    const later = minutesFrom(new Date().toISOString(), 120);
    setClock(later);
    startDemoOrderWithoutPayment(m, p.id);
    const monitored = promises.get(m.id, p.id)!;
    expect(monitored.status).toBe("FULFILLMENT_MONITORING");
    expect(Date.parse(monitored.delivery.etaIso)).toBeGreaterThan(Date.parse(creationEta));
    expect(Date.parse(monitored.delivery.etaIso)).toBeGreaterThan(Date.parse(later));
    const assigned = timeline.forPromise(m.id, p.id).find((e) => e.eventType === "courier_assigned");
    expect(assigned?.metadata).toEqual({ etaIso: monitored.delivery.etaIso });
  });

  it("fresh ETA misses the deadline at the start and no option can make it → AWAITING_HUMAN, never FULFILLED", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    // 40 min before the deadline: 30 min prep + any courier cannot make it (approval would say DEADLINE_NOT_MET too).
    setClock(minutesFrom(p.deadlineAt!, -40));
    startDemoOrderWithoutPayment(m, p.id);
    const after = promises.get(m.id, p.id)!;
    const types = timeline.forPromise(m.id, p.id).map((e) => e.eventType);
    expect(types).toEqual(expect.arrayContaining(["fulfillment_started", "courier_assigned", "at_risk", "escalated"]));
    expect(types).not.toContain("recovery_applied");
    expect(after.status).toBe("AWAITING_HUMAN");
    expect(after.rescueSpentMinor).toBe(0);
    const actions = recoveryActions(m.id, p.id);
    expect(actions).toHaveLength(1);
    expect(actions[0].decision).toBe("NO_VALID_OPTION");
    expect(staffDecideRecovery(m, actions[0].id, "reject", null).status).toBe("AT_RISK");
    expect(simulateDelivered(m, p.id).status).toBe("FAILED");
  });

  it("paid after the deadline → never FULFILLED with the stale ETA; delivered at ≥ now → FAILED", async () => {
    const m = merchant();
    const approved = await approvedPromise(m);
    const creationEta = approved.delivery.etaIso;
    const started = await startPayment(m, approved.id);
    fake.setPaymentStatus(started.payment.externalPaymentId!, "succeeded");
    const lateNow = minutesFrom(approved.deadlineAt!, 60);
    setClock(lateNow);
    await refreshPayment(m, approved.id, { force: true });

    const p = promises.get(m.id, approved.id)!;
    // No recovery option can save a deadline in the past → staff decides.
    expect(p.status).toBe("AWAITING_HUMAN");
    expect(Date.parse(p.delivery.etaIso)).toBeGreaterThan(Date.parse(creationEta));
    const [action] = recoveryActions(m.id, p.id);
    expect(action.decision).toBe("NO_VALID_OPTION");
    expect(action.status).toBe("AWAITING_HUMAN");

    await expectApiError(() => staffDecideRecovery(m, action.id, "approve", null), "NO_OPTION");
    expect(staffDecideRecovery(m, action.id, "reject", null).status).toBe("AT_RISK");
    const delivered = simulateDelivered(m, p.id);
    expect(delivered.status).toBe("FAILED");
    expect(Date.parse(delivered.delivery.deliveredAt!)).toBeGreaterThanOrEqual(Date.parse(lateNow));
  });
});

describe("#8: staff approval re-evaluates the stored option", () => {
  it("deadline passed while waiting for staff → 409 RECOVERY_STALE, nothing applied, action stays open", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    startDemoOrderWithoutPayment(m, p.id);
    const { action } = await simulateDelayAndRecover(m, p.id, { delayMinutesAfterDeadline: 30, altExtraCostMinor: 65_000 });
    expect(action?.status).toBe("AWAITING_HUMAN");

    setClock(minutesFrom(p.deadlineAt!, 30));
    const err = await expectApiError(() => staffDecideRecovery(m, action!.id, "approve", "ок"), "RECOVERY_STALE");
    expect(err.status).toBe(409);
    const cur = promises.get(m.id, p.id)!;
    expect(cur.status).toBe("AWAITING_HUMAN");
    expect(cur.rescueSpentMinor).toBe(0);
    expect(cur.delivery.provider).not.toBe("Demo Express Courier");
    expect(agentActions.get(m.id, action!.id)!.status).toBe("AWAITING_HUMAN");
    expect(timeline.forPromise(m.id, p.id).some((e) => e.eventType === "recovery_applied")).toBe(false);

    // Reject still works and leads to AT_RISK.
    expect(staffDecideRecovery(m, action!.id, "reject", null).status).toBe("AT_RISK");
  });

  it("still within the deadline → staff may override the budget check", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    startDemoOrderWithoutPayment(m, p.id);
    const { action } = await simulateDelayAndRecover(m, p.id, { delayMinutesAfterDeadline: 30, altExtraCostMinor: 65_000 });
    const applied = staffDecideRecovery(m, action!.id, "approve", null);
    expect(applied.status).toBe("FULFILLMENT_MONITORING");
    expect(applied.rescueSpentMinor).toBe(65_000);
    expect(timeline.forPromise(m.id, p.id).find((e) => e.eventType === "staff_approved")?.title).toContain("сверх лимита");
  });
});

describe("#21: REQUIRE_BUYER_CONSENT option cannot be approved by staff", () => {
  it("approve → 409 POLICY_FORBIDS, action stays AWAITING_HUMAN; reject works", async () => {
    const m0 = merchant();
    merchants.updatePolicy(m0.id, { ...m0.policy, allowedActions: ["substitute_item", "notify_customer"], requireBuyerConsentForItemChange: true });
    const m = merchant();
    const p = await approvedPromise(m);
    startDemoOrderWithoutPayment(m, p.id);
    const { promise, action } = await simulateDelayAndRecover(m, p.id, { delayMinutesAfterDeadline: 30, altExtraCostMinor: 45_000 });
    expect(promise.status).toBe("AWAITING_HUMAN");
    expect(action?.decision).toBe("REQUIRE_BUYER_CONSENT");
    expect((action!.proposal as { selectedOptionId: string }).selectedOptionId).toBe("substitute-ready-item");

    await expectApiError(() => staffDecideRecovery(m, action!.id, "approve", null), "POLICY_FORBIDS");
    expect(agentActions.get(m.id, action!.id)!.status).toBe("AWAITING_HUMAN");
    expect(promises.get(m.id, p.id)!.status).toBe("AWAITING_HUMAN");
    expect(staffDecideRecovery(m, action!.id, "reject", null).status).toBe("AT_RISK");
  });
});

describe("#12: AT_RISK is not a dead end", () => {
  it("after a rejected recovery, a new delay simulation and the delivered event both work", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    startDemoOrderWithoutPayment(m, p.id);
    const first = await simulateDelayAndRecover(m, p.id, { delayMinutesAfterDeadline: 30, altExtraCostMinor: 65_000 });
    expect(staffDecideRecovery(m, first.action!.id, "reject", null).status).toBe("AT_RISK");

    // New delay from AT_RISK with a cheaper courier → applied automatically.
    const second = await simulateDelayAndRecover(m, p.id, { delayMinutesAfterDeadline: 30, altExtraCostMinor: 45_000 });
    expect(second.action?.status).toBe("AUTO_APPLIED");
    expect(second.promise.status).toBe("FULFILLMENT_MONITORING");
    expect(agentActions.get(m.id, first.action!.id)!.status).toBe("REJECTED");

    expect(simulateDelivered(m, p.id).status).toBe("FULFILLED");
  });

  it("delivered from AT_RISK closes the Promise", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    startDemoOrderWithoutPayment(m, p.id);
    const { action } = await simulateDelayAndRecover(m, p.id, { delayMinutesAfterDeadline: 30, altExtraCostMinor: 65_000 });
    staffDecideRecovery(m, action!.id, "reject", null);
    expect(simulateDelivered(m, p.id).status).toBe("FAILED");
  });
});

describe("#20: concurrent delay simulations never record an unapplied action", () => {
  it("the request whose snapshot went stale during the LLM call aborts without writing an action", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    startDemoOrderWithoutPayment(m, p.id);

    const t0 = new Date().toISOString();
    setClock(t0);
    // A: FM → AT_RISK, then awaits the LLM.
    const a = simulateDelayAndRecover(m, p.id, { delayMinutesAfterDeadline: 30, altExtraCostMinor: 45_000 });
    // B (a second tab), a moment later: AT_RISK, new ETA written, awaits the LLM too.
    setClock(minutesFrom(t0, 0.05));
    const b = simulateDelayAndRecover(m, p.id, { delayMinutesAfterDeadline: 40, altExtraCostMinor: 45_000 });
    const [ra, rb] = await Promise.allSettled([a, b]);

    expect(ra.status).toBe("rejected");
    expect((ra as PromiseRejectedResult).reason).toBeInstanceOf(ApiError);
    expect(((ra as PromiseRejectedResult).reason as ApiError).code).toBe("CONCURRENT_UPDATE");
    expect(rb.status).toBe("fulfilled");

    const actions = recoveryActions(m.id, p.id);
    expect(actions).toHaveLength(1);
    expect(actions[0].status).toBe("AUTO_APPLIED");
    const cur = promises.get(m.id, p.id)!;
    expect(cur.status).toBe("FULFILLMENT_MONITORING");
    expect(cur.rescueSpentMinor).toBe(45_000);
    expect(agentActions.awaitingHuman(m.id)).toHaveLength(0);
  });
});

describe("#24: delay simulation supersedes only recovery actions", () => {
  it("a pending refund approval survives a delay simulation", async () => {
    const m = merchant();
    const p = await paidPromise(m, fake);
    requestRefund(m, p.id, 100_000, "Покупатель передумал", "Покупатель");
    const refundAction = agentActions.forPromise(m.id, p.id).find((a) => a.actionType === "refund")!;
    expect(refundAction.status).toBe("AWAITING_HUMAN");

    await simulateDelayAndRecover(m, p.id, { delayMinutesAfterDeadline: 30, altExtraCostMinor: 45_000 });
    expect(agentActions.get(m.id, refundAction.id)!.status).toBe("AWAITING_HUMAN");
    expect(agentActions.awaitingHuman(m.id).map((a) => a.id)).toContain(refundAction.id);
  });
});
