import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { installFake, merchant, promiseFromChat, resetWorld, CONTACT, BUYER_EMAIL } from "../fixtures/flow";
import type { FakeYooKassaMcp } from "../fixtures/fake-yookassa-mcp";
import { setTransportFactoryForTests } from "@/lib/server/mcp/client";
import { approvePromise } from "@/lib/server/promise-service";
import { refreshPayment, startPayment } from "@/lib/server/payment-service";
import { payments, promises, timeline, experiments } from "@/lib/server/repo";

let fake: FakeYooKassaMcp;

beforeAll(() => {
  fake = installFake();
});
afterAll(() => setTransportFactoryForTests(null));
beforeEach(() => resetWorld(fake));

describe("I1: full happy path (mock LLM + fake YooKassa MCP)", () => {
  it("buyer intent → offers → Promise → consent → create_payment → succeeded → PAID → monitoring", async () => {
    const m = merchant();
    const { turn, promise } = await promiseFromChat(m);

    // Mock LLM extracted the intent; prices and stock came from the catalog.
    expect(turn.intent.category).toBe("Букеты");
    expect(turn.derived.budgetMinor).toBe(500_000);
    expect(turn.derived.deadlineIso).not.toBeNull();
    expect(turn.offers.length).toBeGreaterThan(0);
    for (const o of turn.offers) {
      expect(o.totalMinor).toBeLessThanOrEqual(500_000);
      expect(o.meetsDeadline).toBe(true);
      expect(o.category).toBe("Букеты");
    }
    // Out-of-stock and over-budget items are never offered.
    expect(turn.offers.map((o) => o.sku)).not.toContain("bouquet-spring");
    expect(turn.offers.map((o) => o.sku)).not.toContain("bouquet-premium");

    expect(promise.status).toBe("READY_FOR_APPROVAL");
    expect(promise.amountMinor).toBe(350_000);
    expect(promise.termsVersion).toBe(1);
    expect(promise.termsHash).toMatch(/^[0-9a-f]{64}$/);
    expect(promise.code).toMatch(/^PO-[0-9A-F]{6}$/);
    expect(promise.deadlineAt).toBe(turn.derived.deadlineIso);

    // No MCP traffic before explicit consent.
    expect(fake.calls).toHaveLength(0);

    const approved = approvePromise(m, promise, { termsVersion: promise.termsVersion, termsHash: promise.termsHash, contact: CONTACT });
    expect(approved.status).toBe("APPROVED");
    expect(approved.approvedTermsHash).toBe(promise.termsHash);
    expect(fake.calls).toHaveLength(0);

    const started = await startPayment(m, promise.id);
    expect(started.reused).toBe(false);
    expect(fake.count("create_payment")).toBe(1);

    const args = fake.callsOf("create_payment")[0].args;
    expect(args.amount).toEqual({ value: "3500.00", currency: "RUB" });
    expect(typeof args.description).toBe("string");
    expect(args.description as string).toContain(promise.code);
    expect((args.description as string).length).toBeLessThanOrEqual(128);
    // Florist has receipts enabled: the receipt goes to the provider with the real contact.
    const receipt = args.receipt as { customer: { email?: string }; items: { amount: { value: string } }[]; internet: boolean; tax_system_code: number };
    expect(receipt).toBeTruthy();
    expect(receipt.customer.email).toBe(BUYER_EMAIL);
    expect(receipt.items[0].amount).toEqual({ value: "3500.00", currency: "RUB" });
    expect(receipt.internet).toBe(true);
    expect(receipt.tax_system_code).toBe(1);
    // Not part of the published schema.
    expect(args).not.toHaveProperty("return_url");
    expect(args).not.toHaveProperty("confirmation");
    expect(JSON.stringify(args).toLowerCase()).not.toContain("idempot");
    // The token is passed to the transport (Authorization header) — never in arguments.
    expect(fake.connections.every((c) => c.token === "test-token" && c.url === "http://mcp.test/hackathon")).toBe(true);
    expect(JSON.stringify(args)).not.toContain("test-token");

    expect(started.promise.status).toBe("PAYMENT_PENDING");
    expect(started.payment.attemptState).toBe("PENDING");
    expect(started.payment.providerStatus).toBe("pending");
    expect(started.payment.confirmationUrl).toBe(`https://yoomoney.test/checkout/${started.payment.externalPaymentId}`);
    expect(started.payment.activeLock).toBe(promise.id);
    expect(started.payment.amountMinor).toBe(350_000);

    // Still pending at the provider → not paid.
    const stillPending = await refreshPayment(m, promise.id, { force: true });
    expect(stillPending.promise.status).toBe("PAYMENT_PENDING");

    fake.setPaymentStatus(started.payment.externalPaymentId!, "succeeded");
    const refreshed = await refreshPayment(m, promise.id, { force: true });
    expect(fake.count("get_payment")).toBe(2);
    expect(fake.count("create_payment")).toBe(1);
    expect(refreshed.payment?.attemptState).toBe("SUCCEEDED");
    expect(refreshed.payment?.providerStatus).toBe("succeeded");
    expect(refreshed.promise.status).toBe("FULFILLMENT_MONITORING");

    const events = timeline.forPromise(m.id, promise.id).map((e) => e.eventType);
    expect(events).toEqual(expect.arrayContaining(["promise_created", "buyer_approved", "payment_reserved", "payment_created", "paid", "fulfillment_started"]));
    // "paid" comes from the provider (LIVE_MCP), courier assignment is SIMULATED.
    const all = timeline.forPromise(m.id, promise.id);
    expect(all.find((e) => e.eventType === "paid")?.source).toBe("LIVE_MCP");
    expect(all.find((e) => e.eventType === "courier_assigned")?.source).toBe("SIMULATED");

    const names = experiments.list(m.id).map((e) => e.eventName);
    expect(names).toEqual(expect.arrayContaining(["session_started", "offer_shown", "promise_created", "approved", "payment_created", "payment_succeeded"]));

    // A repeated refresh after PAID does not call MCP again and does not change anything.
    const before = fake.calls.length;
    const again = await refreshPayment(m, promise.id, { force: true });
    expect(again.promise.status).toBe("FULFILLMENT_MONITORING");
    expect(fake.calls.length).toBe(before);
    expect(payments.listByPromise(m.id, promise.id)).toHaveLength(1);
    expect(promises.get(m.id, promise.id)!.paymentMode).toBe("LIVE_MCP");
  });

  it("parses structuredContent responses the same way as JSON text responses", async () => {
    fake.responseStyle = "structured";
    const m = merchant();
    const { promise } = await promiseFromChat(m);
    approvePromise(m, promise, { termsVersion: promise.termsVersion, termsHash: promise.termsHash, contact: CONTACT });
    const started = await startPayment(m, promise.id);
    expect(started.payment.attemptState).toBe("PENDING");
    expect(started.payment.confirmationUrl).toContain("yoomoney.test");
    fake.setPaymentStatus(started.payment.externalPaymentId!, "succeeded");
    const r = await refreshPayment(m, promise.id, { force: true });
    expect(r.promise.status).toBe("FULFILLMENT_MONITORING");
  });

  it("does not call get_payment more often than every 2 s without force", async () => {
    const m = merchant();
    const { promise } = await promiseFromChat(m);
    approvePromise(m, promise, { termsVersion: promise.termsVersion, termsHash: promise.termsHash, contact: CONTACT });
    await startPayment(m, promise.id);
    await refreshPayment(m, promise.id);
    await refreshPayment(m, promise.id);
    await refreshPayment(m, promise.id);
    expect(fake.count("get_payment")).toBe(1);
  });
});
