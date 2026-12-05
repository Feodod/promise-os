import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { approvedPromise, installFake, merchant, promiseFromChat, resetWorld, CONTACT } from "../fixtures/flow";
import type { FakeYooKassaMcp } from "../fixtures/fake-yookassa-mcp";
import { setTransportFactoryForTests } from "@/lib/server/mcp/client";
import { resetEnvCache } from "@/lib/server/env";
import { approvePromise } from "@/lib/server/promise-service";
import { reconcileUnknown, refreshPayment, startPayment, staffResolvePayment } from "@/lib/server/payment-service";
import { catalog, payments, promises, timeline } from "@/lib/server/repo";
import { startDemoOrderWithoutPayment } from "@/lib/server/fulfillment";
import { ApiError } from "@/lib/server/context";

let fake: FakeYooKassaMcp;

beforeAll(() => {
  fake = installFake();
});
afterAll(() => setTransportFactoryForTests(null));
beforeEach(() => resetWorld(fake));

async function expectApiError(p: Promise<unknown> | (() => unknown), code: string, status?: number) {
  let err: unknown;
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    err = e;
  }
  expect(err, `expected ApiError ${code}`).toBeInstanceOf(ApiError);
  expect((err as ApiError).code).toBe(code);
  if (status !== undefined) expect((err as ApiError).status).toBe(status);
  return err as ApiError;
}

function hasPaidEvent(merchantId: string, promiseId: string) {
  return timeline.forPromise(merchantId, promiseId).some((e) => e.eventType === "paid");
}

describe("I2: never PAID without get_payment = succeeded", () => {
  it("pending / waiting_for_capture keep PAYMENT_PENDING", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    const { payment } = await startPayment(m, p.id);
    for (const status of ["pending", "waiting_for_capture"] as const) {
      fake.setPaymentStatus(payment.externalPaymentId!, status);
      const r = await refreshPayment(m, p.id, { force: true });
      expect(r.promise.status).toBe("PAYMENT_PENDING");
      expect(r.payment?.attemptState).toBe("PENDING");
      expect(r.payment?.providerStatus).toBe(status);
    }
    expect(hasPaidEvent(m.id, p.id)).toBe(false);
  });

  it("canceled releases the lock and returns the Promise to APPROVED; a new attempt is then allowed", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    const first = await startPayment(m, p.id);
    fake.setPaymentStatus(first.payment.externalPaymentId!, "canceled");
    const r = await refreshPayment(m, p.id, { force: true });
    expect(r.promise.status).toBe("APPROVED");
    expect(r.payment?.attemptState).toBe("CANCELED");
    expect(r.payment?.activeLock).toBeNull();
    expect(payments.activeForPromise(m.id, p.id)).toBeNull();
    expect(hasPaidEvent(m.id, p.id)).toBe(false);

    const second = await startPayment(m, p.id);
    expect(second.reused).toBe(false);
    expect(second.payment.id).not.toBe(first.payment.id);
    expect(fake.count("create_payment")).toBe(2);
  });

  it("get_payment failure keeps the status unchanged and reports 502", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    const { payment } = await startPayment(m, p.id);
    fake.setPaymentStatus(payment.externalPaymentId!, "succeeded");
    fake.failNext("get_payment", "is_error");
    await expectApiError(refreshPayment(m, p.id, { force: true }), "MCP_STATUS_UNAVAILABLE", 502);
    expect(promises.get(m.id, p.id)!.status).toBe("PAYMENT_PENDING");
    // Next successful check marks it paid.
    const r = await refreshPayment(m, p.id, { force: true });
    expect(r.promise.status).toBe("FULFILLMENT_MONITORING");
  });

  it("create_payment rejected by provider (isError) → REJECTED, lock released, Promise back to APPROVED", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    fake.failNext("create_payment", "is_error");
    await expectApiError(startPayment(m, p.id), "MCP_TOOL_ERROR", 502);
    const [attempt] = payments.listByPromise(m.id, p.id);
    expect(attempt.attemptState).toBe("REJECTED");
    expect(attempt.activeLock).toBeNull();
    expect(promises.get(m.id, p.id)!.status).toBe("APPROVED");
    // Retry is safe because the provider said no.
    const retry = await startPayment(m, p.id);
    expect(retry.payment.attemptState).toBe("PENDING");
    expect(fake.count("create_payment")).toBe(2);
  });

  // Regression: a provider that cancels immediately must not leave the Promise stuck in PAYMENT_PENDING.
  it("create_payment answering 'canceled' returns the Promise to APPROVED", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    fake.failNext("create_payment", "canceled_on_create");
    const r = await startPayment(m, p.id);
    expect(r.payment.attemptState).toBe("CANCELED");
    expect(r.payment.activeLock).toBeNull();
    expect(hasPaidEvent(m.id, p.id)).toBe(false);
    expect(promises.get(m.id, p.id)!.status).toBe("APPROVED");
  });
});

describe("I3: double click", () => {
  it("two concurrent startPayment calls → exactly one create_payment", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    const results = await Promise.allSettled([startPayment(m, p.id), startPayment(m, p.id)]);
    expect(fake.count("create_payment")).toBe(1);
    expect(payments.listByPromise(m.id, p.id)).toHaveLength(1);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    expect(fulfilled.length).toBeGreaterThanOrEqual(1);
  });

  // Regression: a parallel double click must get { reused: true }, not a 409, and only one create_payment.
  it("the second concurrent call returns the same attempt with reused = true", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    const [a, b] = await Promise.all([startPayment(m, p.id), startPayment(m, p.id)]);
    expect([a.reused, b.reused].sort()).toEqual([false, true]);
    expect(a.payment.id).toBe(b.payment.id);
  });

  it("a sequential repeat click returns the active attempt (reused) without calling MCP", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    const first = await startPayment(m, p.id);
    const callsBefore = fake.calls.length;
    const second = await startPayment(m, p.id);
    expect(second.reused).toBe(true);
    expect(second.payment.id).toBe(first.payment.id);
    expect(fake.calls.length).toBe(callsBefore);
  });
});

describe("I4: lost create_payment response", () => {
  afterEach(() => {
    process.env.MCP_CALL_TIMEOUT_MS = "5000";
    resetEnvCache();
  });

  it("timeout → OUTCOME_UNKNOWN, lock kept, retry never re-sends, reconcile adopts the single match", async () => {
    process.env.MCP_CALL_TIMEOUT_MS = "300";
    resetEnvCache();
    const m = merchant();
    const p = await approvedPromise(m);

    fake.failNext("create_payment", "hang_after_create");
    const started = Date.now();
    const r = await startPayment(m, p.id);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(r.reused).toBe(false);
    expect(r.payment.attemptState).toBe("OUTCOME_UNKNOWN");
    expect(r.payment.activeLock).toBe(p.id);
    expect(r.payment.externalPaymentId).toBeNull();
    expect(r.payment.confirmationUrl).toBeNull();
    expect(r.promise.status).toBe("PAYMENT_PENDING");
    // Immediate reconciliation ran but the payment is not yet visible in the list.
    expect(fake.count("get_payments_list")).toBe(1);
    expect(timeline.forPromise(m.id, p.id).map((e) => e.eventType)).toEqual(expect.arrayContaining(["payment_outcome_unknown", "reconcile_not_found"]));

    // Buyer clicks "pay" again: the lock holds, no second create_payment.
    const retry = await startPayment(m, p.id);
    expect(retry.reused).toBe(true);
    expect(retry.payment.id).toBe(r.payment.id);
    expect(fake.count("create_payment")).toBe(1);

    // The provider list now shows the payment → reconciliation adopts it.
    fake.revealHidden();
    const created = [...fake.payments.values()][0];
    expect(await reconcileUnknown(m, p.id)).toBe("ADOPTED");
    const adopted = payments.activeForPromise(m.id, p.id)!;
    expect(adopted.attemptState).toBe("PENDING");
    expect(adopted.externalPaymentId).toBe(created.id);
    expect(adopted.confirmationUrl).toBe(created.confirmation.confirmation_url);
    expect(fake.count("create_payment")).toBe(1);

    // And it still only becomes PAID via get_payment succeeded.
    fake.setPaymentStatus(created.id, "succeeded");
    const done = await refreshPayment(m, p.id, { force: true });
    expect(done.promise.status).toBe("FULFILLMENT_MONITORING");
    expect(fake.count("create_payment")).toBe(1);
  });

  it("refreshPayment on OUTCOME_UNKNOWN reconciles instead of calling create_payment", async () => {
    process.env.MCP_CALL_TIMEOUT_MS = "300";
    resetEnvCache();
    const m = merchant();
    const p = await approvedPromise(m);
    fake.failNext("create_payment", "hang_after_create");
    await startPayment(m, p.id);
    fake.revealHidden();
    const r = await refreshPayment(m, p.id);
    expect(r.payment?.attemptState).toBe("PENDING");
    expect(fake.count("create_payment")).toBe(1);
  });

  it("timeout with nothing created: stays OUTCOME_UNKNOWN until staff confirms, then a new attempt is allowed", async () => {
    process.env.MCP_CALL_TIMEOUT_MS = "300";
    resetEnvCache();
    const m = merchant();
    const p = await approvedPromise(m);
    fake.failNext("create_payment", "hang");
    const r = await startPayment(m, p.id);
    expect(r.payment.attemptState).toBe("OUTCOME_UNKNOWN");
    expect(await reconcileUnknown(m, p.id)).toBe("NOT_FOUND");
    expect(payments.activeForPromise(m.id, p.id)?.attemptState).toBe("OUTCOME_UNKNOWN");

    const resolved = await staffResolvePayment(m, p.id, { type: "confirm_not_created" });
    expect(resolved.promise.status).toBe("APPROVED");
    expect(resolved.payment?.activeLock).toBeNull();
    const again = await startPayment(m, p.id);
    expect(again.payment.attemptState).toBe("PENDING");
    expect(fake.count("create_payment")).toBe(2);
  });

  it("two matching payments in the list → MANUAL_REVIEW and AWAITING_HUMAN, never PAID", async () => {
    process.env.MCP_CALL_TIMEOUT_MS = "300";
    resetEnvCache();
    const m = merchant();
    const p = await approvedPromise(m);
    fake.failNext("create_payment", "hang_after_create");
    await startPayment(m, p.id);
    const original = [...fake.payments.values()][0];
    fake.revealHidden();
    fake.injectPayment({ amount: original.amount, description: original.description!, status: "succeeded", paid: true });
    expect(await reconcileUnknown(m, p.id)).toBe("AMBIGUOUS");
    expect(payments.listByPromise(m.id, p.id)[0].attemptState).toBe("MANUAL_REVIEW");
    expect(promises.get(m.id, p.id)!.status).toBe("AWAITING_HUMAN");
    expect(hasPaidEvent(m.id, p.id)).toBe(false);
  });

  it("unparseable create_payment answer is treated as OUTCOME_UNKNOWN (not retried)", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    fake.failNext("create_payment", "garbage");
    const r = await startPayment(m, p.id);
    expect(r.payment.attemptState).toBe("OUTCOME_UNKNOWN");
    expect(r.payment.activeLock).toBe(p.id);
    await startPayment(m, p.id);
    expect(fake.count("create_payment")).toBe(1);
  });
});

describe("I5: provider amount mismatch", () => {
  it("create_payment returns a different amount → MISMATCH / AWAITING_HUMAN, no confirmation link", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    fake.failNext("create_payment", "wrong_amount");
    const r = await startPayment(m, p.id);
    expect(r.payment.attemptState).toBe("MISMATCH");
    expect(r.payment.confirmationUrl).toBeNull();
    expect(r.payment.activeLock).toBe(p.id);
    expect(r.promise.status).toBe("AWAITING_HUMAN");
    expect(hasPaidEvent(m.id, p.id)).toBe(false);
    // Even if the provider later says succeeded, nothing moves to PAID automatically.
    fake.setPaymentStatus(r.payment.externalPaymentId!, "succeeded");
    const again = await refreshPayment(m, p.id, { force: true });
    expect(again.promise.status).toBe("AWAITING_HUMAN");
    expect(fake.count("create_payment")).toBe(1);
  });

  it("get_payment succeeded with a different amount → MISMATCH / AWAITING_HUMAN, not PAID", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    const { payment } = await startPayment(m, p.id);
    fake.setPaymentStatus(payment.externalPaymentId!, "succeeded");
    fake.failNext("get_payment", "wrong_amount");
    const r = await refreshPayment(m, p.id, { force: true });
    expect(r.payment?.attemptState).toBe("MISMATCH");
    expect(r.promise.status).toBe("AWAITING_HUMAN");
    expect(hasPaidEvent(m.id, p.id)).toBe(false);
  });
});

describe("I6: terms changed after the Promise was shown", () => {
  function bumpPrice(merchantId: string, sku: string, priceMinor: number) {
    const item = catalog.getBySku(merchantId, sku)!;
    catalog.upsert(merchantId, { sku: item.sku, name: item.name, description: item.description, category: item.category, priceMinor, currency: item.currency, stock: item.stock, attributes: item.attributes, active: item.active });
  }

  it("catalog price change → approvePromise throws TERMS_CHANGED and issues version 2", async () => {
    const m = merchant();
    const { promise } = await promiseFromChat(m);
    bumpPrice(m.id, "bouquet-classic", 370_000);
    await expectApiError(
      () => approvePromise(m, promise, { termsVersion: promise.termsVersion, termsHash: promise.termsHash, contact: CONTACT }),
      "TERMS_CHANGED",
      409,
    );
    const v2 = promises.get(m.id, promise.id)!;
    expect(v2.status).toBe("READY_FOR_APPROVAL");
    expect(v2.termsVersion).toBe(2);
    expect(v2.amountMinor).toBe(370_000);
    expect(v2.termsHash).not.toBe(promise.termsHash);
    expect(v2.approvedTermsHash).toBeNull();
    expect(timeline.forPromise(m.id, promise.id).some((e) => e.eventType === "terms_changed")).toBe(true);

    // Consent for the new version works.
    const ok = approvePromise(m, v2, { termsVersion: 2, termsHash: v2.termsHash, contact: CONTACT });
    expect(ok.status).toBe("APPROVED");
    await startPayment(m, promise.id);
    expect(fake.callsOf("create_payment")[0].args.amount).toEqual({ value: "3700.00", currency: "RUB" });
  });

  it("stale version / hash echoed by the client → TERMS_CHANGED", async () => {
    const m = merchant();
    const { promise } = await promiseFromChat(m);
    await expectApiError(() => approvePromise(m, promise, { termsVersion: 99, termsHash: promise.termsHash, contact: CONTACT }), "TERMS_CHANGED");
    await expectApiError(() => approvePromise(m, promise, { termsVersion: 1, termsHash: "f".repeat(64), contact: CONTACT }), "TERMS_CHANGED");
    expect(promises.get(m.id, promise.id)!.status).toBe("READY_FOR_APPROVAL");
  });

  it("price change after consent but before payment → startPayment refuses, no create_payment", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    bumpPrice(m.id, "bouquet-classic", 360_000);
    await expectApiError(startPayment(m, p.id), "TERMS_CHANGED", 409);
    expect(fake.count("create_payment")).toBe(0);
    expect(promises.get(m.id, p.id)!.status).toBe("READY_FOR_APPROVAL");
  });

  it("receipts enabled → consent without email/phone is refused", async () => {
    const m = merchant();
    const { promise } = await promiseFromChat(m);
    await expectApiError(
      () => approvePromise(m, promise, { termsVersion: 1, termsHash: promise.termsHash, contact: { address: "Москва, ул. Тестовая, 1" } }),
      "CONTACT_REQUIRED",
      400,
    );
  });

  it("startPayment before consent is refused", async () => {
    const m = merchant();
    const { promise } = await promiseFromChat(m);
    await expectApiError(startPayment(m, promise.id), "NOT_APPROVED", 409);
    expect(fake.calls).toHaveLength(0);
  });
});

describe("I9: tool missing from tools/list", () => {
  it("no create_payment → 409 LIVE_CHECKOUT_UNAVAILABLE, nothing reserved, nothing paid", async () => {
    resetWorld(fake, { tools: ["get_payment", "get_payments_list", "get_refunds_list", "get_receipts"] });
    const m = merchant();
    const p = await approvedPromise(m);
    const err = await expectApiError(startPayment(m, p.id), "LIVE_CHECKOUT_UNAVAILABLE", 409);
    expect((err.details as { status: string }).status).toBe("MISSING_TOOLS");
    expect(fake.count("create_payment")).toBe(0);
    expect(fake.listToolsCount).toBeGreaterThanOrEqual(1);
    expect(payments.listByPromise(m.id, p.id)).toHaveLength(0);
    expect(promises.get(m.id, p.id)!.status).toBe("APPROVED");
  });

  it("demo order path without payment never sets PAID", async () => {
    resetWorld(fake, { tools: ["get_payment"] });
    const m = merchant();
    const p = await approvedPromise(m);
    startDemoOrderWithoutPayment(m, p.id);
    const after = promises.get(m.id, p.id)!;
    expect(after.status).toBe("FULFILLMENT_MONITORING");
    expect(after.paymentMode).toBe("DEMO_NO_PAYMENT");
    expect(hasPaidEvent(m.id, p.id)).toBe(false);
    expect(payments.listByPromise(m.id, p.id)).toHaveLength(0);
    expect(fake.calls).toHaveLength(0);
    const demo = timeline.forPromise(m.id, p.id).find((e) => e.eventType === "demo_order");
    expect(demo?.source).toBe("SIMULATED");
    // A demo order can never be pushed into payment afterwards.
    await expectApiError(startPayment(m, p.id), "NOT_APPROVED");
  });
});
