import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { approvedPromise, installFake, merchant, resetWorld } from "../fixtures/flow";
import type { FakeYooKassaMcp } from "../fixtures/fake-yookassa-mcp";
import { callTool, discoverTools, McpCallError, setTransportFactoryForTests, type McpConnectionConfig, type TransportFactory } from "@/lib/server/mcp/client";
import { resetEnvCache } from "@/lib/server/env";
import { closeDb, db, tx } from "@/lib/server/db";
import { paymentDescription, reconcileUnknown, refreshPayment, startPayment, staffResolvePayment } from "@/lib/server/payment-service";
import { integrations, payments, promises, timeline, type Merchant, type PromiseRecord } from "@/lib/server/repo";
import type { PaymentObject } from "@/lib/server/mcp/yookassa";
import { ApiError } from "@/lib/server/context";

/** Optional replacement for get_payments (to simulate paging past the page limit). */
const listOverride = vi.hoisted(() => ({
  fn: null as null | ((filters: { cursor?: string }) => Promise<{ items: PaymentObject[]; next_cursor?: string | null }>),
  calls: 0,
}));

vi.mock("@/lib/server/mcp/yookassa", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/lib/server/mcp/yookassa")>();
  return {
    ...orig,
    mcpListPayments: (merchantId: string, filters: Parameters<typeof orig.mcpListPayments>[1]) => {
      if (!listOverride.fn) return orig.mcpListPayments(merchantId, filters);
      listOverride.calls += 1;
      return listOverride.fn(filters);
    },
  };
});

let fake: FakeYooKassaMcp;

beforeAll(() => {
  fake = installFake();
});
afterAll(() => setTransportFactoryForTests(null));
beforeEach(() => {
  listOverride.fn = null;
  listOverride.calls = 0;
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

function events(m: Merchant, promiseId: string, type: string) {
  return timeline.forPromise(m.id, promiseId).filter((e) => e.eventType === type);
}

/** OUTCOME_UNKNOWN attempt. `created`: the payment exists at the provider but is hidden from get_payments for now. */
async function unknownAttempt(m: Merchant, created = false): Promise<PromiseRecord> {
  shortTimeout();
  const p = await approvedPromise(m);
  fake.failNext("create_payment", created ? "hang_after_create" : "hang");
  const r = await startPayment(m, p.id);
  expect(r.payment.attemptState).toBe("OUTCOME_UNKNOWN");
  return p;
}

function expectLocked(m: Merchant, p: PromiseRecord) {
  const a = payments.activeForPromise(m.id, p.id);
  expect(a?.attemptState).toBe("OUTCOME_UNKNOWN");
  expect(a?.activeLock).toBe(p.id);
  expect(promises.get(m.id, p.id)!.status).toBe("PAYMENT_PENDING");
}

/** Runs `hook` right before the first tools/call of `tool` leaves the client (i.e. inside the caller's await). */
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

/** The fake runs `tool` (so YooKassa acts), but the client receives a JSON-RPC error instead of its answer. */
function rpcErrorInsteadOfAnswer(tool: string, code: number, message: string): TransportFactory {
  const base = fake.factory();
  return (cfg) => {
    const t = base(cfg);
    let targetId: unknown;
    let handler: Transport["onmessage"];
    Object.defineProperty(t, "onmessage", {
      configurable: true,
      get: () =>
        handler &&
        ((msg: JSONRPCMessage, extra?: unknown) => {
          const id = (msg as { id?: unknown }).id;
          const replaced = targetId !== undefined && id === targetId ? ({ jsonrpc: "2.0", id, error: { code, message } } as JSONRPCMessage) : msg;
          (handler as (m: JSONRPCMessage, e?: unknown) => void)(replaced, extra);
        }),
      set: (h) => {
        handler = h;
      },
    });
    const send = t.send.bind(t);
    t.send = async (msg, opts) => {
      const m = msg as { method?: string; id?: unknown; params?: { name?: string } };
      if (m.method === "tools/call" && m.params?.name === tool) targetId = m.id;
      return send(msg, opts);
    };
    return t;
  };
}

/* ------------------------------------------------------------------ */
/* #1: AUTH only from a transport 401/403, never from a JSON-RPC message */
/* ------------------------------------------------------------------ */

const CFG: McpConnectionConfig = { url: "http://mcp.test/x", token: "t", timeoutMs: 2000 };

function rpcErrorServer(code: number, message: string): TransportFactory {
  return () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = new Server({ name: "rpc-error", version: "0.0.1" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
    server.setRequestHandler(CallToolRequestSchema, async () => {
      throw new McpError(code, message);
    });
    void server.connect(serverTransport);
    return clientTransport;
  };
}

/** A transport whose tools/call request fails with `error` (initialize / tools/list still work). */
function failingCallTransport(error: () => Error): TransportFactory {
  return (cfg) => {
    const t = rpcErrorServer(ErrorCode.InternalError, "unused")(cfg);
    const send = t.send.bind(t);
    t.send = async (msg, opts) => {
      if ((msg as { method?: string }).method === "tools/call") throw error();
      return send(msg, opts);
    };
    return t;
  };
}

describe("round3 #1: a JSON-RPC error that mentions 401/403 is not AUTH", () => {
  it("McpError -32603 with '403.00 RUB' → OUTCOME_UNKNOWN for create_*, TOOL_ERROR for reads", async () => {
    setTransportFactoryForTests(rpcErrorServer(ErrorCode.InternalError, "Не удалось создать возврат на 403.00 RUB"));
    expect(await kindOf(callTool(CFG, "create_refund", {}, true))).toBe("OUTCOME_UNKNOWN");
    expect(await kindOf(callTool(CFG, "get_payments", {}, false))).toBe("TOOL_ERROR");
    setTransportFactoryForTests(rpcErrorServer(ErrorCode.InternalError, "Unauthorized operation on amount 401.50"));
    expect(await kindOf(callTool(CFG, "create_payment", {}, true))).toBe("OUTCOME_UNKNOWN");
    // A "request rejected" code stays a definitive TOOL_ERROR, whatever its text says.
    setTransportFactoryForTests(rpcErrorServer(ErrorCode.InvalidParams, "Input validation error: forbidden field"));
    expect(await kindOf(callTool(CFG, "create_payment", {}, true))).toBe("TOOL_ERROR");
  });

  it("transport 401/403 and UnauthorizedError are AUTH; another transport error mentioning 403 is not", async () => {
    setTransportFactoryForTests(failingCallTransport(() => new StreamableHTTPError(401, "Error POSTing to endpoint: Unauthorized")));
    expect(await kindOf(callTool(CFG, "create_payment", {}, true))).toBe("AUTH");
    setTransportFactoryForTests(failingCallTransport(() => new StreamableHTTPError(403, "Forbidden")));
    expect(await kindOf(callTool(CFG, "create_payment", {}, true))).toBe("AUTH");
    setTransportFactoryForTests(
      failingCallTransport(() => Object.assign(new Error("token rejected"), { name: "UnauthorizedError" })),
    );
    expect(await kindOf(callTool(CFG, "create_payment", {}, true))).toBe("AUTH");
    setTransportFactoryForTests(failingCallTransport(() => new Error("socket hang up after 403 ms")));
    expect(await kindOf(callTool(CFG, "create_payment", {}, true))).toBe("OUTCOME_UNKNOWN");
  });

  it("connect / tools/list keep the message heuristics (nothing has run yet)", async () => {
    setTransportFactoryForTests(() => {
      throw new Error("HTTP 401 Unauthorized");
    });
    expect(await kindOf(discoverTools(CFG))).toBe("AUTH");
  });

  it("startPayment: '-32603 … 403.00 RUB' after YooKassa created the payment keeps the lock and never re-sends", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    setTransportFactoryForTests(rpcErrorInsteadOfAnswer("create_payment", ErrorCode.InternalError, `Не удалось обработать платёж на 403.00 RUB`));
    const r = await startPayment(m, p.id);
    // The lost answer was reconciled to the payment that really exists; nothing was released.
    expect(r.payment.attemptState).toBe("PENDING");
    expect(r.payment.externalPaymentId).toBe([...fake.payments.values()][0].id);
    expect(r.payment.activeLock).toBe(p.id);
    expect(events(m, p.id, "payment_failed")).toHaveLength(0);
    expect(integrations.getMcp(m.id)?.connectionStatus).not.toBe("REAUTH_REQUIRED");
    setTransportFactoryForTests(fake.factory());
    expect((await startPayment(m, p.id)).reused).toBe(true);
    expect(fake.count("create_payment")).toBe(1);
  });
});

/* ------------------------------------------------------------------ */
/* #2: confirm_not_created asks get_payments again                      */
/* ------------------------------------------------------------------ */

describe("round3 #2: payment confirm_not_created re-checks the provider", () => {
  it("the payment appeared in get_payments after reconciliation → 409 PAYMENT_EXISTS, lock kept", async () => {
    const m = merchant();
    const p = await unknownAttempt(m, true);
    expect(events(m, p.id, "reconcile_not_found")).toHaveLength(1);
    fake.revealHidden();
    const created = [...fake.payments.values()][0];
    const err = await expectApiError(staffResolvePayment(m, p.id, { type: "confirm_not_created" }), "PAYMENT_EXISTS", 409);
    expect(err.message).toContain(created.id);
    expectLocked(m, p);
    expect(fake.count("create_payment")).toBe(1);
    // The way out is adopt, verified by get_payment.
    const adopted = await staffResolvePayment(m, p.id, { type: "adopt", externalPaymentId: created.id });
    expect(adopted.payment?.externalPaymentId).toBe(created.id);
  });

  it("a payment with the Promise code but other terms also blocks it", async () => {
    const m = merchant();
    const p = await unknownAttempt(m);
    fake.injectPayment({ amount: { value: "1.00", currency: p.currency }, description: paymentDescription(m, p) });
    await expectApiError(staffResolvePayment(m, p.id, { type: "confirm_not_created" }), "PAYMENT_EXISTS", 409);
    expectLocked(m, p);
  });

  it("MCP unreachable → 503 MCP_UNAVAILABLE, lock kept; works again once MCP is back", async () => {
    const m = merchant();
    const p = await unknownAttempt(m);
    integrations.recordDiscovery(m.id, "ERROR", null, "сеть недоступна");
    setTransportFactoryForTests(() => {
      throw new Error("connect ECONNREFUSED");
    });
    await expectApiError(staffResolvePayment(m, p.id, { type: "confirm_not_created" }), "MCP_UNAVAILABLE", 503);
    expectLocked(m, p);

    setTransportFactoryForTests(fake.factory());
    const r = await staffResolvePayment(m, p.id, { type: "confirm_not_created" });
    expect(r.promise.status).toBe("APPROVED");
    expect(r.payment?.activeLock).toBeNull();
  });

  it("get_payments listed but failing → 503 MCP_UNAVAILABLE", async () => {
    const m = merchant();
    const p = await unknownAttempt(m);
    fake.failNext("get_payments", "is_error");
    await expectApiError(staffResolvePayment(m, p.id, { type: "confirm_not_created" }), "MCP_UNAVAILABLE", 503);
    expectLocked(m, p);
  });

  it("no token configured → 503, not a release on the staff member's word", async () => {
    const m = merchant();
    const p = await unknownAttempt(m);
    const token = process.env.YOOKASSA_MCP_TOKEN;
    delete process.env.YOOKASSA_MCP_TOKEN;
    resetEnvCache();
    try {
      await expectApiError(staffResolvePayment(m, p.id, { type: "confirm_not_created" }), "MCP_UNAVAILABLE", 503);
    } finally {
      process.env.YOOKASSA_MCP_TOKEN = token;
      resetEnvCache();
    }
    expectLocked(m, p);
  });

  it("a successful tools/list confirmed get_payments is absent → staff may close it by hand", async () => {
    resetWorld(fake, { tools: ["create_payment", "get_payment"] });
    const m = merchant();
    const p = await unknownAttempt(m);
    const r = await staffResolvePayment(m, p.id, { type: "confirm_not_created" });
    expect(r.promise.status).toBe("APPROVED");
    expect(r.payment?.attemptState).toBe("NOT_SENT");
    expect(fake.count("get_payments")).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* #3: get_payments paging                                              */
/* ------------------------------------------------------------------ */

function providerPayment(m: Merchant, p: PromiseRecord, id: string, amountValue = (p.amountMinor / 100).toFixed(2)): PaymentObject {
  return {
    id,
    status: "pending",
    amount: { value: amountValue, currency: p.currency },
    description: paymentDescription(m, p),
    created_at: new Date().toISOString(),
    confirmation_url: `https://yoomoney.example/checkout/${id}`,
  } as PaymentObject;
}

function filler(n: number): PaymentObject[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `other_${i}_${crypto.randomBytes(3).toString("hex")}`,
    status: "succeeded",
    amount: { value: "10.00", currency: "RUB" },
    description: "PRM-OTHER чужой заказ",
    created_at: new Date().toISOString(),
    confirmation_url: null,
  })) as PaymentObject[];
}

describe("round3 #3: reconciliation follows next_cursor and never reports a truncated list as not found", () => {
  it("a match on page 3 is adopted", async () => {
    const m = merchant();
    const p = await unknownAttempt(m);
    const pages: Record<string, { items: PaymentObject[]; next_cursor: string | null }> = {
      start: { items: filler(100), next_cursor: "c2" },
      c2: { items: filler(100), next_cursor: "c3" },
      c3: { items: [providerPayment(m, p, "pay_page3_0001")], next_cursor: null },
    };
    listOverride.fn = async (f) => pages[f.cursor ?? "start"];
    expect(await reconcileUnknown(m, p.id)).toBe("ADOPTED");
    expect(listOverride.calls).toBe(3);
    expect(payments.activeForPromise(m.id, p.id)?.externalPaymentId).toBe("pay_page3_0001");
  });

  it("endless pages → INCOMPLETE (not NOT_FOUND), an event, and confirm_not_created refused", async () => {
    const m = merchant();
    const p = await unknownAttempt(m);
    listOverride.fn = async (f) => ({ items: filler(100), next_cursor: `c${Number((f.cursor ?? "c0").slice(1)) + 1}` });
    expect(await reconcileUnknown(m, p.id)).toBe("INCOMPLETE");
    expect(listOverride.calls).toBe(10);
    expect(events(m, p.id, "reconcile_incomplete")).toHaveLength(1);
    await expectApiError(staffResolvePayment(m, p.id, { type: "confirm_not_created" }), "RECONCILE_INCOMPLETE", 409);
    expectLocked(m, p);
  });

  it("truncated list with one match on an early page: not adopted blindly, but blocks confirm_not_created", async () => {
    const m = merchant();
    const p = await unknownAttempt(m);
    listOverride.fn = async (f) => ({
      items: f.cursor ? filler(100) : [providerPayment(m, p, "pay_early_0001"), ...filler(99)],
      next_cursor: `c${Number((f.cursor ?? "c0").slice(1)) + 1}`,
    });
    expect(await reconcileUnknown(m, p.id)).toBe("INCOMPLETE");
    expectLocked(m, p);
    const err = await expectApiError(staffResolvePayment(m, p.id, { type: "confirm_not_created" }), "PAYMENT_EXISTS", 409);
    expect(err.message).toContain("pay_early_0001");
  });
});

/* ------------------------------------------------------------------ */
/* #5: a late create_payment answer never overwrites a resolved attempt */
/* ------------------------------------------------------------------ */

describe("round3 #5: startPayment writes only while the attempt is still in flight", () => {
  it("success answer after staff confirm_not_created: attempt and Promise untouched, event names the payment", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    setTransportFactoryForTests(
      hookBefore("create_payment", () => {
        const a = payments.activeForPromise(m.id, p.id)!;
        tx(() => {
          payments.update(m.id, a.id, { attemptState: "NOT_SENT", releaseLock: true, error: "Сотрудник подтвердил: платёж в ЮKassa не создан" });
          promises.update(m.id, p.id, "PAYMENT_PENDING", { status: "APPROVED" });
        });
      }),
    );
    const r = await startPayment(m, p.id);
    const created = [...fake.payments.values()][0];
    expect(r.payment.attemptState).toBe("NOT_SENT");
    expect(r.payment.externalPaymentId).toBeNull();
    expect(r.payment.confirmationUrl).toBeNull();
    expect(r.promise.status).toBe("APPROVED");
    const late = events(m, p.id, "payment_answer_after_resolution");
    expect(late).toHaveLength(1);
    expect(late[0].title).toContain(created.id);
    expect(events(m, p.id, "payment_created")).toHaveLength(0);
  });

  it("refusal answer after stale recovery made the attempt OUTCOME_UNKNOWN: lock kept, no throw", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    fake.failNext("create_payment", "is_error");
    setTransportFactoryForTests(
      hookBefore("create_payment", () => {
        const a = payments.activeForPromise(m.id, p.id)!;
        payments.update(m.id, a.id, { attemptState: "OUTCOME_UNKNOWN", error: "Ответ create_payment не получен" });
      }),
    );
    const r = await startPayment(m, p.id);
    expect(r.payment.attemptState).toBe("OUTCOME_UNKNOWN");
    expect(r.payment.activeLock).toBe(p.id);
    expect(r.promise.status).toBe("PAYMENT_PENDING");
    expect(events(m, p.id, "payment_answer_after_resolution")).toHaveLength(1);
    expect(events(m, p.id, "payment_failed")).toHaveLength(0);
  });
});

/* ------------------------------------------------------------------ */
/* #6: buyer status checks do not hammer get_payments or the timeline  */
/* ------------------------------------------------------------------ */

describe("round3 #6: reconciliation on status checks is throttled and deduplicated", () => {
  it("repeated forced checks run get_payments at most once per interval and log one not-found event", async () => {
    const m = merchant();
    const p = await unknownAttempt(m);
    expect(fake.count("get_payments")).toBe(1);
    for (let i = 0; i < 5; i++) await refreshPayment(m, p.id, { force: true });
    expect(fake.count("get_payments")).toBe(2);
    // After the interval the check runs again, but the unchanged outcome is not logged twice.
    const a = payments.activeForPromise(m.id, p.id)!;
    db().prepare("UPDATE payments SET last_checked_at = ? WHERE id = ?").run(new Date(Date.now() - 11_000).toISOString(), a.id);
    await refreshPayment(m, p.id, { force: true });
    expect(fake.count("get_payments")).toBe(3);
    expect(events(m, p.id, "reconcile_not_found")).toHaveLength(1);
    expectLocked(m, p);
  });

  it("get_payments missing: one reconcile_unavailable event, not one per click", async () => {
    resetWorld(fake, { tools: ["create_payment", "get_payment"] });
    const m = merchant();
    const p = await unknownAttempt(m);
    for (let i = 0; i < 3; i++) {
      db().prepare("UPDATE payments SET last_checked_at = NULL WHERE promise_id = ?").run(p.id);
      await refreshPayment(m, p.id, { force: true });
    }
    expect(events(m, p.id, "reconcile_unavailable")).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------ */
/* needsOtherFiles 6: UNIQUE provider payment id                       */
/* ------------------------------------------------------------------ */

describe("round3: partial UNIQUE index on payments.external_payment_id", () => {
  it("exists and rejects a second attempt with the same provider id", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    const first = await startPayment(m, p.id);
    const row = db().prepare("SELECT sql FROM sqlite_master WHERE name = 'idx_payments_external_id'").get() as { sql: string } | undefined;
    expect(row?.sql).toMatch(/WHERE external_payment_id IS NOT NULL/i);
    const other = await approvedPromise(m);
    const reserved = payments.insertReserved({ merchantId: m.id, promiseId: other.id, amountMinor: other.amountMinor, currency: other.currency, description: "x" });
    expect(() => payments.update(m.id, reserved.id, { externalPaymentId: first.payment.externalPaymentId })).toThrow(/UNIQUE constraint failed/);
  });

  it("an existing database that already holds duplicates still opens (index skipped with a warning)", () => {
    const file = path.join(os.tmpdir(), `promise-os-round3-dup-${crypto.randomBytes(6).toString("hex")}.db`);
    const raw = new DatabaseSync(file);
    raw.exec("CREATE TABLE payments (id TEXT PRIMARY KEY, promise_id TEXT, external_payment_id TEXT)");
    raw.exec("INSERT INTO payments VALUES ('a', 'p1', 'pay_dup'), ('b', 'p2', 'pay_dup')");
    raw.close();
    const mainPath = process.env.DB_PATH;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    closeDb();
    process.env.DB_PATH = file;
    resetEnvCache();
    try {
      expect(() => db()).not.toThrow();
      expect(db().prepare("SELECT name FROM sqlite_master WHERE name = 'idx_payments_external_id'").get()).toBeUndefined();
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      closeDb();
      process.env.DB_PATH = mainPath;
      resetEnvCache();
      for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(file + suffix, { force: true });
    }
    expect(db().prepare("SELECT name FROM sqlite_master WHERE name = 'idx_payments_external_id'").get()).toBeDefined();
  });
});
