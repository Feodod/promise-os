import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { approvedPromise, installFake, merchant, resetWorld } from "../fixtures/flow";
import type { FakeYooKassaMcp } from "../fixtures/fake-yookassa-mcp";
import { callTool, isDefinitiveRejection, McpCallError, rejectionKind, setTransportFactoryForTests, type McpConnectionConfig, type TransportFactory } from "@/lib/server/mcp/client";
import { resetEnvCache } from "@/lib/server/env";
import { db } from "@/lib/server/db";
import { paymentDescription, reconcileUnknown, refreshPayment, startPayment, staffResolvePayment } from "@/lib/server/payment-service";
import { payments, promises, timeline, type Merchant, type PromiseRecord } from "@/lib/server/repo";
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

async function kindOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "OK";
  } catch (e) {
    expect(e).toBeInstanceOf(McpCallError);
    return (e as McpCallError).kind;
  }
}

/** Runs `hook` once, right before the first tools/call of `tool` leaves the client (i.e. inside the caller's await). */
function hookBefore(tool: string, hook: () => void): TransportFactory {
  const base = fake.factory();
  let pending: (() => void) | null = hook;
  return (cfg) => {
    const t = base(cfg);
    const send = t.send.bind(t);
    t.send = async (msg, opts) => {
      const m = msg as { method?: string; params?: { name?: string } };
      if (pending && m.method === "tools/call" && m.params?.name === tool) {
        const h = pending;
        pending = null;
        h();
      }
      return send(msg, opts);
    };
    return t;
  };
}

/** OUTCOME_UNKNOWN attempt (create_payment never answered, nothing created at the provider). */
async function unknownAttempt(m: Merchant): Promise<PromiseRecord> {
  shortTimeout();
  const p = await approvedPromise(m);
  fake.failNext("create_payment", "hang");
  const r = await startPayment(m, p.id);
  expect(r.payment.attemptState).toBe("OUTCOME_UNKNOWN");
  return p;
}

function injectMatching(m: Merchant, p: PromiseRecord) {
  return fake.injectPayment({ amount: { value: (p.amountMinor / 100).toFixed(2), currency: p.currency }, description: paymentDescription(m, p) });
}

/* ------------------------------------------------------------------ */
/* DEFINITIVE_REJECTION: errors raised after execution are never definitive */
/* ------------------------------------------------------------------ */

const CFG: McpConnectionConfig = { url: "http://mcp.test/x", token: "t", timeoutMs: 2000 };
const errorResult = (payload: unknown): CallToolResult => ({ isError: true, content: [{ type: "text", text: typeof payload === "string" ? payload : JSON.stringify(payload) }] });

/** Real McpServer: create_payment declares an output schema, so the SDK validates the output AFTER the handler ran. */
function sdkServerFactory(opts: { createOutput: () => CallToolResult; created: { count: number } }): TransportFactory {
  return () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = new McpServer({ name: "sdk-yookassa", version: "0.0.1" });
    server.registerTool(
      "create_payment",
      {
        description: "create_payment",
        inputSchema: { amount: z.object({ value: z.string(), currency: z.string() }), description: z.string().optional() },
        outputSchema: { id: z.string(), status: z.string() },
      },
      async () => {
        opts.created.count += 1;
        return opts.createOutput();
      },
    );
    server.registerTool("get_payment", { description: "get_payment", inputSchema: z.looseObject({}) }, async () => errorResult({ code: "not_found" }));
    server.registerTool("get_payments", { description: "get_payments", inputSchema: z.looseObject({}) }, async () => ({
      content: [{ type: "text", text: JSON.stringify({ type: "list", items: [], next_cursor: null }) }],
    }));
    void server.connect(serverTransport);
    return clientTransport;
  };
}

describe("round2 #6: classification of create_payment errors", () => {
  it("output validation / unparsable provider answer are not definitive; input validation and refusal codes are", () => {
    expect(isDefinitiveRejection("MCP error -32602: Output validation error: Invalid structured content for tool create_payment: invalid_type")).toBe(false);
    expect(isDefinitiveRejection("Некорректный ответ API ЮKassa")).toBe(false);
    expect(isDefinitiveRejection("validation failed")).toBe(false);
    expect(isDefinitiveRejection("MCP error -32602: Input validation error: Invalid arguments for tool create_payment")).toBe(true);
    expect(isDefinitiveRejection("MCP error -32602: Tool create_payment not found")).toBe(true);
    expect(isDefinitiveRejection({ type: "error", code: "invalid_request", description: "Receipt is required" })).toBe(true);
    expect(isDefinitiveRejection({ type: "error", code: "forbidden", description: "Shop is not allowed" })).toBe(true);
    expect(isDefinitiveRejection({ type: "error", code: "not_supported", description: "Payment method" })).toBe(true);
    expect(rejectionKind({ type: "error", code: "invalid_credentials", description: "Bad shop credentials" })).toBe("AUTH");
    expect(rejectionKind({ type: "error", code: "internal_server_error" })).toBeNull();
  });

  it("real SDK output validation error after create_payment ran → OUTCOME_UNKNOWN", async () => {
    const created = { count: 0 };
    setTransportFactoryForTests(sdkServerFactory({ created, createOutput: () => ({ content: [], structuredContent: { unexpected: true } }) }));
    const err = await callTool(CFG, "create_payment", { amount: { value: "1.00", currency: "RUB" } }, true).catch((e) => e);
    expect(err).toBeInstanceOf(McpCallError);
    expect((err as McpCallError).kind).toBe("OUTCOME_UNKNOWN");
    expect(JSON.stringify((err as McpCallError).providerPayload)).toMatch(/Output validation/);
    expect(created.count).toBe(1);
  });

  it("handler error 'Некорректный ответ API ЮKassa' → OUTCOME_UNKNOWN; SDK input validation (handler never ran) → TOOL_ERROR", async () => {
    const created = { count: 0 };
    setTransportFactoryForTests(sdkServerFactory({ created, createOutput: () => errorResult("Некорректный ответ API ЮKassa") }));
    expect(await kindOf(callTool(CFG, "create_payment", { amount: { value: "1.00", currency: "RUB" } }, true))).toBe("OUTCOME_UNKNOWN");
    expect(await kindOf(callTool(CFG, "create_payment", { amount: "oops" }, true))).toBe("TOOL_ERROR");
    expect(created.count).toBe(1);
  });

  it("invalid_credentials → AUTH, forbidden → TOOL_ERROR (nothing was executed)", async () => {
    const created = { count: 0 };
    let payload: unknown = { type: "error", code: "invalid_credentials", description: "Authentication failed" };
    setTransportFactoryForTests(sdkServerFactory({ created, createOutput: () => errorResult(payload) }));
    const args = { amount: { value: "1.00", currency: "RUB" } };
    expect(await kindOf(callTool(CFG, "create_payment", args, true))).toBe("AUTH");
    payload = { type: "error", code: "forbidden", description: "Not allowed" };
    expect(await kindOf(callTool(CFG, "create_payment", args, true))).toBe("TOOL_ERROR");
  });

  it("startPayment: output validation error → OUTCOME_UNKNOWN, lock kept, a second click never re-sends create_payment", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    const created = { count: 0 };
    setTransportFactoryForTests(sdkServerFactory({ created, createOutput: () => ({ content: [], structuredContent: { unexpected: true } }) }));
    const r = await startPayment(m, p.id);
    expect(r.payment.attemptState).toBe("OUTCOME_UNKNOWN");
    expect(r.payment.activeLock).toBe(p.id);
    expect(r.promise.status).toBe("PAYMENT_PENDING");
    const again = await startPayment(m, p.id);
    expect(again.reused).toBe(true);
    expect(created.count).toBe(1);
  });
});

/* ------------------------------------------------------------------ */
/* #15 MANUAL_REVIEW: known provider payments block confirm_not_created */
/* ------------------------------------------------------------------ */

describe("round2 #15: MANUAL_REVIEW keeps the lock while provider payments are known", () => {
  it("stores the candidate ids and refuses confirm_not_created; adopting a candidate resolves it", async () => {
    const m = merchant();
    const p = await unknownAttempt(m);
    const a = injectMatching(m, p);
    const b = injectMatching(m, p);
    expect(await reconcileUnknown(m, p.id)).toBe("AMBIGUOUS");

    const attempt = payments.activeForPromise(m.id, p.id)!;
    expect(attempt.attemptState).toBe("MANUAL_REVIEW");
    expect(attempt.error).toContain(a.id);
    expect(attempt.error).toContain(b.id);

    const err = await expectApiError(staffResolvePayment(m, p.id, { type: "confirm_not_created" }), "PAYMENT_EXISTS", 409);
    expect(err.message).toContain(a.id);
    expect(payments.activeForPromise(m.id, p.id)?.id).toBe(attempt.id);
    expect(promises.get(m.id, p.id)!.status).toBe("AWAITING_HUMAN");
    const again = await startPayment(m, p.id);
    expect(again.reused).toBe(true);
    expect(fake.count("create_payment")).toBe(1);

    const r = await staffResolvePayment(m, p.id, { type: "adopt", externalPaymentId: a.id });
    expect(r.payment?.attemptState).toBe("PENDING");
    expect(r.payment?.externalPaymentId).toBe(a.id);
    expect(r.promise.status).toBe("PAYMENT_PENDING");
  });

  it("OUTCOME_UNKNOWN with nothing found still allows confirm_not_created", async () => {
    const m = merchant();
    const p = await unknownAttempt(m);
    const r = await staffResolvePayment(m, p.id, { type: "confirm_not_created" });
    expect(r.promise.status).toBe("APPROVED");
    expect(r.payment?.activeLock).toBeNull();
  });

  it("confirm_not_created right after a lost response is refused (TOO_EARLY): YooKassa may still be processing it", async () => {
    const m = merchant();
    const p = await unknownAttempt(m);
    process.env.RECONCILE_SETTLE_MS = "600000";
    resetEnvCache();
    try {
      await expectApiError(staffResolvePayment(m, p.id, { type: "confirm_not_created" }), "TOO_EARLY", 409);
      const pay = payments.activeForPromise(m.id, p.id);
      expect(pay?.attemptState).toBe("OUTCOME_UNKNOWN");
      expect(pay?.activeLock).toBe(p.id);
    } finally {
      process.env.RECONCILE_SETTLE_MS = "0";
      resetEnvCache();
    }
  });
});

/* ------------------------------------------------------------------ */
/* cancel_mismatch releases the lock (no dead staff button)            */
/* ------------------------------------------------------------------ */

describe("round2: cancel_mismatch", () => {
  it("Promise CANCELLED, attempt MISMATCH without lock; no new create_payment and no pending staff decision", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    const { payment } = await startPayment(m, p.id);
    fake.setPaymentStatus(payment.externalPaymentId!, "succeeded");
    fake.failNext("get_payment", "wrong_amount");
    expect((await refreshPayment(m, p.id, { force: true })).payment?.attemptState).toBe("MISMATCH");

    const r = await staffResolvePayment(m, p.id, { type: "cancel_mismatch" });
    expect(r.promise.status).toBe("CANCELLED");
    expect(r.payment?.attemptState).toBe("MISMATCH");
    expect(r.payment?.activeLock).toBeNull();
    expect(r.payment?.externalPaymentId).toBe(payment.externalPaymentId);
    expect(payments.activeForPromise(m.id, p.id)).toBeNull();

    await expectApiError(startPayment(m, p.id), "NOT_APPROVED", 409);
    await expectApiError(staffResolvePayment(m, p.id, { type: "cancel_mismatch" }), "NOT_FOUND", 404);
    expect(fake.count("create_payment")).toBe(1);
    expect(timeline.forPromise(m.id, p.id).some((e) => e.eventType === "paid")).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* Races across the get_payment / get_payments await                   */
/* ------------------------------------------------------------------ */

describe("round2: writes after an MCP await re-check the attempt", () => {
  it("adopt: the attempt was reconciled to another payment during get_payment → 409, the reconciled payment is kept", async () => {
    const m = merchant();
    const p = await unknownAttempt(m);
    const x = injectMatching(m, p);
    const attempt = payments.activeForPromise(m.id, p.id)!;
    setTransportFactoryForTests(
      hookBefore("get_payment", () => {
        payments.update(m.id, attempt.id, { externalPaymentId: "pay-buyer-y", providerStatus: "pending", attemptState: "PENDING", confirmationUrl: "https://yoomoney.test/y" });
      }),
    );
    await expectApiError(staffResolvePayment(m, p.id, { type: "adopt", externalPaymentId: x.id }), "INVALID_STATE", 409);
    const after = payments.get(m.id, attempt.id)!;
    expect(after.externalPaymentId).toBe("pay-buyer-y");
    expect(after.confirmationUrl).toBe("https://yoomoney.test/y");
  });

  it("adopt: the same id was linked to another attempt during get_payment → 409 PAYMENT_ID_TAKEN", async () => {
    const m = merchant();
    const p1 = await unknownAttempt(m);
    const p2 = await unknownAttempt(m);
    const x = injectMatching(m, p1);
    const other = payments.activeForPromise(m.id, p2.id)!;
    setTransportFactoryForTests(hookBefore("get_payment", () => payments.update(m.id, other.id, { externalPaymentId: x.id })));
    await expectApiError(staffResolvePayment(m, p1.id, { type: "adopt", externalPaymentId: x.id }), "PAYMENT_ID_TAKEN", 409);
    expect(payments.activeForPromise(m.id, p1.id)?.externalPaymentId).toBeNull();
  });

  it("reconcile: staff resolved the attempt during get_payments → the found payment is not linked to the released attempt", async () => {
    const m = merchant();
    const p = await unknownAttempt(m);
    const x = injectMatching(m, p);
    const attempt = payments.activeForPromise(m.id, p.id)!;
    setTransportFactoryForTests(
      hookBefore("get_payments", () => {
        payments.update(m.id, attempt.id, { attemptState: "NOT_SENT", releaseLock: true });
        promises.update(m.id, p.id, "PAYMENT_PENDING", { status: "APPROVED" });
      }),
    );
    expect(await reconcileUnknown(m, p.id)).toBe("NOT_FOUND");
    const after = payments.get(m.id, attempt.id)!;
    expect(after.attemptState).toBe("NOT_SENT");
    expect(after.externalPaymentId).toBeNull();
    expect(timeline.forPromise(m.id, p.id).find((e) => e.eventType === "reconcile_skipped")?.title).toContain(x.id);
  });
});

/* ------------------------------------------------------------------ */
/* startPayment deadline guard                                         */
/* ------------------------------------------------------------------ */

describe("round2: startPayment refuses a deadline that can no longer be met", () => {
  it("deadline already passed → 409 DEADLINE_NOT_MET, no attempt, no create_payment", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    db().prepare("UPDATE promises SET deadline_at = ? WHERE id = ?").run(new Date(Date.now() - 60_000).toISOString(), p.id);
    await expectApiError(startPayment(m, p.id), "DEADLINE_NOT_MET", 409);
    expect(payments.listByPromise(m.id, p.id)).toHaveLength(0);
    expect(promises.get(m.id, p.id)!.status).toBe("APPROVED");
    expect(fake.count("create_payment")).toBe(0);
  });
});
