import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CONTACT, approvedPromise, installFake, merchant, promiseFromChat, resetWorld } from "../fixtures/flow";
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
import { ApiError, BUYER_COOKIE } from "@/lib/server/context";
import { resetEnvCache } from "@/lib/server/env";
import { integrations, sessions } from "@/lib/server/repo";
import { assertDemoOrderAllowed, freshCapabilities, promiseView } from "@/lib/server/views";
import { POST as loginPOST } from "@/app/api/merchant/login/route";
import { POST as approvePOST } from "@/app/api/promises/[id]/approve/route";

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

async function errorCode(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof ApiError) return e.code;
    throw e;
  }
  return "NO_ERROR";
}

describe("login limiter (round 2)", () => {
  const CODE = "correct-horse-battery";
  const realNow = Date.now.bind(Date);
  let offset = 0;

  beforeAll(() => {
    process.env.MERCHANT_ACCESS_CODE = CODE;
    resetEnvCache();
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
  });
  afterAll(() => {
    delete process.env.MERCHANT_ACCESS_CODE;
    resetEnvCache();
    vi.restoreAllMocks();
  });
  beforeEach(() => {
    // Every test starts past the previous test's 60-second window.
    offset += 120_000;
  });
  afterEach(() => {
    delete process.env.TRUSTED_PROXY_HOPS;
    resetEnvCache();
  });

  const login = (code: string, xff?: string) =>
    loginPOST(
      new Request("http://app.test/api/merchant/login", {
        method: "POST",
        headers: { "content-type": "application/json", ...(xff ? { "x-forwarded-for": xff } : {}) },
        body: JSON.stringify({ code }),
      }),
    );

  it("30 concurrent wrong codes: at most 10 are checked (401), the rest get 429", async () => {
    const res = await Promise.all(Array.from({ length: 30 }, (_, i) => login(`wrong-${i}`, `1.2.3.${i}`)));
    const statuses = res.map((r) => r.status);
    expect(statuses.filter((s) => s === 401)).toHaveLength(10);
    expect(statuses.filter((s) => s === 429)).toHaveLength(20);
  });

  it("without TRUSTED_PROXY_HOPS all clients share one bucket (spoofed X-Forwarded-For does not help)", async () => {
    for (let i = 0; i < 10; i++) expect((await login(`wrong-${i}`, `5.5.5.${i}`)).status).toBe(401);
    expect((await login(CODE, "7.7.7.7")).status).toBe(429);
  });

  it("with TRUSTED_PROXY_HOPS=1 one client's failures do not lock other staff out", async () => {
    process.env.TRUSTED_PROXY_HOPS = "1";
    resetEnvCache();
    // Attacker rotates the spoofable left part; the proxy-appended rightmost hop stays the same.
    for (let i = 0; i < 10; i++) expect((await login(`wrong-${i}`, `10.0.0.${i}, 6.6.6.6`)).status).toBe(401);
    expect((await login("wrong-x", "99.99.99.99, 6.6.6.6")).status).toBe(429);
    expect((await login(CODE, "6.6.6.6")).status).toBe(429);
    // Real staff behind the same proxy, different address: still able to log in.
    expect((await login(CODE, "7.7.7.7")).status).toBe(200);
  });

  it("with TRUSTED_PROXY_HOPS=2 the second hop from the right is the client", async () => {
    process.env.TRUSTED_PROXY_HOPS = "2";
    resetEnvCache();
    for (let i = 0; i < 10; i++) expect((await login(`wrong-${i}`, `spoof-${i}, 6.6.6.6, 172.16.0.${i}`)).status).toBe(401);
    expect((await login(CODE, "6.6.6.6, 172.16.0.99")).status).toBe(429);
    expect((await login(CODE, "7.7.7.7, 172.16.0.1")).status).toBe(200);
  });

  it("global backstop: 100 failures from many clients in a minute block everyone", async () => {
    process.env.TRUSTED_PROXY_HOPS = "1";
    resetEnvCache();
    for (let ip = 0; ip < 10; ip++) {
      for (let i = 0; i < 10; i++) expect((await login(`wrong-${i}`, `8.8.${ip}.1`)).status).toBe(401);
    }
    expect((await login(CODE, "7.7.7.7")).status).toBe(429);
    offset += 61_000;
    expect((await login(CODE, "7.7.7.7")).status).toBe(200);
  });
});

describe("buyer discovery throttling and dedup (round 2)", () => {
  it("parallel buyer reads share one tools/list", async () => {
    const m = merchant();
    const all = await Promise.all(Array.from({ length: 5 }, () => freshCapabilities(m.id)));
    expect(all.every((c) => c.liveCheckout)).toBe(true);
    expect(fake.listToolsCount).toBe(1);
  });

  it("assertDemoOrderAllowed does not call MCP again within 30 s of a failed discovery", async () => {
    const m = merchant();
    setTransportFactoryForTests(() => {
      throw new Error("network down");
    });
    expect(await errorCode(() => assertDemoOrderAllowed(m.id))).toBe("MCP_UNAVAILABLE");
    setTransportFactoryForTests(fake.factory());
    expect(await errorCode(() => assertDemoOrderAllowed(m.id))).toBe("MCP_UNAVAILABLE");
    expect(fake.listToolsCount).toBe(0);
  });
});

describe("demo order availability (round 2)", () => {
  it("is refused outside APP_MODE=demo, and the view hides the button", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    integrations.setSecret(m.id, null, null);
    process.env.APP_MODE = "production";
    resetEnvCache();
    try {
      expect(await errorCode(() => assertDemoOrderAllowed(m.id))).toBe("DEMO_ONLY");
      expect(promiseView(m, p, false).merchant.demoOrdersWithoutPayment).toBe(false);
    } finally {
      process.env.APP_MODE = "demo";
      resetEnvCache();
    }
    expect(promiseView(m, p, false).merchant.demoOrdersWithoutPayment).toBe(true);
  });

  it("the view hides the demo-order button for a configured tenant whose MCP is failing (no dead button)", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    setTransportFactoryForTests(() => {
      throw new Error("network down");
    });
    const caps = await freshCapabilities(m.id);
    expect(caps.status).toBe("ERROR");
    expect(promiseView(m, p, false, caps).merchant.demoOrdersWithoutPayment).toBe(false);
  });
});

describe("approve route (round 2)", () => {
  it("returns fresh capabilities: live checkout is visible right after approval on a fresh reset", async () => {
    const m = merchant();
    const { promise } = await promiseFromChat(m);
    jar.set(BUYER_COOKIE, sessions.get(promise.sessionId)!.anonKey);
    const res = await approvePOST(
      new Request("http://app.test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ termsVersion: promise.termsVersion, termsHash: promise.termsHash, consent: true, contact: CONTACT }),
      }),
      { params: Promise.resolve({ id: promise.id }) } as unknown as Parameters<typeof approvePOST>[1],
    );
    expect(res.status).toBe(200);
    const view = (await res.json()) as { promise: { status: string }; capabilities: { liveCheckout: boolean }; merchant: { demoOrdersWithoutPayment: boolean } };
    expect(view.promise.status).toBe("APPROVED");
    expect(view.capabilities.liveCheckout).toBe(true);
    expect(view.merchant.demoOrdersWithoutPayment).toBe(false);
  });
});
