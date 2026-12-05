import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { approvedPromise, installFake, merchant, promiseFromChat, resetWorld } from "../fixtures/flow";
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
import { BUYER_COOKIE } from "@/lib/server/context";
import { env, resetEnvCache } from "@/lib/server/env";
import { integrations, merchants, promises, sessions, type PromiseRecord } from "@/lib/server/repo";
import { refreshPayment, startPayment } from "@/lib/server/payment-service";
import { cachedCapabilities, promiseView } from "@/lib/server/views";
import { POST as demoOrderPOST } from "@/app/api/promises/[id]/demo-order/route";
import { GET as statusGET } from "@/app/api/payments/[id]/status/route";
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

type DemoCtx = Parameters<typeof demoOrderPOST>[1];
type StatusCtx = Parameters<typeof statusGET>[1];
const params = <T>(id: string) => ({ params: Promise.resolve({ id }) }) as unknown as T;

function asBuyer(p: PromiseRecord) {
  jar.set(BUYER_COOKIE, sessions.get(p.sessionId)!.anonKey);
}

async function postDemo(id: string) {
  const res = await demoOrderPOST(new Request("http://app.test", { method: "POST" }), params<DemoCtx>(id));
  return { status: res.status, body: (await res.json()) as { error?: { code?: string }; code?: string } };
}

function errCode(body: { error?: { code?: string }; code?: string }) {
  return body.error?.code ?? body.code;
}

/** APPROVED Promise whose only payment attempt was canceled at the provider, then the MCP token was removed. */
async function approvedWithCanceledAttempt() {
  const m = merchant();
  const p = await approvedPromise(m);
  const started = await startPayment(m, p.id);
  fake.setPaymentStatus(started.payment.externalPaymentId!, "canceled");
  await refreshPayment(m, p.id, { force: true });
  expect(promises.get(m.id, p.id)!.status).toBe("APPROVED");
  integrations.setSecret(m.id, null, null);
  return { m, p: promises.get(m.id, p.id)! };
}

describe("issue 7: demo-order button hidden when a payment attempt exists", () => {
  it("view: no live MCP and no attempt → available; same tenant with an attempt → hidden", async () => {
    const m = merchant();
    const clean = await approvedPromise(m);
    integrations.setSecret(m.id, null, null);
    expect(promiseView(m, clean, false).merchant.demoOrdersWithoutPayment).toBe(true);

    resetWorld(fake);
    const { m: m2, p } = await approvedWithCanceledAttempt();
    const view = promiseView(m2, p, false);
    expect(view.payments.length).toBeGreaterThan(0);
    expect(view.merchant.demoOrdersWithoutPayment).toBe(false);
  });

  it("route: refuses with 409 PAYMENT_EXISTS and leaves the Promise untouched", async () => {
    const { m, p } = await approvedWithCanceledAttempt();
    asBuyer(p);
    const r = await postDemo(p.id);
    expect(r.status).toBe(409);
    expect(errCode(r.body)).toBe("PAYMENT_EXISTS");
    expect(promises.get(m.id, p.id)!.paymentMode).not.toBe("DEMO_NO_PAYMENT");
  });
});

describe("needsOtherFiles 4: demo-order route refuses locally before any tools/list", () => {
  it("feature flag off → 403 DISABLED, no discovery", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    merchants.updateConfig(m.id, { ...m.config, features: { ...m.config.features, demoOrdersWithoutPayment: false } });
    asBuyer(p);
    const before = fake.listToolsCount;
    const r = await postDemo(p.id);
    expect(r.status).toBe(403);
    expect(errCode(r.body)).toBe("DISABLED");
    expect(fake.listToolsCount).toBe(before);
  });

  it("Promise not APPROVED → 409 NOT_APPROVED, no discovery", async () => {
    const m = merchant();
    const { promise } = await promiseFromChat(m);
    expect(promise.status).not.toBe("APPROVED");
    asBuyer(promise);
    const before = fake.listToolsCount;
    const r = await postDemo(promise.id);
    expect(r.status).toBe(409);
    expect(errCode(r.body)).toBe("NOT_APPROVED");
    expect(fake.listToolsCount).toBe(before);
    expect(promises.get(m.id, promise.id)!.status).toBe(promise.status);
  });
});

describe("needsOtherFiles 5: payment status route returns fresh capabilities", () => {
  it("right after a reset the status poll reports live checkout and hides the demo button", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    expect(cachedCapabilities(m.id).liveCheckout).toBe(false);
    asBuyer(p);
    const res = await statusGET(new Request(`http://app.test/api/payments/${p.id}/status`), params<StatusCtx>(p.id));
    expect(res.status).toBe(200);
    const view = (await res.json()) as { capabilities: { liveCheckout: boolean }; merchant: { demoOrdersWithoutPayment: boolean } };
    expect(view.capabilities.liveCheckout).toBe(true);
    expect(view.merchant.demoOrdersWithoutPayment).toBe(false);
  });
});

describe("needsOtherFiles 2+3: TRUSTED_PROXY_HOPS comes from the env() schema", () => {
  const CODE = "round3-access-code";
  afterEach(() => {
    delete process.env.TRUSTED_PROXY_HOPS;
    delete process.env.MERCHANT_ACCESS_CODE;
    resetEnvCache();
  });

  const login = (code: string, xff: string) =>
    loginPOST(
      new Request("http://app.test/api/merchant/login", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": xff },
        body: JSON.stringify({ code }),
      }),
    );

  it("defaults to 0 (unset or empty) and rejects invalid values", () => {
    resetEnvCache();
    expect(env().TRUSTED_PROXY_HOPS).toBe(0);
    process.env.TRUSTED_PROXY_HOPS = "  ";
    resetEnvCache();
    expect(env().TRUSTED_PROXY_HOPS).toBe(0);
    process.env.TRUSTED_PROXY_HOPS = "2";
    resetEnvCache();
    expect(env().TRUSTED_PROXY_HOPS).toBe(2);
    for (const bad of ["-1", "1.5", "abc"]) {
      process.env.TRUSTED_PROXY_HOPS = bad;
      resetEnvCache();
      expect(() => env()).toThrow();
    }
  });

  it("the login limiter keys on the proxy-appended address when TRUSTED_PROXY_HOPS=1", async () => {
    process.env.MERCHANT_ACCESS_CODE = CODE;
    process.env.TRUSTED_PROXY_HOPS = "1";
    resetEnvCache();
    for (let i = 0; i < 10; i++) expect((await login(`wrong-${i}`, `10.0.0.${i}, 6.6.6.6`)).status).toBe(401);
    expect((await login(CODE, "6.6.6.6")).status).toBe(429);
    expect((await login(CODE, "7.7.7.7")).status).toBe(200);
  });
});
