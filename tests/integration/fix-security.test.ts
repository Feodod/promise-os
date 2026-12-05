import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { approvedPromise, installFake, merchant, resetWorld } from "../fixtures/flow";
import type { FakeYooKassaMcp } from "../fixtures/fake-yookassa-mcp";

/** Route handlers read cookies via next/headers: back it with an in-memory jar. */
const jar = vi.hoisted(() => new Map<string, string>());
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
    set: (name: string, value: string) => {
      jar.set(name, value);
    },
    delete: (name: string) => {
      jar.delete(name);
    },
  }),
}));

import { setTransportFactoryForTests } from "@/lib/server/mcp/client";
import { BUYER_COOKIE, STAFF_COOKIE, ApiError } from "@/lib/server/context";
import { resetEnvCache } from "@/lib/server/env";
import { integrations, promises, sessions } from "@/lib/server/repo";
import { assertDemoOrderAllowed, cachedCapabilities, freshCapabilities } from "@/lib/server/views";
import { GET as tenantGET } from "@/app/api/tenant/route";
import { GET as promiseGET } from "@/app/api/promises/[id]/route";
import { POST as demoOrderPOST } from "@/app/api/promises/[id]/demo-order/route";
import { GET as overviewGET } from "@/app/api/merchant/overview/route";
import { POST as loginPOST } from "@/app/api/merchant/login/route";

let fake: FakeYooKassaMcp;

beforeAll(() => {
  fake = installFake();
});
afterAll(() => setTransportFactoryForTests(null));
beforeEach(() => {
  jar.clear();
  setTransportFactoryForTests(fake.factory());
  resetWorld(fake);
});

type PromiseCtx = Parameters<typeof promiseGET>[1];
type DemoCtx = Parameters<typeof demoOrderPOST>[1];
const params = <T>(id: string) => ({ params: Promise.resolve({ id }) }) as unknown as T;

async function buyerApproved() {
  const m = merchant();
  const p = await approvedPromise(m);
  jar.set(BUYER_COOKIE, sessions.get(p.sessionId)!.anonKey);
  return { m, p };
}

async function errorCode(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof ApiError) return e.code;
    throw e;
  }
  return "NO_ERROR";
}

describe("#10/#14: buyers see live checkout after seed/reset; demo order refused for a configured MCP", () => {
  it("after reset the cache says no live checkout, freshCapabilities runs tools/list once and fixes it", async () => {
    const m = merchant();
    expect(cachedCapabilities(m.id).configured).toBe(true);
    expect(cachedCapabilities(m.id).liveCheckout).toBe(false);
    const caps = await freshCapabilities(m.id);
    expect(caps.liveCheckout).toBe(true);
    expect(fake.listToolsCount).toBe(1);
    // 10-minute discovery cache: no second tools/list.
    await freshCapabilities(m.id);
    expect(fake.listToolsCount).toBe(1);
  });

  it("GET /api/tenant and GET /api/promises/[id] report liveCheckout right after reset", async () => {
    await buyerApproved();
    const tenant = (await (await tenantGET()).json()) as { current: { liveCheckout: boolean; paymentLabel: string } };
    expect(tenant.current.liveCheckout).toBe(true);
    expect(tenant.current.paymentLabel).toBe("LIVE MCP");

    resetWorld(fake);
    const again = await buyerApproved();
    const res = await promiseGET(new Request("http://app.test"), params<PromiseCtx>(again.p.id));
    expect(res.status).toBe(200);
    const view = (await res.json()) as { capabilities: { liveCheckout: boolean } };
    expect(view.capabilities.liveCheckout).toBe(true);
  });

  it("demo-order route refuses a configured tenant even with an empty discovery cache (fresh reset)", async () => {
    const { m, p } = await buyerApproved();
    expect(cachedCapabilities(m.id).liveCheckout).toBe(false);
    const res = await demoOrderPOST(new Request("http://app.test", { method: "POST" }), params<DemoCtx>(p.id));
    expect(res.status).toBe(409);
    const after = promises.get(m.id, p.id)!;
    expect(after.status).toBe("APPROVED");
    expect(after.paymentMode).not.toBe("DEMO_NO_PAYMENT");
  });

  it("demo order is refused while MCP is configured but discovery fails (ERROR), not opened up", async () => {
    const m = merchant();
    setTransportFactoryForTests(() => {
      throw new Error("network down");
    });
    expect(await errorCode(() => assertDemoOrderAllowed(m.id))).toBe("MCP_UNAVAILABLE");
    expect(integrations.getMcp(m.id)!.connectionStatus).toBe("ERROR");
  });

  it("demo order is allowed when discovery proves create_payment/get_payment are missing", async () => {
    resetWorld(fake, { tools: ["get_payments", "get_refunds"] });
    const m = merchant();
    const caps = await assertDemoOrderAllowed(m.id);
    expect(caps.status).toBe("MISSING_TOOLS");
    expect(caps.liveCheckout).toBe(false);
  });

  it("demo order is allowed for a tenant without a token and works end to end through the route", async () => {
    const { m, p } = await buyerApproved();
    integrations.setSecret(m.id, null, null);
    const before = fake.listToolsCount;
    const res = await demoOrderPOST(new Request("http://app.test", { method: "POST" }), params<DemoCtx>(p.id));
    expect(res.status).toBe(200);
    expect(fake.listToolsCount).toBe(before);
    const after = promises.get(m.id, p.id)!;
    expect(after.paymentMode).toBe("DEMO_NO_PAYMENT");
    expect(after.status).toBe("FULFILLMENT_MONITORING");
  });

  it("after a failed discovery, buyer reads retry tools/list at most every 30 s", async () => {
    const m = merchant();
    setTransportFactoryForTests(() => {
      throw new Error("network down");
    });
    expect((await freshCapabilities(m.id)).status).toBe("ERROR");
    setTransportFactoryForTests(fake.factory());
    const caps = await freshCapabilities(m.id);
    expect(caps.status).toBe("ERROR");
    expect(fake.listToolsCount).toBe(0);
  });
});

describe("#26: overview reports open staff access in demo mode", () => {
  it("demoOpenAccess is true without MERCHANT_ACCESS_CODE in APP_MODE=demo", async () => {
    const res = await overviewGET();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { demoOpenAccess: boolean };
    expect(body.demoOpenAccess).toBe(true);
  });
});

describe("#11: login brute-force limit cannot be bypassed via X-Forwarded-For", () => {
  const CODE = "correct-horse-battery";
  beforeAll(() => {
    process.env.MERCHANT_ACCESS_CODE = CODE;
    resetEnvCache();
  });
  afterAll(() => {
    delete process.env.MERCHANT_ACCESS_CODE;
    resetEnvCache();
  });

  const login = (code: string, xff: string) =>
    loginPOST(new Request("http://app.test/api/merchant/login", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": xff }, body: JSON.stringify({ code }) }));

  it("overview says access is not open once a code is configured", async () => {
    expect((await overviewGET()).status).toBe(401);
    expect((await login(CODE, "10.0.0.1")).status).toBe(200);
    expect(jar.has(STAFF_COOKIE)).toBe(true);
    const body = (await (await overviewGET()).json()) as { demoOpenAccess: boolean };
    expect(body.demoOpenAccess).toBe(false);
  });

  it("rotating X-Forwarded-For does not reset the counter: the 11th attempt is rate-limited", async () => {
    for (let i = 0; i < 10; i++) {
      expect((await login(`wrong-${i}`, `1.2.3.${i}`)).status).toBe(401);
    }
    expect((await login("wrong-x", "9.9.9.9")).status).toBe(429);
    // Even the right code waits out the window: no oracle while locked.
    expect((await login(CODE, "8.8.8.8")).status).toBe(429);
  });
});
