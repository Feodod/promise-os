import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { approvedPromise, installFake, merchant, resetWorld } from "../fixtures/flow";
import type { FakeYooKassaMcp } from "../fixtures/fake-yookassa-mcp";
import { callTool, isDefinitiveRejection, McpCallError, setTransportFactoryForTests, type McpConnectionConfig, type TransportFactory } from "@/lib/server/mcp/client";
import { resetEnvCache } from "@/lib/server/env";
import { db, tx } from "@/lib/server/db";
import { paymentDescription, reconcileUnknown, refreshPayment, startPayment, staffResolvePayment } from "@/lib/server/payment-service";
import { payments, promises, timeline, type Merchant, type PaymentRecord, type PromiseRecord } from "@/lib/server/repo";
import { ApiError } from "@/lib/server/context";

let fake: FakeYooKassaMcp;

beforeAll(() => {
  fake = installFake();
});
afterAll(() => setTransportFactoryForTests(null));
beforeEach(() => {
  setTransportFactoryForTests(fake.factory());
  resetWorld(fake);
});
afterEach(() => {
  process.env.MCP_CALL_TIMEOUT_MS = "5000";
  resetEnvCache();
});

function shortTimeout() {
  process.env.MCP_CALL_TIMEOUT_MS = "300";
  resetEnvCache();
}

async function expectApiError(p: Promise<unknown>, code: string, status?: number): Promise<ApiError> {
  let err: unknown;
  try {
    await p;
  } catch (e) {
    err = e;
  }
  expect(err, `expected ApiError ${code}`).toBeInstanceOf(ApiError);
  expect((err as ApiError).code).toBe(code);
  if (status !== undefined) expect((err as ApiError).status).toBe(status);
  return err as ApiError;
}

function hasEvent(m: Merchant, promiseId: string, type: string) {
  return timeline.forPromise(m.id, promiseId).some((e) => e.eventType === type);
}

/** Payment confirmed by the provider as succeeded but with a different amount → MISMATCH with a provider id. */
async function succeededMismatch(m: Merchant): Promise<{ promise: PromiseRecord; attempt: PaymentRecord }> {
  const p = await approvedPromise(m);
  const { payment } = await startPayment(m, p.id);
  fake.setPaymentStatus(payment.externalPaymentId!, "succeeded");
  fake.failNext("get_payment", "wrong_amount");
  const r = await refreshPayment(m, p.id, { force: true });
  expect(r.payment?.attemptState).toBe("MISMATCH");
  expect(r.promise.status).toBe("AWAITING_HUMAN");
  return { promise: r.promise, attempt: r.payment! };
}

/** Simulate a process crash mid-startPayment: reserved CREATING attempt, Promise in PAYMENT_PENDING. */
function stuckCreating(m: Merchant, p: PromiseRecord, opts: { ageMs: number; sent: boolean }): PaymentRecord {
  const attempt = tx(() => {
    const a = payments.insertReserved({ merchantId: m.id, promiseId: p.id, amountMinor: p.amountMinor, currency: p.currency, description: paymentDescription(m, p) });
    promises.update(m.id, p.id, "APPROVED", { status: "PAYMENT_PENDING" });
    return a;
  });
  const at = new Date(Date.now() - opts.ageMs).toISOString();
  db().prepare("UPDATE payments SET created_at = ?, sent_at = ? WHERE id = ?").run(at, opts.sent ? at : null, attempt.id);
  return payments.get(m.id, attempt.id)!;
}

/* ------------------------------------------------------------------ */
/* #0 / #15: confirm_not_created never releases a lock over a real payment */
/* ------------------------------------------------------------------ */

describe("#0/#15 staff cannot declare an existing provider payment 'not created'", () => {
  it("succeeded-but-mismatched payment: confirm_not_created → 409, lock kept, no second create_payment", async () => {
    const m = merchant();
    const { promise, attempt } = await succeededMismatch(m);
    await expectApiError(staffResolvePayment(m, promise.id, { type: "confirm_not_created" }), "PAYMENT_EXISTS", 409);
    const still = payments.activeForPromise(m.id, promise.id)!;
    expect(still.id).toBe(attempt.id);
    expect(still.attemptState).toBe("MISMATCH");
    expect(promises.get(m.id, promise.id)!.status).toBe("AWAITING_HUMAN");
    const again = await startPayment(m, promise.id);
    expect(again.reused).toBe(true);
    expect(fake.count("create_payment")).toBe(1);
  });

  it("create-path mismatch: confirm_not_created → 409", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    fake.failNext("create_payment", "wrong_amount");
    await startPayment(m, p.id);
    await expectApiError(staffResolvePayment(m, p.id, { type: "confirm_not_created" }), "PAYMENT_EXISTS", 409);
    expect(payments.activeForPromise(m.id, p.id)?.attemptState).toBe("MISMATCH");
  });

  it("cancel_mismatch: Promise CANCELLED, attempt stays MISMATCH (lock released), staff told to refund in the dashboard", async () => {
    const m = merchant();
    const { promise, attempt } = await succeededMismatch(m);
    const r = await staffResolvePayment(m, promise.id, { type: "cancel_mismatch" });
    expect(r.promise.status).toBe("CANCELLED");
    expect(r.payment?.attemptState).toBe("MISMATCH");
    expect(r.payment?.activeLock).toBeNull();
    expect(r.payment?.externalPaymentId).toBe(attempt.externalPaymentId);
    const ev = timeline.forPromise(m.id, promise.id).find((e) => e.eventType === "payment_mismatch_cancelled");
    expect(ev?.source).toBe("HUMAN");
    expect(ev?.title).toContain("возврат");
    expect(ev?.title).toContain(attempt.externalPaymentId!);
    expect(hasEvent(m, promise.id, "paid")).toBe(false);

    // No path leads to a new create_payment for this Promise: CANCELLED is terminal and nothing is left to resolve.
    await expectApiError(startPayment(m, promise.id), "NOT_APPROVED", 409);
    expect(fake.count("create_payment")).toBe(1);
    await expectApiError(staffResolvePayment(m, promise.id, { type: "confirm_not_created" }), "NOT_FOUND", 404);
    await expectApiError(staffResolvePayment(m, promise.id, { type: "cancel_mismatch" }), "NOT_FOUND", 404);
  });

  it("cancel_mismatch is refused for a non-MISMATCH attempt", async () => {
    shortTimeout();
    const m = merchant();
    const p = await approvedPromise(m);
    fake.failNext("create_payment", "hang");
    await startPayment(m, p.id);
    await expectApiError(staffResolvePayment(m, p.id, { type: "cancel_mismatch" }), "INVALID_STATE", 409);
    expect(promises.get(m.id, p.id)!.status).toBe("PAYMENT_PENDING");
  });

  it("MANUAL_REVIEW (several provider candidates, no id yet) refuses confirm_not_created and keeps the lock", async () => {
    shortTimeout();
    const m = merchant();
    const p = await approvedPromise(m);
    fake.failNext("create_payment", "hang");
    await startPayment(m, p.id);
    const desc = paymentDescription(m, p);
    fake.injectPayment({ amount: { value: (p.amountMinor / 100).toFixed(2), currency: p.currency }, description: desc });
    fake.injectPayment({ amount: { value: (p.amountMinor / 100).toFixed(2), currency: p.currency }, description: desc });
    expect(await reconcileUnknown(m, p.id)).toBe("AMBIGUOUS");
    await expectApiError(staffResolvePayment(m, p.id, { type: "confirm_not_created" }), "PAYMENT_EXISTS", 409);
    const still = payments.activeForPromise(m.id, p.id);
    expect(still?.attemptState).toBe("MANUAL_REVIEW");
    expect(still?.activeLock).toBe(p.id);
    expect(fake.count("create_payment")).toBe(1);
  });
});

/* ------------------------------------------------------------------ */
/* #4: stale CREATING attempts are recovered                           */
/* ------------------------------------------------------------------ */

describe("#4 attempt stuck in CREATING", () => {
  it("never sent (no sentAt, >60 s): refreshPayment marks NOT_SENT, releases the lock, Promise back to APPROVED", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    const stuck = stuckCreating(m, p, { ageMs: 120_000, sent: false });
    const r = await refreshPayment(m, p.id);
    expect(r.promise.status).toBe("APPROVED");
    expect(payments.get(m.id, stuck.id)?.attemptState).toBe("NOT_SENT");
    expect(payments.activeForPromise(m.id, p.id)).toBeNull();
    expect(fake.count("create_payment")).toBe(0);
    // The buyer can now pay with a fresh attempt.
    const next = await startPayment(m, p.id);
    expect(next.reused).toBe(false);
    expect(next.payment.attemptState).toBe("PENDING");
    expect(fake.count("create_payment")).toBe(1);
  });

  it("never sent: a repeated Pay click recovers it and creates exactly one new payment", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    const stuck = stuckCreating(m, p, { ageMs: 120_000, sent: false });
    const r = await startPayment(m, p.id);
    expect(r.reused).toBe(false);
    expect(r.payment.id).not.toBe(stuck.id);
    expect(fake.count("create_payment")).toBe(1);
  });

  it("sent long ago: converted to OUTCOME_UNKNOWN and reconciled, never re-sent", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    stuckCreating(m, p, { ageMs: 200_000, sent: true });
    const r1 = await refreshPayment(m, p.id);
    expect(r1.payment?.attemptState).toBe("OUTCOME_UNKNOWN");
    expect(r1.payment?.activeLock).toBe(p.id);
    expect(hasEvent(m, p.id, "reconcile_not_found")).toBe(true);
    expect(fake.count("get_payments")).toBe(1);
    expect(fake.count("create_payment")).toBe(0);
  });

  it("sent long ago and the payment exists: reconciliation adopts it", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    const stuck = stuckCreating(m, p, { ageMs: 200_000, sent: true });
    const created = fake.injectPayment({
      amount: { value: (p.amountMinor / 100).toFixed(2), currency: p.currency },
      description: paymentDescription(m, p),
      created_at: new Date(Date.parse(stuck.sentAt!) + 1000).toISOString(),
    });
    const r = await refreshPayment(m, p.id);
    expect(r.payment?.attemptState).toBe("PENDING");
    expect(r.payment?.externalPaymentId).toBe(created.id);
    expect(fake.count("create_payment")).toBe(0);
  });

  it("a fresh CREATING attempt is left alone and staff cannot resolve it yet", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    stuckCreating(m, p, { ageMs: 1000, sent: true });
    const r = await refreshPayment(m, p.id);
    expect(r.payment?.attemptState).toBe("CREATING");
    expect(r.promise.status).toBe("PAYMENT_PENDING");
    await expectApiError(staffResolvePayment(m, p.id, { type: "confirm_not_created" }), "INVALID_STATE", 409);
    expect(fake.calls).toHaveLength(0);
  });

  it("staff confirm_not_created on a stale never-sent CREATING attempt releases it", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    stuckCreating(m, p, { ageMs: 120_000, sent: false });
    const r = await staffResolvePayment(m, p.id, { type: "confirm_not_created" });
    expect(r.promise.status).toBe("APPROVED");
    expect(r.payment?.attemptState).toBe("NOT_SENT");
    expect(payments.activeForPromise(m.id, p.id)).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* #5: adopt verifies the payment before any link is stored             */
/* ------------------------------------------------------------------ */

describe("#5 adopt checks get_payment before exposing a confirmation link", () => {
  it("adopting the create-path mismatched payment keeps MISMATCH and never shows a link", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    fake.failNext("create_payment", "wrong_amount");
    const { payment } = await startPayment(m, p.id);
    // Make the stored provider amount really differ (the fake only lied in the create response).
    fake.payments.get(payment.externalPaymentId!)!.amount.value = ((p.amountMinor + 20_000) / 100).toFixed(2);
    await expectApiError(staffResolvePayment(m, p.id, { type: "adopt", externalPaymentId: payment.externalPaymentId! }), "PAYMENT_MISMATCH", 409);
    const after = payments.activeForPromise(m.id, p.id)!;
    expect(after.attemptState).toBe("MISMATCH");
    expect(after.confirmationUrl).toBeNull();
    expect(promises.get(m.id, p.id)!.status).toBe("AWAITING_HUMAN");
    expect(fake.count("get_payment")).toBe(1);
  });

  it("OUTCOME_UNKNOWN + adopt of a payment with the right code but wrong amount → MISMATCH, no link", async () => {
    shortTimeout();
    const m = merchant();
    const p = await approvedPromise(m);
    fake.failNext("create_payment", "hang");
    await startPayment(m, p.id);
    const wrong = fake.injectPayment({ amount: { value: ((p.amountMinor + 20_000) / 100).toFixed(2), currency: p.currency }, description: paymentDescription(m, p) });
    await expectApiError(staffResolvePayment(m, p.id, { type: "adopt", externalPaymentId: wrong.id }), "PAYMENT_MISMATCH", 409);
    const after = payments.activeForPromise(m.id, p.id)!;
    expect(after.attemptState).toBe("MISMATCH");
    expect(after.externalPaymentId).toBe(wrong.id);
    expect(after.confirmationUrl).toBeNull();
    expect(promises.get(m.id, p.id)!.status).toBe("AWAITING_HUMAN");
  });

  it("adopting a payment of another order (no Promise code) is refused and changes nothing", async () => {
    shortTimeout();
    const m = merchant();
    const p = await approvedPromise(m);
    fake.failNext("create_payment", "hang");
    await startPayment(m, p.id);
    const foreign = fake.injectPayment({ amount: { value: (p.amountMinor / 100).toFixed(2), currency: p.currency }, description: "PR-OTHER Чужой заказ" });
    await expectApiError(staffResolvePayment(m, p.id, { type: "adopt", externalPaymentId: foreign.id }), "FOREIGN_PAYMENT", 409);
    const after = payments.activeForPromise(m.id, p.id)!;
    expect(after.attemptState).toBe("OUTCOME_UNKNOWN");
    expect(after.externalPaymentId).toBeNull();
    expect(after.confirmationUrl).toBeNull();
  });

  it("adopting an id unknown to the provider → 502, nothing stored", async () => {
    shortTimeout();
    const m = merchant();
    const p = await approvedPromise(m);
    fake.failNext("create_payment", "hang");
    await startPayment(m, p.id);
    await expectApiError(staffResolvePayment(m, p.id, { type: "adopt", externalPaymentId: "pay_does_not_exist" }), "MCP_STATUS_UNAVAILABLE", 502);
    const after = payments.activeForPromise(m.id, p.id)!;
    expect(after.attemptState).toBe("OUTCOME_UNKNOWN");
    expect(after.externalPaymentId).toBeNull();
  });

  it("adopting a matching payment → PENDING with its link (verified by get_payment first)", async () => {
    shortTimeout();
    const m = merchant();
    const p = await approvedPromise(m);
    fake.failNext("create_payment", "hang");
    await startPayment(m, p.id);
    const real = fake.injectPayment({ amount: { value: (p.amountMinor / 100).toFixed(2), currency: p.currency }, description: paymentDescription(m, p) });
    const r = await staffResolvePayment(m, p.id, { type: "adopt", externalPaymentId: real.id });
    expect(r.payment?.attemptState).toBe("PENDING");
    expect(r.payment?.externalPaymentId).toBe(real.id);
    expect(r.payment?.confirmationUrl).toBe(real.confirmation.confirmation_url);
    expect(r.promise.status).toBe("PAYMENT_PENDING");
    expect(fake.count("get_payment")).toBeGreaterThanOrEqual(1);
    expect(fake.count("create_payment")).toBe(1);
  });

  it("adopting a payment id already linked to another attempt is refused", async () => {
    shortTimeout();
    const m = merchant();
    const other = await approvedPromise(m);
    const { payment: otherPayment } = await startPayment(m, other.id);
    const p = await approvedPromise(m);
    fake.failNext("create_payment", "hang");
    await startPayment(m, p.id);
    await expectApiError(staffResolvePayment(m, p.id, { type: "adopt", externalPaymentId: otherPayment.externalPaymentId! }), "PAYMENT_ID_TAKEN", 409);
    expect(payments.activeForPromise(m.id, p.id)?.externalPaymentId).toBeNull();
  });

  it("a pending payment whose amount no longer matches hides the link and goes to staff", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    const { payment } = await startPayment(m, p.id);
    expect(payment.confirmationUrl).toBeTruthy();
    fake.failNext("get_payment", "wrong_amount");
    const r = await refreshPayment(m, p.id, { force: true });
    expect(r.payment?.attemptState).toBe("MISMATCH");
    expect(r.payment?.confirmationUrl).toBeNull();
    expect(r.payment?.activeLock).toBe(p.id);
    expect(r.promise.status).toBe("AWAITING_HUMAN");
  });
});

/* ------------------------------------------------------------------ */
/* #6: isError from a mutating tool is not "definitely not created"     */
/* ------------------------------------------------------------------ */

type ToolHandler = () => CallToolResult | Promise<CallToolResult>;

/** Minimal MCP server with custom tool behaviour (the shared fake only rejects with invalid_request). */
function customServerFactory(handlers: Record<string, ToolHandler>, created: { count: number }): TransportFactory {
  return () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = new McpServer({ name: "custom-yookassa", version: "0.0.1" });
    for (const [name, handler] of Object.entries(handlers)) {
      server.registerTool(name, { description: name, inputSchema: z.looseObject({}) }, async () => {
        if (name === "create_payment") created.count += 1;
        return handler();
      });
    }
    void server.connect(serverTransport);
    return clientTransport;
  };
}

/** Low-level server whose tools/call answers with a JSON-RPC error (not an isError result). */
function jsonRpcErrorFactory(code: number): TransportFactory {
  return () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = new Server({ name: "rpc-error", version: "0.0.1" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
    server.setRequestHandler(CallToolRequestSchema, async () => {
      throw new McpError(code, "boom");
    });
    void server.connect(serverTransport);
    return clientTransport;
  };
}

const CFG: McpConnectionConfig = { url: "http://mcp.test/x", token: "t", timeoutMs: 2000 };
const errorResult = (payload: unknown): CallToolResult => ({ isError: true, content: [{ type: "text", text: JSON.stringify(payload) }] });

async function kindOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "OK";
  } catch (e) {
    expect(e).toBeInstanceOf(McpCallError);
    return (e as McpCallError).kind;
  }
}

describe("#6 isError classification for mutating tools", () => {
  it("isDefinitiveRejection recognises validation errors only", () => {
    expect(isDefinitiveRejection({ type: "error", code: "invalid_request", description: "Receipt is required" })).toBe(true);
    expect(isDefinitiveRejection({ status: 400, message: "bad" })).toBe(true);
    expect(isDefinitiveRejection("Некорректное значение amount")).toBe(true);
    expect(isDefinitiveRejection("Не передан обязательный параметр receipt")).toBe(true);
    expect(isDefinitiveRejection({ type: "error", code: "internal", description: "upstream timeout" })).toBe(false);
    expect(isDefinitiveRejection({ _unparsedText: "Request failed with status code 500" })).toBe(false);
    expect(isDefinitiveRejection(null)).toBe(false);
  });

  it("callTool: mutating isError without validation marker → OUTCOME_UNKNOWN; read tool → TOOL_ERROR", async () => {
    const created = { count: 0 };
    setTransportFactoryForTests(
      customServerFactory(
        {
          create_payment: () => errorResult({ type: "error", code: "internal", description: "YooKassa HTTP 500" }),
          get_payment: () => errorResult({ type: "error", code: "internal", description: "YooKassa HTTP 500" }),
          create_refund: () => errorResult({ type: "error", code: "invalid_request", description: "amount required" }),
        },
        created,
      ),
    );
    expect(await kindOf(callTool(CFG, "create_payment", {}, true))).toBe("OUTCOME_UNKNOWN");
    expect(await kindOf(callTool(CFG, "get_payment", {}, false))).toBe("TOOL_ERROR");
    expect(await kindOf(callTool(CFG, "create_refund", {}, true))).toBe("TOOL_ERROR");
  });

  it("callTool: JSON-RPC internal error on a mutating tool → OUTCOME_UNKNOWN; invalid params → TOOL_ERROR", async () => {
    setTransportFactoryForTests(jsonRpcErrorFactory(ErrorCode.InternalError));
    expect(await kindOf(callTool(CFG, "create_payment", {}, true))).toBe("OUTCOME_UNKNOWN");
    expect(await kindOf(callTool(CFG, "get_payment", {}, false))).toBe("TOOL_ERROR");
    setTransportFactoryForTests(jsonRpcErrorFactory(ErrorCode.InvalidParams));
    expect(await kindOf(callTool(CFG, "create_payment", {}, true))).toBe("TOOL_ERROR");
  });

  it("startPayment: create_payment isError 'internal' → OUTCOME_UNKNOWN, lock kept, no second create_payment", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    const created = { count: 0 };
    setTransportFactoryForTests(
      customServerFactory(
        {
          create_payment: () => errorResult({ type: "error", code: "internal", description: "upstream timeout" }),
          get_payment: () => errorResult({ type: "error", code: "not_found", description: "not found" }),
          get_payments: () => ({ content: [{ type: "text", text: JSON.stringify({ type: "list", items: [], next_cursor: null }) }] }),
        },
        created,
      ),
    );
    const r = await startPayment(m, p.id);
    expect(r.payment.attemptState).toBe("OUTCOME_UNKNOWN");
    expect(r.payment.activeLock).toBe(p.id);
    expect(r.promise.status).toBe("PAYMENT_PENDING");
    const again = await startPayment(m, p.id);
    expect(again.reused).toBe(true);
    expect(created.count).toBe(1);
  });

  it("startPayment: create_payment invalid_request → REJECTED, lock released (unchanged behaviour)", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    fake.failNext("create_payment", "is_error");
    await expectApiError(startPayment(m, p.id), "MCP_TOOL_ERROR", 502);
    const [attempt] = payments.listByPromise(m.id, p.id);
    expect(attempt.attemptState).toBe("REJECTED");
    expect(attempt.activeLock).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* #19: reconciliation ignores payments of other attempts               */
/* ------------------------------------------------------------------ */

describe("#19 reconciliation never adopts an earlier attempt's payment", () => {
  it("earlier canceled payment with the same description is not adopted", async () => {
    shortTimeout();
    const m = merchant();
    const p = await approvedPromise(m);
    const first = await startPayment(m, p.id);
    fake.setPaymentStatus(first.payment.externalPaymentId!, "canceled");
    await refreshPayment(m, p.id, { force: true });
    expect(promises.get(m.id, p.id)!.status).toBe("APPROVED");

    fake.failNext("create_payment", "hang");
    const second = await startPayment(m, p.id);
    expect(second.payment.attemptState).toBe("OUTCOME_UNKNOWN");
    expect(await reconcileUnknown(m, p.id)).toBe("NOT_FOUND");
    const active = payments.activeForPromise(m.id, p.id)!;
    expect(active.id).toBe(second.payment.id);
    expect(active.attemptState).toBe("OUTCOME_UNKNOWN");
    expect(active.externalPaymentId).toBeNull();
  });

  it("the new attempt's own payment is adopted, not reported as ambiguous", async () => {
    shortTimeout();
    const m = merchant();
    const p = await approvedPromise(m);
    const first = await startPayment(m, p.id);
    fake.setPaymentStatus(first.payment.externalPaymentId!, "canceled");
    await refreshPayment(m, p.id, { force: true });

    fake.failNext("create_payment", "hang_after_create");
    await startPayment(m, p.id);
    fake.revealHidden();
    const y = [...fake.payments.values()].find((x) => x.id !== first.payment.externalPaymentId)!;
    expect(await reconcileUnknown(m, p.id)).toBe("ADOPTED");
    expect(payments.activeForPromise(m.id, p.id)?.externalPaymentId).toBe(y.id);
  });

  it("a matching payment created well before the attempt was sent is ignored", async () => {
    shortTimeout();
    const m = merchant();
    const p = await approvedPromise(m);
    fake.failNext("create_payment", "hang");
    const r = await startPayment(m, p.id);
    // Same code and amount, but created 90 s before the request left the app (outside the 30 s skew).
    fake.injectPayment({
      amount: { value: (p.amountMinor / 100).toFixed(2), currency: p.currency },
      description: paymentDescription(m, p),
      created_at: new Date(Date.parse(r.payment.sentAt!) - 90_000).toISOString(),
    });
    expect(await reconcileUnknown(m, p.id)).toBe("NOT_FOUND");
    const gte = fake.callsOf("get_payments").at(-1)!.args.created_at_gte as string;
    expect(Date.parse(gte)).toBeGreaterThan(Date.parse(r.payment.sentAt!) - 60_000);
  });
});
