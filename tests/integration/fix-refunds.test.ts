import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { installFake, merchant, paidPromise, resetWorld } from "../fixtures/flow";
import type { FakeYooKassaMcp } from "../fixtures/fake-yookassa-mcp";
import { setTransportFactoryForTests } from "@/lib/server/mcp/client";
import { refundableMinor, requestRefund, staffDecideRefund, staffResolveRefund } from "@/lib/server/refund-service";
import { agentActions, refunds, type Merchant, type RefundRecord } from "@/lib/server/repo";
import { ApiError } from "@/lib/server/context";

// Lost create_refund responses are simulated with a hanging tool: keep the client timeout short.
process.env.MCP_CALL_TIMEOUT_MS = "1000";

let fake: FakeYooKassaMcp;

beforeAll(() => {
  fake = installFake();
});
afterAll(() => setTransportFactoryForTests(null));
beforeEach(() => resetWorld(fake));

const NO_CREATE_REFUND = ["create_payment", "get_payment", "get_payments", "get_refunds", "get_receipts"] as const;
const NO_REFUND_TOOLS = ["create_payment", "get_payment", "get_payments", "get_receipts"] as const;

async function apiErrorCode(p: Promise<unknown> | (() => unknown)): Promise<string> {
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    expect(e).toBeInstanceOf(ApiError);
    return (e as ApiError).code;
  }
  throw new Error("expected ApiError");
}

function externalPaymentId(): string {
  const payment = [...fake.payments.values()][0];
  if (!payment) throw new Error("no fake payment");
  return payment.id;
}

/** Paid Promise with one refund request (default: partial 1000 ₽ of 3500 ₽) put into `state` by a real decision. */
async function refundIn(state: "OUTCOME_UNKNOWN" | "MANUAL", amountMinor = 100_000): Promise<{ m: Merchant; promiseId: string; refund: RefundRecord }> {
  const m = merchant();
  const p = await paidPromise(m, fake);
  const r = requestRefund(m, p.id, amountMinor, "частичный возврат", "Сотрудник");
  if (state === "OUTCOME_UNKNOWN") fake.failNext("create_refund", "hang");
  const decided = await staffDecideRefund(m, r.id, "approve");
  expect(decided.state).toBe(state);
  return { m, promiseId: p.id, refund: decided };
}

describe("#1/#2: a refund decision is claimed atomically", () => {
  it("two concurrent approvals → exactly one create_refund, the other gets 409", async () => {
    const m = merchant();
    const p = await paidPromise(m, fake);
    const r = requestRefund(m, p.id, 200_000, "двойной клик", "Сотрудник");
    const results = await Promise.allSettled([staffDecideRefund(m, r.id, "approve"), staffDecideRefund(m, r.id, "approve")]);
    const fulfilled = results.filter((x) => x.status === "fulfilled");
    const rejected = results.filter((x): x is PromiseRejectedResult => x.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(ApiError);
    expect((rejected[0].reason as ApiError).status).toBe(409);
    expect((rejected[0].reason as ApiError).message).toBe("Запрос уже обработан");
    expect(fake.count("create_refund")).toBe(1);
    expect(fake.refunds.size).toBe(1);
    expect(refunds.get(m.id, r.id)!.state).toBe("SUCCEEDED");
    expect(refundableMinor(m, p.id)).toMatchObject({ refundedMinor: 200_000, availableMinor: 150_000, inProgress: false });
  });

  it("approve in flight + reject → reject gets 409, the approval is not undone", async () => {
    const m = merchant();
    const p = await paidPromise(m, fake);
    const r = requestRefund(m, p.id, 350_000, "передумал", "Покупатель");
    const approving = staffDecideRefund(m, r.id, "approve");
    expect(await apiErrorCode(staffDecideRefund(m, r.id, "reject"))).toBe("INVALID_STATE");
    const approved = await approving;
    expect(approved.state).toBe("SUCCEEDED");
    expect(fake.count("create_refund")).toBe(1);
    const action = agentActions.forPromise(m.id, p.id).find((a) => a.actionType === "refund");
    expect(action?.status).toBe("APPROVED_APPLIED");
  });

  it("reject first + approve → approve gets 409 and never calls create_refund", async () => {
    const m = merchant();
    const p = await paidPromise(m, fake);
    const r = requestRefund(m, p.id, 350_000, "передумал", "Покупатель");
    const [rej, appr] = await Promise.allSettled([staffDecideRefund(m, r.id, "reject"), staffDecideRefund(m, r.id, "approve")]);
    expect(rej.status).toBe("fulfilled");
    expect(appr.status).toBe("rejected");
    expect(fake.count("create_refund")).toBe(0);
    expect(refunds.get(m.id, r.id)!.state).toBe("REJECTED_BY_STAFF");
    expect(refundableMinor(m, p.id).availableMinor).toBe(350_000);
  });

  it("provider-side block after the claim → FAILED from APPROVED_SENDING, lock released", async () => {
    const m = merchant();
    const p = await paidPromise(m, fake);
    fake.injectRefund({ payment_id: externalPaymentId(), status: "succeeded", amount: { value: "3000.00", currency: "RUB" }, description: "вручную в ЛК" });
    const r = requestRefund(m, p.id, 100_000, "ещё", "Сотрудник");
    const decided = await staffDecideRefund(m, r.id, "approve");
    expect(decided.state).toBe("FAILED");
    expect(decided.activeLock).toBeNull();
    expect(fake.count("create_refund")).toBe(0);
    // A new (smaller) request is possible again: no stale lock.
    expect(requestRefund(m, p.id, 50_000, "остаток", "Сотрудник").state).toBe("REQUESTED");
  });
});

describe("#9/#13: MANUAL refunds are counted and release the lock", () => {
  it("MANUAL counts as refunded, keeps no lock, and the rest stays refundable", async () => {
    resetWorld(fake, { tools: NO_CREATE_REFUND });
    const { m, promiseId, refund } = await refundIn("MANUAL");
    expect(refund.activeLock).toBeNull();
    expect(refundableMinor(m, promiseId)).toMatchObject({ paidMinor: 350_000, refundedMinor: 100_000, availableMinor: 250_000, inProgress: false });
    expect(await apiErrorCode(() => requestRefund(m, promiseId, 250_001, "много", "Сотрудник"))).toBe("OVER_REFUND");
    expect(requestRefund(m, promiseId, 250_000, "остаток", "Сотрудник").state).toBe("REQUESTED");
    expect(fake.count("create_refund")).toBe(0);
  });

  it("full MANUAL refund → nothing more is offered", async () => {
    resetWorld(fake, { tools: NO_REFUND_TOOLS });
    const { m, promiseId } = await refundIn("MANUAL", 350_000);
    expect(refundableMinor(m, promiseId).availableMinor).toBe(0);
    expect(await apiErrorCode(() => requestRefund(m, promiseId, 1, "ещё", "Покупатель"))).toBe("OVER_REFUND");
  });

  it("MANUAL: staff refunded in the dashboard → reconcile adopts the provider refund", async () => {
    resetWorld(fake, { tools: NO_CREATE_REFUND });
    const { m, refund } = await refundIn("MANUAL");
    const provider = fake.injectRefund({ payment_id: externalPaymentId(), status: "succeeded", amount: { value: "1000.00", currency: "RUB" }, description: "ЛК" });
    const res = await staffResolveRefund(m, refund.id, { type: "reconcile" });
    expect(res.outcome).toBe("ADOPTED");
    expect(res.refund).toMatchObject({ state: "SUCCEEDED", externalRefundId: provider.id, activeLock: null });
  });

  it("MANUAL: staff did not refund after all → confirm_not_created frees the amount", async () => {
    resetWorld(fake, { tools: NO_REFUND_TOOLS });
    const { m, promiseId, refund } = await refundIn("MANUAL");
    const res = await staffResolveRefund(m, refund.id, { type: "confirm_not_created" });
    expect(res.outcome).toBe("CONFIRMED_NOT_CREATED");
    expect(res.refund.state).toBe("FAILED");
    expect(refundableMinor(m, promiseId).availableMinor).toBe(350_000);
  });

  it("MANUAL refunds stay in the open list until resolved", async () => {
    resetWorld(fake, { tools: NO_REFUND_TOOLS });
    const { m, refund } = await refundIn("MANUAL");
    expect(refunds.listOpen(m.id).map((r) => r.id)).toContain(refund.id);
    await staffResolveRefund(m, refund.id, { type: "adopt", externalRefundId: "rf_manual_000123" });
    expect(refunds.get(m.id, refund.id)).toMatchObject({ state: "CREATED", externalRefundId: "rf_manual_000123", activeLock: null });
    expect(refunds.listOpen(m.id).map((r) => r.id)).not.toContain(refund.id);
  });
});

describe("#13: OUTCOME_UNKNOWN keeps the lock but is resolvable", () => {
  it("lost create_refund response → OUTCOME_UNKNOWN, lock held, clear 409 on new requests, nothing offered", async () => {
    const { m, promiseId, refund } = await refundIn("OUTCOME_UNKNOWN");
    expect(refund.activeLock).not.toBeNull();
    expect(refundableMinor(m, promiseId)).toMatchObject({ refundedMinor: 100_000, availableMinor: 0, inProgress: true });
    expect(await apiErrorCode(() => requestRefund(m, promiseId, 50_000, "ещё", "Сотрудник"))).toBe("REFUND_IN_PROGRESS");
    expect(await apiErrorCode(() => requestRefund(m, promiseId, 250_001, "много", "Сотрудник"))).toBe("OVER_REFUND");
    expect(refunds.listOpen(m.id).map((r) => r.id)).toContain(refund.id);
    // A second decision is impossible: no blind retry of create_refund.
    expect(await apiErrorCode(staffDecideRefund(m, refund.id, "approve"))).toBe("INVALID_STATE");
    expect(fake.count("create_refund")).toBe(1);
  });

  it("REQUESTED also blocks a new request with REFUND_IN_PROGRESS and offers nothing", async () => {
    const m = merchant();
    const p = await paidPromise(m, fake);
    requestRefund(m, p.id, 100_000, "частично", "Покупатель");
    expect(refundableMinor(m, p.id)).toMatchObject({ availableMinor: 0, inProgress: true });
    expect(await apiErrorCode(() => requestRefund(m, p.id, 100_000, "ещё", "Покупатель"))).toBe("REFUND_IN_PROGRESS");
    expect(await apiErrorCode(() => requestRefund(m, p.id, 0, "ноль", "Покупатель"))).toBe("REFUND_IN_PROGRESS");
  });

  it("reconcile: no provider refund → NOT_FOUND, lock kept; then the provider shows it → ADOPTED", async () => {
    const { m, promiseId, refund } = await refundIn("OUTCOME_UNKNOWN");
    const first = await staffResolveRefund(m, refund.id, { type: "reconcile" });
    expect(first.outcome).toBe("NOT_FOUND");
    expect(first.refund.state).toBe("OUTCOME_UNKNOWN");
    expect(first.refund.activeLock).not.toBeNull();

    const provider = fake.injectRefund({ payment_id: externalPaymentId(), status: "succeeded", amount: { value: "1000.00", currency: "RUB" }, description: "частичный возврат" });
    const second = await staffResolveRefund(m, refund.id, { type: "reconcile" });
    expect(second.outcome).toBe("ADOPTED");
    expect(second.refund).toMatchObject({ state: "SUCCEEDED", externalRefundId: provider.id, providerStatus: "succeeded", activeLock: null });
    expect(refundableMinor(m, promiseId)).toMatchObject({ refundedMinor: 100_000, availableMinor: 250_000, inProgress: false });
    expect(fake.count("create_refund")).toBe(1);
    expect(fake.calls.at(-1)?.tool).toBe("get_refunds");
  });

  it("reconcile ignores provider refunds of another amount, canceled ones and ones older than the request", async () => {
    const { m, refund } = await refundIn("OUTCOME_UNKNOWN");
    const pay = externalPaymentId();
    fake.injectRefund({ payment_id: pay, status: "succeeded", amount: { value: "999.00", currency: "RUB" }, description: "другая сумма" });
    fake.injectRefund({ payment_id: pay, status: "canceled", amount: { value: "1000.00", currency: "RUB" }, description: "отменён" });
    const old = fake.injectRefund({ payment_id: pay, status: "succeeded", amount: { value: "1000.00", currency: "RUB" }, description: "старый" });
    old.created_at = new Date(Date.parse(refund.createdAt) - 60 * 60 * 1000).toISOString();
    const res = await staffResolveRefund(m, refund.id, { type: "reconcile" });
    expect(res.outcome).toBe("NOT_FOUND");
    expect(res.refund.state).toBe("OUTCOME_UNKNOWN");
  });

  it("reconcile with two candidates → AMBIGUOUS; staff adopts one explicitly", async () => {
    const { m, refund } = await refundIn("OUTCOME_UNKNOWN");
    const pay = externalPaymentId();
    const a = fake.injectRefund({ payment_id: pay, status: "succeeded", amount: { value: "1000.00", currency: "RUB" }, description: "a" });
    fake.injectRefund({ payment_id: pay, status: "pending", amount: { value: "1000.00", currency: "RUB" }, description: "b" });
    const res = await staffResolveRefund(m, refund.id, { type: "reconcile" });
    expect(res.outcome).toBe("AMBIGUOUS");
    expect(res.refund.state).toBe("OUTCOME_UNKNOWN");
    const adopted = await staffResolveRefund(m, refund.id, { type: "adopt", externalRefundId: a.id });
    expect(adopted.outcome).toBe("ADOPTED");
    expect(adopted.refund).toMatchObject({ state: "SUCCEEDED", externalRefundId: a.id, activeLock: null });
  });

  it("adopt is verified via get_refunds: unknown id / wrong amount / already linked are refused", async () => {
    const { m, refund } = await refundIn("OUTCOME_UNKNOWN");
    const pay = externalPaymentId();
    expect(await apiErrorCode(staffResolveRefund(m, refund.id, { type: "adopt", externalRefundId: "rf_does_not_exist" }))).toBe("REFUND_NOT_FOUND");
    const wrong = fake.injectRefund({ payment_id: pay, status: "succeeded", amount: { value: "500.00", currency: "RUB" }, description: "другая сумма" });
    expect(await apiErrorCode(staffResolveRefund(m, refund.id, { type: "adopt", externalRefundId: wrong.id }))).toBe("AMOUNT_MISMATCH");
    // A provider refund already linked to an earlier local refund cannot be adopted twice.
    const linked = fake.injectRefund({ payment_id: pay, status: "succeeded", amount: { value: "1000.00", currency: "RUB" }, description: "x" });
    const p2 = await paidPromise(m, fake);
    const other = requestRefund(m, p2.id, 100_000, "другой заказ", "Сотрудник");
    expect(refunds.update(m.id, other.id, "REQUESTED", { state: "SUCCEEDED", externalRefundId: linked.id, releaseLock: true })).toBe(true);
    expect(await apiErrorCode(staffResolveRefund(m, refund.id, { type: "adopt", externalRefundId: linked.id }))).toBe("ALREADY_LINKED");
    // ...and it is not a reconcile candidate either.
    expect((await staffResolveRefund(m, refund.id, { type: "reconcile" })).outcome).toBe("NOT_FOUND");
    expect(refunds.get(m.id, refund.id)!.state).toBe("OUTCOME_UNKNOWN");
  });

  it("confirm_not_created is refused while get_refunds shows a matching refund", async () => {
    const { m, refund } = await refundIn("OUTCOME_UNKNOWN");
    fake.injectRefund({ payment_id: externalPaymentId(), status: "succeeded", amount: { value: "1000.00", currency: "RUB" }, description: "создан" });
    expect(await apiErrorCode(staffResolveRefund(m, refund.id, { type: "confirm_not_created" }))).toBe("PROVIDER_REFUND_EXISTS");
    expect(refunds.get(m.id, refund.id)!.state).toBe("OUTCOME_UNKNOWN");
  });

  it("confirm_not_created with no provider refund → FAILED, lock released, amount available again", async () => {
    const { m, promiseId, refund } = await refundIn("OUTCOME_UNKNOWN");
    const res = await staffResolveRefund(m, refund.id, { type: "confirm_not_created" });
    expect(res.outcome).toBe("CONFIRMED_NOT_CREATED");
    expect(res.refund).toMatchObject({ state: "FAILED", activeLock: null });
    expect(refundableMinor(m, promiseId)).toMatchObject({ refundedMinor: 0, availableMinor: 350_000, inProgress: false });
    expect(requestRefund(m, promiseId, 100_000, "повтор после сверки", "Сотрудник").state).toBe("REQUESTED");
    // Resolution is single-use.
    expect(await apiErrorCode(staffResolveRefund(m, refund.id, { type: "confirm_not_created" }))).toBe("INVALID_STATE");
  });

  it("two concurrent reconciles adopt the provider refund once", async () => {
    const { m, refund } = await refundIn("OUTCOME_UNKNOWN");
    fake.injectRefund({ payment_id: externalPaymentId(), status: "succeeded", amount: { value: "1000.00", currency: "RUB" }, description: "создан" });
    const results = await Promise.allSettled([staffResolveRefund(m, refund.id, { type: "reconcile" }), staffResolveRefund(m, refund.id, { type: "reconcile" })]);
    expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((x): x is PromiseRejectedResult => x.status === "rejected");
    expect((rejected?.reason as ApiError).code).toBe("INVALID_STATE");
    expect(refunds.get(m.id, refund.id)!.state).toBe("SUCCEEDED");
  });

  it("without get_refunds: reconcile explains it is unavailable; staff may confirm or adopt by hand", async () => {
    resetWorld(fake, { tools: ["create_payment", "get_payment", "get_payments", "create_refund", "get_receipts"] });
    const { m, refund } = await refundIn("OUTCOME_UNKNOWN");
    expect(await apiErrorCode(staffResolveRefund(m, refund.id, { type: "reconcile" }))).toBe("RECONCILE_UNAVAILABLE");
    const adopted = await staffResolveRefund(m, refund.id, { type: "adopt", externalRefundId: "rf_from_dashboard_01" });
    expect(adopted.refund).toMatchObject({ state: "CREATED", externalRefundId: "rf_from_dashboard_01", activeLock: null });
  });

  it("resolve is refused for REQUESTED refunds and for a refund that is still being sent", async () => {
    const m = merchant();
    const p = await paidPromise(m, fake);
    const r = requestRefund(m, p.id, 100_000, "x", "Сотрудник");
    expect(await apiErrorCode(staffResolveRefund(m, r.id, { type: "confirm_not_created" }))).toBe("INVALID_STATE");
    refunds.update(m.id, r.id, "REQUESTED", { state: "APPROVED_SENDING" });
    expect(await apiErrorCode(staffResolveRefund(m, r.id, { type: "confirm_not_created" }))).toBe("STILL_SENDING");
    expect(refunds.listOpen(m.id).map((x) => x.id)).toContain(r.id);
  });
});
