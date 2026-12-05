import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { installFake, merchant, resetWorld } from "../fixtures/flow";
import { ALL_FAKE_TOOLS, DEFAULT_FAKE_TOOLS, FakeYooKassaMcp, validateInvoiceArgs } from "../fixtures/fake-yookassa-mcp";
import { McpCallError, setTransportFactoryForTests } from "@/lib/server/mcp/client";
import {
  ALLOWED_TOOLS,
  ensureDiscovery,
  INVOICE_ID_LENGTH,
  mcpCreateInvoice,
  mcpGetInvoice,
  mcpGetPayment,
  type InvoiceCartItem,
  type ReceiptPayload,
} from "@/lib/server/mcp/yookassa";
import { db } from "@/lib/server/db";
import { mcpTraces, recoveryCases, recoveryEvents, type NewRecoveryCase } from "@/lib/server/repo";

let fake: FakeYooKassaMcp;

beforeAll(() => {
  fake = installFake({ tools: ALL_FAKE_TOOLS });
});
afterAll(() => setTransportFactoryForTests(null));
beforeEach(() => resetWorld(fake));

const EMAIL = "buyer.private@example.com";

function future(hours = 24) {
  return new Date(Date.now() + hours * 3600_000).toISOString();
}

/** 2 × 1500.00 bouquet (10% off → 1350.00) + 300.00 delivery = 3000.00. */
const CART: InvoiceCartItem[] = [
  { description: "Букет «Классика»", price: { value: "1500.00", currency: "RUB" }, discount_price: { value: "1350.00", currency: "RUB" }, quantity: 2 },
  { description: "Доставка: курьер", price: { value: "300.00", currency: "RUB" }, quantity: 1 },
];
const RECEIPT: ReceiptPayload = {
  customer: { email: EMAIL },
  items: [
    { description: "Букет «Классика»", amount: { value: "1350.00", currency: "RUB" }, vat_code: 1, quantity: 2, measure: "piece", payment_subject: "commodity", payment_mode: "full_payment" },
    { description: "Доставка: курьер", amount: { value: "300.00", currency: "RUB" }, vat_code: 1, quantity: 1, measure: "piece", payment_subject: "service", payment_mode: "full_payment" },
  ],
  internet: true,
  tax_system_code: 1,
};

function invoiceInput(over: Partial<Parameters<typeof mcpCreateInvoice>[2]> = {}): Parameters<typeof mcpCreateInvoice>[2] {
  return { amountValue: "3000.00", currency: "RUB", description: "PO-ABC123 повторный счёт: Букет «Классика»", cart: CART, expiresAt: future(), receipt: RECEIPT, ...over };
}

async function expectMcpError(p: Promise<unknown>, kind: McpCallError["kind"]) {
  let err: unknown;
  try {
    await p;
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(McpCallError);
  expect((err as McpCallError).kind).toBe(kind);
  return err as McpCallError;
}

describe("C: invoice tools in the MCP adapter", () => {
  it("fake: invoice tools are opt-in; reset() keeps the constructor's tool set", () => {
    expect(new FakeYooKassaMcp().enabledTools.has("create_invoice")).toBe(false);
    expect(DEFAULT_FAKE_TOOLS).not.toContain("get_invoice");
    fake.reset();
    expect(fake.enabledTools.has("create_invoice")).toBe(true);
    expect(fake.enabledTools.has("get_invoice")).toBe(true);
  });

  it("create_invoice / get_invoice are allowlisted and capabilities come from tools/list", async () => {
    expect(ALLOWED_TOOLS).toEqual(expect.arrayContaining(["create_invoice", "get_invoice"]));
    const caps = await ensureDiscovery(merchant().id, { force: true });
    expect(caps.canCreateInvoice).toBe(true);
    expect(caps.canReadInvoice).toBe(true);

    resetWorld(fake, { tools: ["create_payment", "get_payment", "get_payments"] });
    const without = await ensureDiscovery(merchant().id, { force: true });
    expect(without.canCreateInvoice).toBe(false);
    expect(without.canReadInvoice).toBe(false);
  });

  it("no create_invoice in tools/list → NOT_SENT, the tool is never called", async () => {
    resetWorld(fake, { tools: ["create_payment", "get_payment", "get_payments", "get_invoice"] });
    await expectMcpError(mcpCreateInvoice(merchant().id, null, invoiceInput()), "NOT_SENT");
    expect(fake.calls).toHaveLength(0);
  });

  it("sends exactly the live-schema fields and returns a parsed invoice; trace masks the buyer email", async () => {
    const m = merchant();
    const inv = await mcpCreateInvoice(m.id, null, invoiceInput());
    expect(inv.id).toHaveLength(INVOICE_ID_LENGTH);
    expect(inv.status).toBe("pending");
    expect(inv.amount).toEqual({ value: "3000.00", currency: "RUB" });
    expect(inv.url).toContain(inv.id);

    expect(fake.count("create_invoice")).toBe(1);
    const args = fake.callsOf("create_invoice")[0].args;
    expect(Object.keys(args).sort()).toEqual(["amount", "cart", "description", "expires_at", "receipt"]);
    expect(args.cart).toEqual(CART);
    expect(fake.invoices.get(inv.id)?.cart).toEqual(CART);

    const trace = mcpTraces.recent(m.id).find((t) => t.tool === "create_invoice");
    expect(trace?.ok).toBe(true);
    expect(JSON.stringify(trace?.args)).not.toContain(EMAIL);
    expect(JSON.stringify(trace?.args)).not.toContain("test-token");
  });

  it("description is cut to 128 characters", async () => {
    await mcpCreateInvoice(merchant().id, null, invoiceInput({ description: "Д".repeat(300) }));
    expect(String(fake.callsOf("create_invoice")[0].args.description)).toHaveLength(128);
  });

  it("provider validation (cart does not add up) → TOOL_ERROR, nothing created", async () => {
    const err = await expectMcpError(mcpCreateInvoice(merchant().id, null, invoiceInput({ amountValue: "2999.00" })), "TOOL_ERROR");
    expect(JSON.stringify(err.providerPayload)).toContain("invalid_request");
    expect(fake.invoices.size).toBe(0);
  });

  it.each(["hang", "hang_after_create", "garbage", "bad_schema", "internal_error"] as const)("create_invoice failure %s → OUTCOME_UNKNOWN (never retried)", async (mode) => {
    // hang modes wait for MCP_CALL_TIMEOUT_MS (5 s in tests).
    fake.failNext("create_invoice", mode);
    await expectMcpError(mcpCreateInvoice(merchant().id, null, invoiceInput()), "OUTCOME_UNKNOWN");
    expect(fake.count("create_invoice")).toBe(1);
  });

  it("create_invoice is_error invalid_request → TOOL_ERROR (definitive rejection)", async () => {
    fake.failNext("create_invoice", "is_error");
    await expectMcpError(mcpCreateInvoice(merchant().id, null, invoiceInput()), "TOOL_ERROR");
  });

  it("get_invoice: pending → paid; payment_details.id is verified with get_payment", async () => {
    const m = merchant();
    const inv = await mcpCreateInvoice(m.id, null, invoiceInput());
    const pending = await mcpGetInvoice(m.id, null, inv.id);
    expect(pending.status).toBe("pending");
    expect(pending.payment_details ?? null).toBeNull();

    const payment = fake.payInvoice(inv.id);
    const paid = await mcpGetInvoice(m.id, null, inv.id);
    expect(paid.status).toBe("succeeded");
    expect(paid.payment_details).toEqual({ id: payment.id, status: "succeeded" });
    const p = await mcpGetPayment(m.id, null, paid.payment_details!.id);
    expect(p.status).toBe("succeeded");
    expect(p.amount).toEqual(inv.amount);
  });

  it("get_invoice: expired/canceled status and payment attempt without success are reported as-is", async () => {
    const m = merchant();
    const a = await mcpCreateInvoice(m.id, null, invoiceInput());
    fake.payInvoice(a.id, { paymentStatus: "pending" });
    const stillPending = await mcpGetInvoice(m.id, null, a.id);
    expect(stillPending.status).toBe("pending");
    expect(stillPending.payment_details?.status).toBe("pending");

    const b = await mcpCreateInvoice(m.id, null, invoiceInput());
    fake.setInvoiceStatus(b.id, "canceled");
    expect((await mcpGetInvoice(m.id, null, b.id)).status).toBe("canceled");
  });

  it("get_invoice guards: bad id length is not sent; foreign id / bad schema / errors are TOOL_ERROR", async () => {
    const m = merchant();
    await expectMcpError(mcpGetInvoice(m.id, null, "short"), "NOT_SENT");
    expect(fake.count("get_invoice")).toBe(0);

    await expectMcpError(mcpGetInvoice(m.id, null, `in-${crypto.randomUUID()}`), "TOOL_ERROR"); // not_found
    const inv = await mcpCreateInvoice(m.id, null, invoiceInput());
    fake.failNext("get_invoice", "bad_schema");
    await expectMcpError(mcpGetInvoice(m.id, null, inv.id), "TOOL_ERROR");
    fake.failNext("get_invoice", "garbage");
    await expectMcpError(mcpGetInvoice(m.id, null, inv.id), "TOOL_ERROR");
    fake.failNext("get_invoice", "is_error");
    await expectMcpError(mcpGetInvoice(m.id, null, inv.id), "TOOL_ERROR");
  });

  it("fake validation mirrors the live schema (required fields, receipt shape, sums)", () => {
    const ok = { amount: { value: "3000.00", currency: "RUB" }, cart: CART, expires_at: future(), receipt: RECEIPT };
    expect(validateInvoiceArgs(ok)).toBeNull();
    expect(validateInvoiceArgs({ ...ok, cart: [] })).toMatch(/cart/);
    expect(validateInvoiceArgs({ ...ok, expires_at: undefined })).toMatch(/expires_at/);
    expect(validateInvoiceArgs({ ...ok, expires_at: new Date(Date.now() - 1000).toISOString() })).toMatch(/future/);
    expect(validateInvoiceArgs({ ...ok, amount: undefined })).toMatch(/amount/);
    expect(validateInvoiceArgs({ ...ok, receipt: { ...RECEIPT, customer: {} } })).toMatch(/customer/);
    expect(validateInvoiceArgs({ ...ok, receipt: { ...RECEIPT, items: [{ ...RECEIPT.items[0], quantity: 1.5 }] } })).toMatch(/quantity/);
    expect(validateInvoiceArgs({ ...ok, receipt: { ...RECEIPT, items: [RECEIPT.items[0]] } })).toMatch(/receipt total/);
    expect(
      validateInvoiceArgs({ ...ok, cart: [{ ...CART[0], discount_price: { value: "1600.00", currency: "RUB" } }, CART[1]] }),
    ).toMatch(/discount_price above price|cart total/);
  });
});

describe("D: recovery_cases / recovery_events persistence", () => {
  // resetDemoData does not wipe the recovery tables (seed.ts is owned elsewhere): start each test clean.
  beforeEach(() => {
    db().exec("DELETE FROM recovery_events; DELETE FROM recovery_cases;");
  });

  function newCase(over: Partial<NewRecoveryCase> = {}): NewRecoveryCase {
    return {
      merchantId: merchant().id,
      promiseId: "p-1",
      promiseCode: "PO-AAA111",
      source: "LOCAL",
      externalPaymentId: null,
      amountMinor: 300_000,
      currency: "RUB",
      description: "DEMO заказ",
      ...over,
    };
  }

  it("migration created both tables", () => {
    const tables = (db().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
    expect(tables).toEqual(expect.arrayContaining(["recovery_cases", "recovery_events"]));
  });

  it("one case per order: insertIfAbsent returns the existing case; plain insert hits the UNIQUE index", () => {
    const first = recoveryCases.insertIfAbsent(newCase());
    expect(first.created).toBe(true);
    expect(first.case.state).toBe("FOUND");
    expect(first.case.invoiceCount).toBe(0);
    const again = recoveryCases.insertIfAbsent(newCase({ source: "PROVIDER", externalPaymentId: "pay-x" }));
    expect(again.created).toBe(false);
    expect(again.case.id).toBe(first.case.id);
    expect(() => recoveryCases.insert(newCase())).toThrow(/UNIQUE/);
    // Same code in another tenant is a different order.
    expect(recoveryCases.insertIfAbsent(newCase({ merchantId: merchant("bakery-demo").id })).created).toBe(true);
  });

  it("unmatched provider payments are deduplicated by payment id", () => {
    const a = recoveryCases.insertIfAbsent(newCase({ promiseId: null, promiseCode: null, source: "PROVIDER", externalPaymentId: "pay-1" }));
    const b = recoveryCases.insertIfAbsent(newCase({ promiseId: null, promiseCode: null, source: "PROVIDER", externalPaymentId: "pay-1" }));
    expect(b.created).toBe(false);
    expect(b.case.id).toBe(a.case.id);
    expect(() => recoveryCases.insert(newCase({ promiseId: null, promiseCode: null, source: "PROVIDER", externalPaymentId: "pay-1" }))).toThrow(/UNIQUE/);
  });

  it("compare-and-set update, JSON round-trip, tenant isolation", () => {
    const m = merchant();
    const c = recoveryCases.insert(newCase());
    expect(recoveryCases.update(m.id, c.id, "ANALYZED", { state: "AWAITING_APPROVAL" })).toBe(false);
    const decision = { answers: { reason: { kind: "choice", choice: "PRICE_TOO_HIGH", probabilities: { PRICE_TOO_HIGH: 0.8 }, confidence: 0.7 } } };
    const plan = { action: "REISSUE_WITH_DISCOUNT", discountPercent: 10, newAmountMinor: 270_000 };
    expect(
      recoveryCases.update(m.id, c.id, ["FOUND", "ANALYZED"], { state: "AWAITING_APPROVAL", reason: "PRICE_TOO_HIGH", decision, plan, engine: { id: "mock" } }),
    ).toBe(true);
    const got = recoveryCases.get(m.id, c.id)!;
    expect(got.state).toBe("AWAITING_APPROVAL");
    expect(got.decision).toEqual(decision);
    expect(got.plan).toEqual(plan);
    expect(got.engine).toEqual({ id: "mock" });
    expect(recoveryCases.get(merchant("bakery-demo").id, c.id)).toBeNull();
    expect(recoveryCases.update(merchant("bakery-demo").id, c.id, null, { state: "DISMISSED" })).toBe(false);
    expect(recoveryCases.listByStates(m.id, ["AWAITING_APPROVAL"]).map((x) => x.id)).toEqual([c.id]);
    expect(recoveryCases.forPromise(m.id, "p-1").map((x) => x.id)).toEqual([c.id]);
  });

  it("beginInvoice takes the lock once; invoice id belongs to one case; reopen keeps invoice_count", () => {
    const m = merchant();
    const c = recoveryCases.insert(newCase());
    recoveryCases.update(m.id, c.id, "FOUND", { state: "AWAITING_APPROVAL" });
    expect(recoveryCases.beginInvoice(m.id, c.id, ["AWAITING_APPROVAL"])).toBe(true);
    expect(recoveryCases.beginInvoice(m.id, c.id, ["AWAITING_APPROVAL", "INVOICE_CREATING"])).toBe(false);
    const locked = recoveryCases.get(m.id, c.id)!;
    expect(locked.state).toBe("INVOICE_CREATING");
    expect(locked.activeLock).toBe("p-1");
    expect(locked.invoiceRequestedAt).toBeTruthy();

    const invoiceId = `in-${crypto.randomUUID()}`;
    expect(
      recoveryCases.update(m.id, c.id, "INVOICE_CREATING", {
        state: "INVOICE_SENT",
        invoiceId,
        invoiceUrl: "https://yookassa.test/i",
        invoiceStatus: "pending",
        invoiceAmountMinor: 270_000,
        invoiceExpiresAt: future(),
        countInvoice: true,
        sentAt: new Date().toISOString(),
      }),
    ).toBe(true);
    expect(recoveryCases.findByInvoiceId(invoiceId)?.id).toBe(c.id);
    const other = recoveryCases.insert(newCase({ promiseId: "p-2", promiseCode: "PO-BBB222" }));
    expect(() => recoveryCases.update(m.id, other.id, null, { invoiceId })).toThrow(/UNIQUE/);

    expect(recoveryCases.update(m.id, c.id, "INVOICE_SENT", { state: "INVOICE_EXPIRED", invoiceStatus: "canceled", releaseLock: true, markChecked: true })).toBe(true);
    const expired = recoveryCases.get(m.id, c.id)!;
    expect(expired.activeLock).toBeNull();
    expect(expired.checkCount).toBe(1);
    expect(recoveryCases.reopen(m.id, c.id, ["RECOVERED"])).toBe(false);
    expect(recoveryCases.reopen(m.id, c.id, ["INVOICE_EXPIRED"])).toBe(true);
    const reopened = recoveryCases.get(m.id, c.id)!;
    expect(reopened.state).toBe("FOUND");
    expect(reopened.invoiceId).toBeNull();
    expect(reopened.invoiceCount).toBe(1);
  });

  it("events: ordered per case, source constrained, tenant-scoped", () => {
    const m = merchant();
    const c = recoveryCases.insert(newCase());
    recoveryEvents.add({ merchantId: m.id, caseId: c.id, eventType: "found", source: "LIVE_APP", title: "Найден неоплаченный заказ" });
    recoveryEvents.add({ merchantId: m.id, caseId: c.id, eventType: "link_sent", source: "SIMULATED", title: "Ссылка отправлена (SIMULATED)", metadata: { channel: "none" } });
    const events = recoveryEvents.forCase(m.id, c.id);
    expect(events.map((e) => e.eventType)).toEqual(["found", "link_sent"]);
    expect(events[1].metadata).toEqual({ channel: "none" });
    expect(recoveryEvents.forCase(merchant("bakery-demo").id, c.id)).toEqual([]);
    expect(() =>
      recoveryEvents.add({ merchantId: m.id, caseId: c.id, eventType: "x", source: "FAKE" as never, title: "x" }),
    ).toThrow(/CHECK/);
  });
});
