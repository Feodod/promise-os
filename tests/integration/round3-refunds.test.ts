import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolRequestSchema, ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { installFake, merchant, paidPromise, resetWorld } from "../fixtures/flow";
import type { FakeYooKassaMcp } from "../fixtures/fake-yookassa-mcp";
import { setTransportFactoryForTests } from "@/lib/server/mcp/client";
import { ensureDiscovery } from "@/lib/server/mcp/yookassa";
import { resetEnvCache } from "@/lib/server/env";
import { refundableMinor, requestRefund, staffDecideRefund } from "@/lib/server/refund-service";
import { agentActions, integrations, refunds, timeline, type Merchant } from "@/lib/server/repo";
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

async function apiError(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ApiError);
    return e as ApiError;
  }
  throw new Error("expected ApiError");
}

/** tools/list fails from now on (MCP briefly unreachable). */
function breakMcp(m: Merchant) {
  integrations.recordDiscovery(m.id, "ERROR", null, "сеть недоступна");
  setTransportFactoryForTests(() => {
    throw new Error("connect ECONNREFUSED");
  });
}

async function requested() {
  const m = merchant();
  const p = await paidPromise(m, fake);
  const r = requestRefund(m, p.id, 100_000, "частичный возврат", "Сотрудник");
  return { m, promiseId: p.id, refundId: r.id };
}

function refundAction(m: Merchant, promiseId: string, refundId: string) {
  return agentActions.forPromise(m.id, promiseId).find((a) => a.actionType === "refund" && (a.proposal as { refundId?: string }).refundId === refundId);
}

describe("round3: refund approve while MCP discovery is unhealthy", () => {
  it("MCP unreachable → 503 MCP_UNAVAILABLE, the request stays REQUESTED; approving again once MCP is back sends one create_refund", async () => {
    const { m, promiseId, refundId } = await requested();
    breakMcp(m);

    const err = await apiError(staffDecideRefund(m, refundId, "approve"));
    expect(err.status).toBe(503);
    expect(err.code).toBe("MCP_UNAVAILABLE");
    expect(refunds.get(m.id, refundId)).toMatchObject({ state: "REQUESTED", error: null });
    expect(refunds.get(m.id, refundId)!.activeLock).not.toBeNull();
    expect(refundAction(m, promiseId, refundId)?.status).toBe("AWAITING_HUMAN");
    const events = timeline.forPromise(m.id, promiseId).map((e) => e.eventType);
    expect(events).not.toContain("refund_approved");
    expect(events).not.toContain("refund_manual");
    expect(refundableMinor(m, promiseId).inProgress).toBe(true);

    setTransportFactoryForTests(fake.factory());
    const decided = await staffDecideRefund(m, refundId, "approve");
    expect(decided.state).not.toBe("MANUAL");
    expect(decided.externalRefundId).toBeTruthy();
    expect(fake.count("create_refund")).toBe(1);
  });

  it("token rejected (REAUTH_REQUIRED) → 503 MCP_UNAVAILABLE asking for a new token, no create_refund", async () => {
    const { m, refundId } = await requested();
    integrations.recordDiscovery(m.id, "REAUTH_REQUIRED", integrations.getMcp(m.id)!.tools, "401");

    const err = await apiError(staffDecideRefund(m, refundId, "approve"));
    expect(err.code).toBe("MCP_UNAVAILABLE");
    expect(err.message).toContain("токен");
    expect(refunds.get(m.id, refundId)!.state).toBe("REQUESTED");
    expect(fake.count("create_refund")).toBe(0);
  });

  it("a reject during the failing approve gets 409; afterwards the request is back to REQUESTED and can be rejected", async () => {
    const { m, refundId } = await requested();
    breakMcp(m);
    const approving = staffDecideRefund(m, refundId, "approve");
    expect((await apiError(staffDecideRefund(m, refundId, "reject"))).code).toBe("INVALID_STATE");
    expect((await apiError(approving)).code).toBe("MCP_UNAVAILABLE");
    expect(refunds.get(m.id, refundId)!.state).toBe("REQUESTED");
    expect((await staffDecideRefund(m, refundId, "reject")).state).toBe("REJECTED_BY_STAFF");
  });

  it("reject still works while MCP is down (it needs no discovery)", async () => {
    const { m, refundId } = await requested();
    breakMcp(m);
    expect((await staffDecideRefund(m, refundId, "reject")).state).toBe("REJECTED_BY_STAFF");
  });

  it("a successful tools/list without create_refund → MANUAL with the «не обнаружен» message", async () => {
    resetWorld(fake, { tools: ["create_payment", "get_payment", "get_payments", "get_receipts"] });
    const { m, refundId } = await requested();
    const decided = await staffDecideRefund(m, refundId, "approve");
    expect(decided).toMatchObject({ state: "MANUAL", activeLock: null });
    expect(decided.error).toContain("create_refund не обнаружен");
    expect(fake.count("create_refund")).toBe(0);
  });

  it("MCP not connected at all → MANUAL that says so (not «create_refund не обнаружен»)", async () => {
    const { m, refundId } = await requested();
    const saved = process.env.YOOKASSA_MCP_TOKEN;
    process.env.YOOKASSA_MCP_TOKEN = "";
    resetEnvCache();
    try {
      expect((await ensureDiscovery(m.id)).configured).toBe(false);
      const decided = await staffDecideRefund(m, refundId, "approve");
      expect(decided.state).toBe("MANUAL");
      expect(decided.error).toContain("не подключён");
      expect(decided.error).not.toContain("create_refund");
    } finally {
      process.env.YOOKASSA_MCP_TOKEN = saved;
      resetEnvCache();
    }
    expect(fake.count("create_refund")).toBe(0);
  });
});

describe("round3: a JSON-RPC error that only mentions 403 is not an AUTH refusal", () => {
  it("create_refund → -32603 «…403.00 RUB» → OUTCOME_UNKNOWN, lock kept, nothing refundable again", async () => {
    const { m, promiseId, refundId } = await requested();
    await ensureDiscovery(m.id); // cached tools/list, so only tools/call goes to the failing server below

    setTransportFactoryForTests(() => {
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      const server = new Server({ name: "failing-yookassa", version: "0.0.0" }, { capabilities: { tools: {} } });
      server.setRequestHandler(CallToolRequestSchema, () => {
        throw new McpError(ErrorCode.InternalError, "Не удалось создать возврат на 403.00 RUB");
      });
      void server.connect(serverSide);
      return clientSide;
    });

    const decided = await staffDecideRefund(m, refundId, "approve");
    expect(decided.state).toBe("OUTCOME_UNKNOWN");
    expect(decided.activeLock).not.toBeNull();
    expect(refundableMinor(m, promiseId)).toMatchObject({ inProgress: true, availableMinor: 0 });
    expect(integrations.getMcp(m.id)!.connectionStatus).not.toBe("REAUTH_REQUIRED");
  });
});
