import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { installFake, merchant, paidPromise, resetWorld } from "../fixtures/flow";
import type { FakeYooKassaMcp } from "../fixtures/fake-yookassa-mcp";
import { setTransportFactoryForTests } from "@/lib/server/mcp/client";
import { refundableMinor, requestRefund, staffDecideRefund, staffResolveRefund } from "@/lib/server/refund-service";
import { integrations, refunds, timeline, type Merchant, type RefundRecord } from "@/lib/server/repo";
import { ApiError } from "@/lib/server/context";
import { resetEnvCache } from "@/lib/server/env";

// Lost create_refund responses are simulated with a hanging tool: keep the client timeout short.
process.env.MCP_CALL_TIMEOUT_MS = "1000";

/** Optional replacement for get_refunds (to simulate a list longer than the page limit). */
const listOverride = vi.hoisted(() => ({ fn: null as null | ((filters: { cursor?: string }) => Promise<unknown>) }));

vi.mock("@/lib/server/mcp/yookassa", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/lib/server/mcp/yookassa")>();
  return {
    ...orig,
    mcpListRefunds: (merchantId: string, promiseId: string | null, filters: { payment_id?: string; limit?: number; cursor?: string }) =>
      listOverride.fn ? listOverride.fn(filters) : orig.mcpListRefunds(merchantId, promiseId, filters),
  };
});

let fake: FakeYooKassaMcp;

beforeAll(() => {
  fake = installFake();
});
afterAll(() => setTransportFactoryForTests(null));
beforeEach(() => {
  listOverride.fn = null;
  setTransportFactoryForTests(fake.factory());
  resetWorld(fake);
});

async function apiError(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ApiError);
    return e as ApiError;
  }
  throw new Error("expected ApiError");
}

function externalPaymentId(): string {
  const payment = [...fake.payments.values()][0];
  if (!payment) throw new Error("no fake payment");
  return payment.id;
}

async function unknownRefund(): Promise<{ m: Merchant; promiseId: string; refund: RefundRecord }> {
  const m = merchant();
  const p = await paidPromise(m, fake);
  const r = requestRefund(m, p.id, 100_000, "частичный возврат", "Сотрудник");
  fake.failNext("create_refund", "hang");
  const refund = await staffDecideRefund(m, r.id, "approve");
  expect(refund.state).toBe("OUTCOME_UNKNOWN");
  return { m, promiseId: p.id, refund };
}

/** tools/list fails from now on (MCP briefly unreachable). */
function breakMcp(m: Merchant) {
  integrations.recordDiscovery(m.id, "ERROR", null, "сеть недоступна");
  setTransportFactoryForTests(() => {
    throw new Error("connect ECONNREFUSED");
  });
}

describe("round2: resolving a refund needs a working MCP discovery", () => {
  it("MCP unreachable → confirm_not_created / adopt / reconcile refused with MCP_UNAVAILABLE, lock kept", async () => {
    const { m, promiseId, refund } = await unknownRefund();
    breakMcp(m);
    for (const resolution of [{ type: "confirm_not_created" } as const, { type: "adopt", externalRefundId: "rf_unchecked_0001" } as const, { type: "reconcile" } as const]) {
      const err = await apiError(staffResolveRefund(m, refund.id, resolution));
      expect(err.code).toBe("MCP_UNAVAILABLE");
      expect(err.status).toBe(503);
    }
    expect(refunds.get(m.id, refund.id)).toMatchObject({ state: "OUTCOME_UNKNOWN", externalRefundId: null });
    expect(refunds.get(m.id, refund.id)!.activeLock).not.toBeNull();
    expect(refundableMinor(m, promiseId)).toMatchObject({ availableMinor: 0, inProgress: true });
  });

  it("after MCP is back, the provider check runs again: the lost refund is found instead of closed", async () => {
    const { m, refund } = await unknownRefund();
    breakMcp(m);
    expect((await apiError(staffResolveRefund(m, refund.id, { type: "confirm_not_created" }))).code).toBe("MCP_UNAVAILABLE");
    setTransportFactoryForTests(fake.factory());
    fake.injectRefund({ payment_id: externalPaymentId(), status: "succeeded", amount: { value: "1000.00", currency: "RUB" }, description: "создан" });
    expect((await apiError(staffResolveRefund(m, refund.id, { type: "confirm_not_created" }))).code).toBe("PROVIDER_REFUND_EXISTS");
    expect((await staffResolveRefund(m, refund.id, { type: "reconcile" })).outcome).toBe("ADOPTED");
  });

  it("get_refunds confirmed absent by a successful tools/list → staff may still close by hand", async () => {
    resetWorld(fake, { tools: ["create_payment", "get_payment", "get_payments", "create_refund", "get_receipts"] });
    const { m, refund } = await unknownRefund();
    const res = await staffResolveRefund(m, refund.id, { type: "confirm_not_created" });
    expect(res.outcome).toBe("CONFIRMED_NOT_CREATED");
  });
});

describe("round2: a truncated get_refunds list is not treated as complete", () => {
  function endlessList(items: unknown[] = []) {
    let pages = 0;
    listOverride.fn = async (filters) => {
      pages += 1;
      return { items: filters.cursor ? [] : items, next_cursor: `page-${pages}` };
    };
    return () => pages;
  }

  it("confirm_not_created and reconcile → RECONCILE_INCOMPLETE, state unchanged", async () => {
    const { m, refund } = await unknownRefund();
    const pages = endlessList();
    expect((await apiError(staffResolveRefund(m, refund.id, { type: "confirm_not_created" }))).code).toBe("RECONCILE_INCOMPLETE");
    expect((await apiError(staffResolveRefund(m, refund.id, { type: "reconcile" }))).code).toBe("RECONCILE_INCOMPLETE");
    expect((await apiError(staffResolveRefund(m, refund.id, { type: "adopt", externalRefundId: "rf_beyond_page_10" }))).code).toBe("RECONCILE_INCOMPLETE");
    expect(pages()).toBe(30);
    expect(refunds.get(m.id, refund.id)!.state).toBe("OUTCOME_UNKNOWN");
  });

  it("a match on an early page still blocks confirm_not_created and can be adopted by ID", async () => {
    const { m, refund } = await unknownRefund();
    const provider = { id: "rf_page1_000001", payment_id: externalPaymentId(), status: "succeeded", amount: { value: "1000.00", currency: "RUB" }, created_at: new Date().toISOString() };
    endlessList([provider]);
    expect((await apiError(staffResolveRefund(m, refund.id, { type: "confirm_not_created" }))).code).toBe("PROVIDER_REFUND_EXISTS");
    const adopted = await staffResolveRefund(m, refund.id, { type: "adopt", externalRefundId: provider.id });
    expect(adopted.refund).toMatchObject({ state: "SUCCEEDED", externalRefundId: provider.id, activeLock: null });
  });
});

describe("round2: create_refund failure after a concurrent resolve keeps an honest timeline", () => {
  it("lost response, row already moved by reconciliation → no state change, timeline says so", async () => {
    const m = merchant();
    const p = await paidPromise(m, fake);
    const r = requestRefund(m, p.id, 100_000, "x", "Сотрудник");
    fake.failNext("create_refund", "hang");
    const deciding = staffDecideRefund(m, r.id, "approve");
    // The claim is synchronous; simulate a stale-send resolve that closed the row meanwhile.
    expect(refunds.update(m.id, r.id, "APPROVED_SENDING", { state: "OUTCOME_UNKNOWN" })).toBe(true);
    expect(refunds.update(m.id, r.id, "OUTCOME_UNKNOWN", { state: "FAILED", releaseLock: true })).toBe(true);
    const after = await deciding;
    expect(after.state).toBe("FAILED");
    const titles = timeline.forPromise(m.id, p.id).map((e) => e.title);
    expect(titles.some((t) => t.includes("состояние запроса уже изменено сверкой"))).toBe(true);
    expect(titles.some((t) => t.startsWith("Ответ create_refund потерян"))).toBe(false);
  });

  it("provider error, row already moved → FAILED update skipped and reported", async () => {
    const m = merchant();
    const p = await paidPromise(m, fake);
    const r = requestRefund(m, p.id, 100_000, "x", "Сотрудник");
    fake.failNext("create_refund", "is_error");
    const deciding = staffDecideRefund(m, r.id, "approve");
    expect(refunds.update(m.id, r.id, "APPROVED_SENDING", { state: "OUTCOME_UNKNOWN" })).toBe(true);
    const after = await deciding;
    expect(after.state).toBe("OUTCOME_UNKNOWN");
    const titles = timeline.forPromise(m.id, p.id).map((e) => e.title);
    expect(titles.some((t) => t.includes("уже изменено сверкой"))).toBe(true);
    expect(titles.some((t) => t.startsWith("Возврат не создан ("))).toBe(false);
  });
});

describe("round3: refund confirm_not_created waits for a lost create_refund to settle", () => {
  it("TOO_EARLY right after the lost response; lock and OUTCOME_UNKNOWN kept", async () => {
    const { m, refund } = await unknownRefund();
    process.env.RECONCILE_SETTLE_MS = "600000";
    resetEnvCache();
    try {
      const e = await apiError(staffResolveRefund(m, refund.id, { type: "confirm_not_created" }));
      expect(e.code).toBe("TOO_EARLY");
      expect(e.status).toBe(409);
      expect(refunds.get(m.id, refund.id)).toMatchObject({ state: "OUTCOME_UNKNOWN", activeLock: refund.activeLock });
    } finally {
      process.env.RECONCILE_SETTLE_MS = "0";
      resetEnvCache();
    }
  });
});
