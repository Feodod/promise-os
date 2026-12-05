import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { approvedPromise, installFake, merchant, paidPromise, resetWorld } from "../fixtures/flow";
import type { FakeYooKassaMcp } from "../fixtures/fake-yookassa-mcp";
import { setTransportFactoryForTests } from "@/lib/server/mcp/client";
import { simulateDelayAndRecover, simulateDelivered, staffDecideRecovery, startDemoOrderWithoutPayment } from "@/lib/server/fulfillment";
import { refundableMinor, requestRefund, staffDecideRefund } from "@/lib/server/refund-service";
import { agentActions, agentRuns, merchants, promises, refunds, timeline } from "@/lib/server/repo";
import { ApiError } from "@/lib/server/context";
import type { PolicyVerdict } from "@/lib/domain/policy";

let fake: FakeYooKassaMcp;

beforeAll(() => {
  fake = installFake();
});
afterAll(() => setTransportFactoryForTests(null));
beforeEach(() => resetWorld(fake));

async function demoMonitoredPromise() {
  const m = merchant();
  const p = await approvedPromise(m);
  startDemoOrderWithoutPayment(m, p.id);
  return { m, p: promises.get(m.id, p.id)! };
}

async function expectApiError(p: Promise<unknown> | (() => unknown), code: string) {
  let err: unknown;
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ApiError);
  expect((err as ApiError).code).toBe(code);
}

describe("I7: delay → Policy Engine recovery", () => {
  it("450 ₽ express courier is within the 500 ₽ rescue budget → applied automatically", async () => {
    const { m, p } = await demoMonitoredPromise();
    expect(p.status).toBe("FULFILLMENT_MONITORING");
    const { promise, action } = await simulateDelayAndRecover(m, p.id, { delayMinutesAfterDeadline: 30, altExtraCostMinor: 45_000 });
    expect(action?.status).toBe("AUTO_APPLIED");
    expect(action?.decision).toBe("AUTO_APPROVE");
    expect(action?.approvalRequired).toBe(false);
    expect(promise.status).toBe("FULFILLMENT_MONITORING");
    expect(promise.rescueSpentMinor).toBe(45_000);
    expect(promise.delivery.provider).toBe("Demo Express Courier");
    expect(Date.parse(promise.delivery.etaIso)).toBeLessThanOrEqual(Date.parse(promise.deadlineAt!));

    const types = timeline.forPromise(m.id, p.id).map((e) => e.eventType);
    expect(types).toEqual(expect.arrayContaining(["eta_update", "at_risk", "policy_pass", "recovery_applied"]));
    // The mock LLM was consulted, but only ranked; its run is recorded.
    expect(agentRuns.forPromise(m.id, p.id).some((r) => r.kind === "recovery" && r.provider === "mock")).toBe(true);
    // Recovery never touches payments / MCP.
    expect(fake.calls).toHaveLength(0);

    // Delivered at the new ETA (before the deadline) → FULFILLED.
    const delivered = simulateDelivered(m, p.id);
    expect(delivered.status).toBe("FULFILLED");
    expect(delivered.delivery.deliveredAt).toBe(promise.delivery.etaIso);
  });

  it("650 ₽ exceeds the budget → AWAITING_HUMAN with an agent action; staff approves → applied", async () => {
    const { m, p } = await demoMonitoredPromise();
    const { promise, action } = await simulateDelayAndRecover(m, p.id, { delayMinutesAfterDeadline: 30, altExtraCostMinor: 65_000 });
    expect(promise.status).toBe("AWAITING_HUMAN");
    expect(promise.rescueSpentMinor).toBe(0);
    expect(action).toBeTruthy();
    expect(action!.status).toBe("AWAITING_HUMAN");
    expect(action!.decision).toBe("REQUIRE_HUMAN");
    expect(action!.approvalRequired).toBe(true);
    expect((action!.policyVerdict as PolicyVerdict).checks.find((c) => c.name.includes("лимит"))?.pass).toBe(false);
    expect(agentActions.awaitingHuman(m.id).map((a) => a.id)).toContain(action!.id);

    // Delivery confirmation is not accepted while a human decision is pending.
    await expectApiError(() => simulateDelivered(m, p.id), "INVALID_STATE");

    const applied = staffDecideRecovery(m, action!.id, "approve", "ок, платим");
    expect(applied.status).toBe("FULFILLMENT_MONITORING");
    expect(applied.rescueSpentMinor).toBe(65_000);
    expect(applied.delivery.provider).toBe("Demo Express Courier");
    expect(agentActions.get(m.id, action!.id)!.status).toBe("APPROVED_APPLIED");
    expect(agentActions.get(m.id, action!.id)!.decidedBy).toBe("staff");
    // Decision is single-use.
    await expectApiError(() => staffDecideRecovery(m, action!.id, "approve", null), "INVALID_STATE");

    expect(simulateDelivered(m, p.id).status).toBe("FULFILLED");
  });

  it("works the same for a really paid Promise", async () => {
    const m = merchant();
    const p = await paidPromise(m, fake);
    const { promise, action } = await simulateDelayAndRecover(m, p.id, { delayMinutesAfterDeadline: 20, altExtraCostMinor: 45_000 });
    expect(action?.status).toBe("AUTO_APPLIED");
    expect(promise.status).toBe("FULFILLMENT_MONITORING");
    expect(promise.rescueSpentMinor).toBe(45_000);
  });

  it("rescue budget is cumulative per Promise: a second 450 ₽ rescue needs staff", async () => {
    const { m, p } = await demoMonitoredPromise();
    await simulateDelayAndRecover(m, p.id, { delayMinutesAfterDeadline: 30, altExtraCostMinor: 45_000 });
    const second = await simulateDelayAndRecover(m, p.id, { delayMinutesAfterDeadline: 30, altExtraCostMinor: 45_000 });
    expect(second.promise.status).toBe("AWAITING_HUMAN");
    expect(second.action?.decision).toBe("REQUIRE_HUMAN");
    expect(second.promise.rescueSpentMinor).toBe(45_000);
  });

  it("STAFF_ALWAYS policy → even a cheap rescue waits for staff", async () => {
    const m0 = merchant();
    merchants.updatePolicy(m0.id, { ...m0.policy, recoveryApprover: "STAFF_ALWAYS" });
    const { m, p } = await demoMonitoredPromise();
    const r = await simulateDelayAndRecover(m, p.id, { delayMinutesAfterDeadline: 30, altExtraCostMinor: 10_000 });
    expect(r.promise.status).toBe("AWAITING_HUMAN");
    expect(r.action?.decision).toBe("REQUIRE_HUMAN");
  });

  it("staff rejects → AT_RISK; late delivery at the delayed ETA → FAILED (never FULFILLED)", async () => {
    const { m, p } = await demoMonitoredPromise();
    const { action } = await simulateDelayAndRecover(m, p.id, { delayMinutesAfterDeadline: 30, altExtraCostMinor: 65_000 });
    const rejected = staffDecideRecovery(m, action!.id, "reject", "дорого");
    expect(rejected.status).toBe("AT_RISK");
    expect(rejected.rescueSpentMinor).toBe(0);
    const delivered = simulateDelivered(m, p.id);
    expect(delivered.status).toBe("FAILED");
    expect(timeline.forPromise(m.id, p.id).some((e) => e.eventType === "failed_late")).toBe(true);
  });

  it("delay simulation is only allowed for Promises under fulfillment monitoring", async () => {
    const { m, p } = await demoMonitoredPromise();
    const approved = await approvedPromise(m);
    await expectApiError(simulateDelayAndRecover(m, approved.id, { delayMinutesAfterDeadline: 30, altExtraCostMinor: 1 }), "INVALID_STATE");
    expect(promises.get(m.id, p.id)!.status).toBe("FULFILLMENT_MONITORING");
  });
});

describe("I8: refunds only with staff approval", () => {
  it("request → REQUESTED + AWAITING_HUMAN action, no MCP call; approve → exactly one create_refund", async () => {
    const m = merchant();
    const p = await paidPromise(m, fake);
    const callsBefore = fake.calls.length;

    const refund = requestRefund(m, p.id, 350_000, "Покупатель передумал", "Покупатель");
    expect(refund.state).toBe("REQUESTED");
    expect(fake.calls.length).toBe(callsBefore);
    expect(fake.count("create_refund")).toBe(0);
    const action = agentActions.forPromise(m.id, p.id).find((a) => a.actionType === "refund");
    expect(action?.status).toBe("AWAITING_HUMAN");
    expect(action?.approvalRequired).toBe(true);
    expect(action?.decision).toBe("REQUIRE_HUMAN");

    // Over-refund while one is pending: the pending request already reserves the full amount.
    await expectApiError(() => requestRefund(m, p.id, 1, "ещё", "Покупатель"), "OVER_REFUND");

    const decided = await staffDecideRefund(m, refund.id, "approve");
    expect(fake.count("create_refund")).toBe(1);
    expect(decided.state).toBe("SUCCEEDED");
    expect(decided.externalRefundId).toMatch(/^rf_/);
    expect(decided.decidedBy).toBe("staff");
    const args = fake.callsOf("create_refund")[0].args;
    const payment = [...fake.payments.values()][0];
    expect(args.payment_id).toBe(payment.id);
    expect(args.amount).toEqual({ value: "3500.00", currency: "RUB" });
    expect(args.receipt).toBeTruthy();
    expect(agentActions.get(m.id, action!.id)!.status).toBe("APPROVED_APPLIED");

    // Approving again is impossible; nothing left to refund.
    await expectApiError(staffDecideRefund(m, refund.id, "approve"), "INVALID_STATE");
    expect(fake.count("create_refund")).toBe(1);
    expect(refundableMinor(m, p.id).availableMinor).toBe(0);
    await expectApiError(() => requestRefund(m, p.id, 100, "ещё", "Сотрудник"), "OVER_REFUND");
  });

  it("over-refund is rejected up front and invalid amounts are refused", async () => {
    const m = merchant();
    const p = await paidPromise(m, fake);
    await expectApiError(() => requestRefund(m, p.id, 350_001, "больше чем оплачено", "Покупатель"), "OVER_REFUND");
    await expectApiError(() => requestRefund(m, p.id, 0, "ноль", "Покупатель"), "BAD_AMOUNT");
    await expectApiError(() => requestRefund(m, p.id, 10.5, "дробь", "Покупатель"), "BAD_AMOUNT");
    expect(refunds.listByPromise(m.id, p.id)).toHaveLength(0);
  });

  it("partial refunds are bounded by the paid amount", async () => {
    const m = merchant();
    const p = await paidPromise(m, fake);
    const r1 = requestRefund(m, p.id, 100_000, "частично", "Сотрудник");
    await staffDecideRefund(m, r1.id, "approve");
    expect(refundableMinor(m, p.id).availableMinor).toBe(250_000);
    await expectApiError(() => requestRefund(m, p.id, 250_001, "много", "Сотрудник"), "OVER_REFUND");
    const r2 = requestRefund(m, p.id, 250_000, "остаток", "Сотрудник");
    expect((await staffDecideRefund(m, r2.id, "approve")).state).toBe("SUCCEEDED");
    expect(fake.count("create_refund")).toBe(2);
    expect(fake.callsOf("create_refund")[1].args.amount).toEqual({ value: "2500.00", currency: "RUB" });
  });

  it("provider already shows refunds (get_refunds_list) → new refund blocked, no create_refund", async () => {
    const m = merchant();
    const p = await paidPromise(m, fake);
    const payment = [...fake.payments.values()][0];
    fake.injectRefund({ payment_id: payment.id, status: "succeeded", amount: { value: "3000.00", currency: "RUB" }, description: "вручную в ЛК" });
    const r = requestRefund(m, p.id, 100_000, "ещё", "Сотрудник");
    const decided = await staffDecideRefund(m, r.id, "approve");
    expect(decided.state).toBe("FAILED");
    expect(fake.count("create_refund")).toBe(0);
  });

  it("staff reject → REJECTED_BY_STAFF, no MCP call, amount available again", async () => {
    const m = merchant();
    const p = await paidPromise(m, fake);
    const before = fake.calls.length;
    const r = requestRefund(m, p.id, 350_000, "передумал", "Покупатель");
    const decided = await staffDecideRefund(m, r.id, "reject");
    expect(decided.state).toBe("REJECTED_BY_STAFF");
    expect(fake.calls.length).toBe(before);
    expect(refundableMinor(m, p.id).availableMinor).toBe(350_000);
  });

  it("refund is impossible for an unpaid (demo) order", async () => {
    const { m, p } = await demoMonitoredPromise();
    await expectApiError(() => requestRefund(m, p.id, 1000, "x", "Покупатель"), "NOT_PAID");
  });

  it("no create_refund in tools/list → MANUAL, no MCP refund call", async () => {
    resetWorld(fake, { tools: ["create_payment", "get_payment", "get_payments_list", "get_receipts"] });
    const m = merchant();
    const p = await paidPromise(m, fake);
    const r = requestRefund(m, p.id, 350_000, "передумал", "Покупатель");
    const decided = await staffDecideRefund(m, r.id, "approve");
    expect(decided.state).toBe("MANUAL");
    expect(fake.count("create_refund")).toBe(0);
  });
});
