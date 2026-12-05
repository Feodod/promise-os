import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { approvedPromise, installFake, merchant, resetWorld } from "../fixtures/flow";
import { ALL_FAKE_TOOLS, FakeYooKassaMcp } from "../fixtures/fake-yookassa-mcp";
import { setTransportFactoryForTests } from "@/lib/server/mcp/client";
import { mcpGetInvoice } from "@/lib/server/mcp/yookassa";
import { ApiError } from "@/lib/server/context";
import { db } from "@/lib/server/db";
import { resetEnvCache } from "@/lib/server/env";
import { merchants, payments, promises, recoveryCases, recoveryEvents, type Merchant, type PromiseRecord, type RecoveryCase } from "@/lib/server/repo";
import { startPayment } from "@/lib/server/payment-service";
import { cancelPromise, freshDeliveryEtaIso } from "@/lib/server/promise-service";
import { requestRefund, staffDecideRefund } from "@/lib/server/refund-service";
import { promiseView } from "@/lib/server/views";
import { analyzeCase, approveCase, dismissCase, listCaseViews, recoveryOverview, refreshCase, resolveUnknown, scanUnpaid } from "@/lib/server/sales-recovery-service";
import { applyDiscount, DEFAULT_RECOVERY_POLICY, type RecoveryPlan, type RecoveryPolicy } from "@/lib/domain/sales-recovery";
import { amountValueToMinor, minorToAmountValue } from "@/lib/domain/money";

/**
 * Regression tests for the adversarial reviews of the sales-recovery module (money safety + product correctness).
 * Each block names the finding it guards.
 */

let fake: FakeYooKassaMcp;

beforeAll(() => {
  fake = installFake({ tools: ALL_FAKE_TOOLS });
});
afterAll(() => setTransportFactoryForTests(null));
beforeEach(() => resetWorld(fake));
afterEach(() => {
  process.env.RECONCILE_SETTLE_MS = "0";
  resetEnvCache();
});

function promiseByCode(code: string): PromiseRecord {
  const r = db().prepare("SELECT id, merchant_id FROM promises WHERE code = ?").get(code) as { id: string; merchant_id: string } | undefined;
  if (!r) throw new Error(`no promise ${code}`);
  return promises.get(r.merchant_id, r.id)!;
}

function caseFor(m: Merchant, code: string): RecoveryCase {
  const c = recoveryCases.findByPromiseCode(m.id, code);
  if (!c) throw new Error(`no case for ${code}`);
  return c;
}

async function expectApiError(p: Promise<unknown> | (() => unknown), code: string): Promise<ApiError> {
  let err: unknown;
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    err = e;
  }
  expect(err, `expected ApiError ${code}`).toBeInstanceOf(ApiError);
  expect((err as ApiError).code).toBe(code);
  return err as ApiError;
}

function setPolicy(m: Merchant, patch: Partial<RecoveryPolicy>): Merchant {
  merchants.updateConfig(m.id, { ...m.config, salesRecovery: { ...DEFAULT_RECOVERY_POLICY, ...patch } });
  return merchants.get(m.id)!;
}

async function analyzed(m: Merchant, code: string): Promise<RecoveryCase> {
  await scanUnpaid(m);
  return analyzeCase(m, caseFor(m, code).id);
}

async function sent(m: Merchant, code: string): Promise<RecoveryCase> {
  const c = await analyzed(m, code);
  const { case: s } = await approveCase(m, c.id);
  expect(s.state).toBe("INVOICE_SENT");
  return s;
}

function view(m: Merchant, id: string) {
  return listCaseViews(m).find((v) => v.id === id)!;
}

/* ------------------------------------------------------------------ money #1 */

describe("money #1: a mismatch keeps the lock — no second charge after money arrived", () => {
  it("paid with a wrong amount → ESCALATED, lock kept: no re-analysis, dismiss, new invoice or checkout until staff release", async () => {
    const m = merchant();
    const s = await sent(m, "PO-DE0002");
    fake.payInvoice(s.invoiceId!, { amountValue: "1.00" });
    const esc = await refreshCase(m, s.id, { force: true });
    expect(esc.state).toBe("ESCALATED");
    expect(esc.activeLock).toBeTruthy();
    expect(esc.recoveredPaymentId).toBeNull();

    await expectApiError(analyzeCase(m, s.id), "INVOICE_LOCKED");
    await expectApiError(() => dismissCase(m, s.id), "INVOICE_LOCKED");
    await expectApiError(approveCase(m, s.id), "INVALID_STATE");
    await expectApiError(startPayment(m, s.promiseId!), "RECOVERY_INVOICE_ACTIVE");
    expect(view(m, s.id)).toMatchObject({ canAnalyze: false, canDismiss: false, canApprove: false, canResolve: true, locked: true });
    expect(view(m, s.id).blockedReason).toContain("снимите блокировку");

    // The invoice is paid (no longer payable): staff confirm the money was settled → lock released.
    const released = await resolveUnknown(m, s.id, { type: "release_lock" });
    expect(released).toMatchObject({ state: "INVOICE_FAILED", activeLock: null });
    expect(recoveryEvents.forCase(m.id, s.id).at(-1)).toMatchObject({ eventType: "lock_released", source: "HUMAN" });
    // A new invoice is still refused: YooKassa shows a succeeded payment for this order (money #4).
    await expectApiError(approveCase(m, s.id), "ORDER_SETTLED");
    expect(fake.count("create_invoice")).toBe(1);
  });

  it("release_lock is only for an escalated, locked case", async () => {
    const m = merchant();
    const c = await analyzed(m, "PO-DE0002");
    await expectApiError(resolveUnknown(m, c.id, { type: "release_lock" }), "INVALID_STATE");
  });
});

/* ------------------------------------------------------------------ money #2 */

describe("money #2: adopt and RECOVERED never accept an older invoice / payment of the same order code", () => {
  async function unknownCase(m: Merchant) {
    const c = await analyzed(m, "PO-DE0002");
    fake.failNext("create_invoice", "internal_error"); // invoice created, answer lost
    const { case: u } = await approveCase(m, c.id);
    expect(u.state).toBe("OUTCOME_UNKNOWN");
    expect(u.invoiceExpiresAt).toBeTruthy(); // the exact expires_at we sent is remembered
    const real = [...fake.invoices.values()][0];
    return { c: u, real, amount: (c.plan as RecoveryPlan).newAmountMinor };
  }

  it("fake get_invoice matches the live schema: no created_at; expires_at only while pending", async () => {
    const m = merchant();
    const { real } = await unknownCase(m);
    expect(fake.invoices.get(real.id)!.created_at).toBeTruthy(); // kept internally only
    const pending = await mcpGetInvoice(m.id, null, real.id);
    expect(pending.created_at).toBeUndefined();
    expect(pending.expires_at).toBeTruthy();
    fake.payInvoice(real.id);
    const paid = await mcpGetInvoice(m.id, null, real.id);
    expect(paid.expires_at).toBeUndefined();
    expect(paid.payment_details?.status).toBe("succeeded");
  });

  it("an older PAID invoice with the same amount and code is refused (its payment predates the request)", async () => {
    const m = merchant();
    const { c, amount } = await unknownCase(m);
    const old = fake.injectInvoice({ amount: { value: minorToAmountValue(amount), currency: "RUB" }, description: "PO-DE0002 повторный счёт: прошлый прогон" });
    const pay = fake.payInvoice(old.id);
    fake.payments.get(pay.id)!.created_at = new Date(Date.now() - 2 * 3600_000).toISOString();
    await expectApiError(resolveUnknown(m, c.id, { type: "adopt", invoiceId: old.id }), "INVOICE_MISMATCH");
    expect(recoveryCases.get(m.id, c.id)!.state).toBe("OUTCOME_UNKNOWN");
    expect(promises.get(m.id, c.promiseId!)!.status).toBe("APPROVED");
  });

  it("an older PENDING invoice is refused by its expires_at (we sent ours to the millisecond)", async () => {
    const m = merchant();
    const { c, amount } = await unknownCase(m);
    const old = fake.injectInvoice({
      amount: { value: minorToAmountValue(amount), currency: "RUB" },
      description: "PO-DE0002 повторный счёт: час назад",
      expires_at: new Date(Date.now() + 23 * 3600_000).toISOString(),
    });
    await expectApiError(resolveUnknown(m, c.id, { type: "adopt", invoiceId: old.id }), "INVOICE_MISMATCH");
  });

  it("the real invoice is adopted; a payment older than the request is never counted as recovered", async () => {
    const m = merchant();
    const { c, real } = await unknownCase(m);
    const adopted = await resolveUnknown(m, c.id, { type: "adopt", invoiceId: real.id });
    expect(adopted).toMatchObject({ state: "INVOICE_SENT", invoiceId: real.id });
    const pay = fake.payInvoice(real.id);
    fake.payments.get(pay.id)!.created_at = new Date(Date.now() - 3 * 3600_000).toISOString();
    const after = await refreshCase(m, c.id, { force: true });
    expect(after.state).toBe("ESCALATED");
    expect(after.activeLock).toBeTruthy();
    expect(promises.get(m.id, c.promiseId!)!.status).toBe("APPROVED");
  });
});

/* ------------------------------------------------------------------ money #3 */

describe("money #3: an invoice with a payment in flight is never expired", () => {
  it("waiting_for_capture past expires_at → stays INVOICE_SENT with the lock; checkout stays blocked", async () => {
    const m = merchant();
    const s = await sent(m, "PO-DE0002");
    fake.payInvoice(s.invoiceId!, { paymentStatus: "waiting_for_capture" });
    fake.invoices.get(s.invoiceId!)!.expires_at = new Date(Date.now() - 10 * 60_000).toISOString();
    const after = await refreshCase(m, s.id, { force: true });
    expect(after.state).toBe("INVOICE_SENT");
    expect(after.activeLock).toBeTruthy();
    expect(recoveryEvents.forCase(m.id, s.id).at(-1)!.eventType).toBe("payment_in_progress");
    await expectApiError(startPayment(m, s.promiseId!), "RECOVERY_INVOICE_ACTIVE");
    expect(fake.count("create_payment")).toBe(0);
  });
});

/* ------------------------------------------------------------------ money #4 */

describe("money #4: approve and scan consult YooKassa for this order's own payments", () => {
  it("a provider pending payment of the order → PAYMENT_IN_PROGRESS, no create_invoice", async () => {
    const m = merchant();
    const c = await analyzed(m, "PO-DE0002");
    const p = promiseByCode("PO-DE0002");
    fake.injectPayment({ status: "pending", amount: { value: minorToAmountValue(p.amountMinor), currency: "RUB" }, description: `${p.code} Цветы: оплата` });
    const err = await expectApiError(approveCase(m, c.id), "PAYMENT_IN_PROGRESS");
    expect(err.message).toContain("pending");
    expect(fake.count("create_invoice")).toBe(0);
    expect(recoveryCases.get(m.id, c.id)!).toMatchObject({ state: "AWAITING_APPROVAL", activeLock: null });
    expect(recoveryCases.get(m.id, c.id)!.error).toContain("незавершённый платёж");
  });

  it("a provider succeeded payment unknown locally → ORDER_SETTLED, case ESCALATED; an older payment (before approval) is ignored", async () => {
    const m = merchant();
    const c = await analyzed(m, "PO-DE0002");
    const p = promiseByCode("PO-DE0002");
    // A payment of an earlier incarnation of the same DEMO code (before the buyer approved these terms): not this order.
    fake.injectPayment({
      status: "succeeded",
      amount: { value: minorToAmountValue(p.amountMinor), currency: "RUB" },
      description: `${p.code} прошлый прогон`,
      created_at: new Date(Date.parse(p.approvedAt!) - 3600_000).toISOString(),
    });
    const fresh = fake.injectPayment({ status: "succeeded", amount: { value: minorToAmountValue(p.amountMinor), currency: "RUB" }, description: `${p.code} Цветы: оплачено` });
    const err = await expectApiError(approveCase(m, c.id), "ORDER_SETTLED");
    expect(err.message).toContain(fresh.id);
    expect(recoveryCases.get(m.id, c.id)!.state).toBe("ESCALATED");
    expect(recoveryEvents.forCase(m.id, c.id).some((e) => e.eventType === "provider_payment_found" && e.source === "LIVE_MCP")).toBe(true);
    expect(fake.count("create_invoice")).toBe(0);
  });

  it("only an older payment of the code → invoice is created", async () => {
    const m = merchant();
    const c = await analyzed(m, "PO-DE0002");
    const p = promiseByCode("PO-DE0002");
    fake.injectPayment({
      status: "succeeded",
      amount: { value: minorToAmountValue(p.amountMinor), currency: "RUB" },
      description: `${p.code} прошлый прогон`,
      created_at: new Date(Date.parse(p.approvedAt!) - 3600_000).toISOString(),
    });
    expect((await approveCase(m, c.id)).case.state).toBe("INVOICE_SENT");
  });

  it("scan skips an order that YooKassa shows as paid after its approval", async () => {
    const m = merchant();
    const p = promiseByCode("PO-DE0003");
    fake.injectPayment({ status: "succeeded", amount: { value: minorToAmountValue(p.amountMinor), currency: "RUB" }, description: `${p.code} Цветы: оплачено` });
    const res = await scanUnpaid(m);
    expect(recoveryCases.findByPromiseCode(m.id, "PO-DE0003")).toBeNull();
    expect(res.created).toBe(4);
    expect(res.providerNote).toContain("уже оплачены или оплачиваются в ЮKassa (пропущено): 1");
  });
});

/* ------------------------------------------------------------------ money #5 */

describe("money #5: the invoice never outlives the order deadline", () => {
  function setDeadline(code: string, iso: string) {
    db().prepare("UPDATE promises SET deadline_at = ? WHERE code = ?").run(iso, code);
  }

  it("expires_at is capped so that a payment at expiry still meets the deadline", async () => {
    const m = setPolicy(merchant(), { invoiceTtlHours: 720 });
    const deadline = new Date(Date.now() + 30 * 3600_000).toISOString();
    setDeadline("PO-DE0002", deadline);
    const s = await sent(m, "PO-DE0002");
    const args = fake.callsOf("create_invoice")[0].args as { expires_at: string };
    const expires = Date.parse(args.expires_at);
    expect(expires).toBeLessThan(Date.parse(deadline));
    expect(expires - Date.now()).toBeGreaterThan(15 * 60_000);
    expect(Date.parse(freshDeliveryEtaIso(m, promiseByCode("PO-DE0002"), args.expires_at))).toBeLessThanOrEqual(Date.parse(deadline));
    expect(s.invoiceExpiresAt).toBeTruthy();
  });

  it("an unachievable deadline → DEADLINE_NOT_MET, nothing sent", async () => {
    const m = merchant();
    const c = await analyzed(m, "PO-DE0002");
    setDeadline("PO-DE0002", new Date(Date.now() + 60_000).toISOString());
    await expectApiError(approveCase(m, c.id), "DEADLINE_NOT_MET");
    expect(fake.count("create_invoice")).toBe(0);
  });

  it("paid after the deadline became unachievable → ESCALATED with the lock, the order is not marked paid", async () => {
    const m = merchant();
    const deadline = new Date(Date.now() + 30 * 3600_000).toISOString();
    setDeadline("PO-DE0002", deadline);
    const s = await sent(m, "PO-DE0002");
    const pay = fake.payInvoice(s.invoiceId!);
    fake.payments.get(pay.id)!.created_at = new Date(Date.parse(deadline) + 3600_000).toISOString();
    const after = await refreshCase(m, s.id, { force: true });
    expect(after.state).toBe("ESCALATED");
    expect(after.activeLock).toBeTruthy();
    expect(after.error).toContain("недостижим");
    expect(promises.get(m.id, s.promiseId!)!.status).toBe("APPROVED");
    expect(payments.listByPromise(m.id, s.promiseId!)).toHaveLength(0);
  });
});

/* ------------------------------------------------------------------ money #6 */

describe("money #6: approve re-runs the policy with fresh facts", () => {
  it("discount no longer allowed for the reason → PLAN_STALE", async () => {
    const m = merchant();
    const c = await analyzed(m, "PO-DE0001");
    expect((c.plan as RecoveryPlan).action).toBe("REISSUE_WITH_DISCOUNT");
    await expectApiError(approveCase(setPolicy(m, { discountOnlyForReasons: [] }), c.id), "PLAN_STALE");
    expect(fake.count("create_invoice")).toBe(0);
  });

  it("time window changed (too early to contact now) → PLAN_STALE", async () => {
    const m = merchant();
    const c = await analyzed(m, "PO-DE0002");
    await expectApiError(approveCase(setPolicy(m, { minAgeMinutes: 100_000, maxAgeHours: 5000 }), c.id), "PLAN_STALE");
    expect(fake.count("create_invoice")).toBe(0);
  });
});

/* ------------------------------------------------------------------ money #7 / #8 */

describe("money #7/#8: throttled refresh and automatic payment tracking", () => {
  it("refresh without force is throttled; the staff overview re-checks sent invoices (≥ 30 s apart) and records RECOVERED", async () => {
    const m = merchant();
    const s = await sent(m, "PO-DE0002");
    await refreshCase(m, s.id); // first check
    const before = fake.count("get_invoice");
    await refreshCase(m, s.id); // within the throttle window → no MCP call
    expect(fake.count("get_invoice")).toBe(before);

    fake.payInvoice(s.invoiceId!);
    db().prepare("UPDATE recovery_cases SET last_checked_at = ? WHERE id = ?").run(new Date(Date.now() - 60_000).toISOString(), s.id);
    const overview = await recoveryOverview(m);
    expect(overview.cases.find((v) => v.id === s.id)!.state).toBe("RECOVERED");
    expect(promises.get(m.id, s.promiseId!)!.status).toBe("FULFILLMENT_MONITORING");

    const other = await sent(m, "PO-DE0001");
    await recoveryOverview(m);
    const afterFirst = fake.count("get_invoice");
    await recoveryOverview(m); // checked < 30 s ago → skipped
    expect(fake.count("get_invoice")).toBe(afterFirst);
    expect(recoveryCases.get(m.id, other.id)!.state).toBe("INVOICE_SENT");
  });
});

/* ------------------------------------------------------------------ product */

describe("product: order cancel, buyer page, dead buttons, one meaning of the invoice limit", () => {
  it("#1 the buyer cannot cancel the order while a recovery invoice holds the lock", async () => {
    const m = merchant();
    const s = await sent(m, "PO-DE0001");
    await expectApiError(() => cancelPromise(m, promises.get(m.id, s.promiseId!)!, "Покупатель"), "RECOVERY_INVOICE_ACTIVE");
    expect(promises.get(m.id, s.promiseId!)!.status).toBe("APPROVED");
    fake.setInvoiceStatus(s.invoiceId!, "canceled");
    expect((await refreshCase(m, s.id, { force: true })).state).toBe("INVOICE_EXPIRED");
    cancelPromise(m, promises.get(m.id, s.promiseId!)!, "Покупатель");
    expect(promises.get(m.id, s.promiseId!)!.status).toBe("CANCELLED");
  });

  it("#2/#4 an order with an active checkout attempt: no «Выставить счёт» button, a reason instead; its attempt is not counted as a recovery invoice", async () => {
    const m = setPolicy(merchant(), { minAgeMinutes: 0 });
    const p = await approvedPromise(m);
    await startPayment(m, p.id);
    await scanUnpaid(m);
    const c = await analyzeCase(m, caseFor(m, p.code).id);
    expect(c.state).toBe("AWAITING_APPROVAL");
    expect((c.decision as { facts: { invoicesSoFar: number } }).facts.invoicesSoFar).toBe(0);
    const v = view(m, c.id);
    expect(v.canApprove).toBe(false);
    expect(v.blockedReason).toContain("незавершённый платёж");
  });

  it("#3 the buyer page shows the recovery invoice link instead of the ordinary checkout", async () => {
    const m = merchant();
    const s = await sent(m, "PO-DE0001");
    const pv = promiseView(m, promises.get(m.id, s.promiseId!)!, false);
    expect(pv.recoveryInvoice).toMatchObject({ state: "INVOICE_SENT", amountMinor: s.invoiceAmountMinor, currency: "RUB" });
    expect(pv.recoveryInvoice!.url).toMatch(/^https:\/\//);
    expect(pv.recoveryInvoice!.expiresAt).toBeTruthy();
    // No lock → nothing shown.
    expect(promiseView(m, promiseByCode("PO-DE0003"), false).recoveryInvoice).toBeNull();
  });
});

/* ------------------------------------------------------------------ refund receipt */

describe("needsOtherFiles: full refund of a discounted recovered payment", () => {
  it("the refund receipt repeats the discounted order lines (not a single «Частичный возврат» line)", async () => {
    const m = merchant();
    const s = await sent(m, "PO-DE0001");
    const paid = s.invoiceAmountMinor!;
    expect(paid).toBe(applyDiscount(promiseByCode("PO-DE0001").amountMinor, DEFAULT_RECOVERY_POLICY.maxDiscountPercent));
    fake.payInvoice(s.invoiceId!);
    expect((await refreshCase(m, s.id, { force: true })).state).toBe("RECOVERED");
    const r = requestRefund(m, s.promiseId!, paid, "Покупатель передумал", "Сотрудник");
    await staffDecideRefund(m, r.id, "approve");
    const call = fake.callsOf("create_refund")[0];
    expect(call).toBeTruthy();
    const receipt = call.args.receipt as { items: { description: string; amount: { value: string }; quantity: number }[] };
    expect(receipt).toBeTruthy(); // receipts are on for the DEMO shops
    const titles = promiseByCode("PO-DE0001").terms.items.map((i) => i.title.slice(0, 128));
    expect(receipt.items.every((i) => titles.includes(i.description) || i.description.startsWith("Доставка"))).toBe(true);
    expect(receipt.items.some((i) => i.description.startsWith("Частичный возврат"))).toBe(false);
    expect(receipt.items.reduce((sum, i) => sum + amountValueToMinor(i.amount.value) * i.quantity, 0)).toBe(paid);
  });
});
