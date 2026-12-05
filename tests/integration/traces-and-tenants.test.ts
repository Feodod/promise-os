import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { approvedPromise, installFake, merchant, newSession, paidPromise, resetWorld, BUYER_EMAIL, CONTACT } from "../fixtures/flow";
import type { FakeYooKassaMcp } from "../fixtures/fake-yookassa-mcp";
import { setTransportFactoryForTests } from "@/lib/server/mcp/client";
import { ensureDiscovery, mcpGetPayment, resolveConnection } from "@/lib/server/mcp/yookassa";
import { refreshPayment, startPayment } from "@/lib/server/payment-service";
import { approvePromise, createPromiseFromOffer } from "@/lib/server/promise-service";
import { requestRefund, staffDecideRefund } from "@/lib/server/refund-service";
import { handleBuyerMessage } from "@/lib/server/agent/assistant";
import { importCatalog } from "@/lib/server/catalog-import";
import { agentRuns, catalog, integrations, mcpTraces, payments, promises } from "@/lib/server/repo";
import { encryptSecret } from "@/lib/server/security";
import { ApiError } from "@/lib/server/context";

let fake: FakeYooKassaMcp;

beforeAll(() => {
  fake = installFake();
});
afterAll(() => setTransportFactoryForTests(null));
beforeEach(() => resetWorld(fake));

describe("I10: MCP traces never leak the token or the buyer's contact", () => {
  it("token and email are absent from traces even when the provider echoes them back", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    fake.failNext("create_payment", "echo_token");
    const { payment } = await startPayment(m, p.id);
    fake.setPaymentStatus(payment.externalPaymentId!, "succeeded");
    // Paid via refresh, then a refund with a receipt (also carries the email).
    await refreshPayment(m, p.id, { force: true });
    const r = requestRefund(m, p.id, 350_000, "передумал", "Покупатель");
    await staffDecideRefund(m, r.id, "approve");
    // And a failing call, whose error path is traced too.
    fake.failNext("get_payment", "is_error");
    await mcpGetPayment(m.id, p.id, payment.externalPaymentId!).catch(() => undefined);

    // The provider really received the email (needed for the receipt) ...
    expect(JSON.stringify(fake.callsOf("create_payment")[0].args)).toContain(BUYER_EMAIL);

    const traces = mcpTraces.recent(m.id, 500);
    expect(traces.length).toBeGreaterThanOrEqual(5);
    expect(traces.some((t) => t.operation === "tools/list")).toBe(true);
    expect(traces.some((t) => t.tool === "create_payment" && t.ok)).toBe(true);
    expect(traces.some((t) => !t.ok)).toBe(true);
    const dump = JSON.stringify(traces);
    // ... but traces only keep a masked form.
    expect(dump).not.toContain(BUYER_EMAIL);
    expect(dump).not.toContain("test-token");
    expect(dump).not.toMatch(/Bearer\s+(?!\[REDACTED\])/);
    expect(dump).toContain("bu***om");

    const createTrace = traces.find((t) => t.tool === "create_payment")!;
    const result = createTrace.result as { metadata?: { debug?: string; raw_token?: string } };
    expect(result.metadata?.debug).toBe("Authorization: Bearer [REDACTED]");
    expect(result.metadata?.raw_token).toBe("[REDACTED]");

    // Stored payment raw response is not a trace, but timeline/agent runs must not include the token either.
    expect(JSON.stringify(agentRuns.recent(m.id, 100))).not.toContain("test-token");
  });

  it("a tenant token stored encrypted (enc:v1) is used for the connection and never persisted in clear", async () => {
    const m = merchant();
    const tenantToken = "tenant-specific-token-123456";
    integrations.setSecret(m.id, encryptSecret(tenantToken), null);
    const conn = resolveConnection(m.id);
    expect(conn.ok).toBe(true);
    const p = await approvedPromise(m);
    await startPayment(m, p.id);
    expect(fake.connections.at(-1)?.token).toBe(tenantToken);
    const dump = JSON.stringify([mcpTraces.recent(m.id, 100), integrations.getMcp(m.id)]);
    expect(dump).not.toContain(tenantToken);
  });
});

describe("I11: second tenant (bakery-demo)", () => {
  it("has no MCP token → capabilities.liveCheckout = false, no MCP traffic", async () => {
    const bakery = merchant("bakery-demo");
    const caps = await ensureDiscovery(bakery.id);
    expect(caps.configured).toBe(false);
    expect(caps.liveCheckout).toBe(false);
    expect(caps.canCreateRefund).toBe(false);
    expect(caps.status).toBe("NOT_CONFIGURED");
    expect(fake.connections).toHaveLength(0);
    // The florist tenant is configured and live at the same time.
    const florist = await ensureDiscovery("florist-demo");
    expect(florist.configured).toBe(true);
    expect(florist.liveCheckout).toBe(true);
    expect(florist.tools.sort()).toEqual(["create_payment", "create_refund", "get_payment", "get_payments_list", "get_receipts", "get_refund", "get_refunds_list"]);
  });

  it("works with its own catalog and never offers florist items; checkout is unavailable", async () => {
    const bakery = merchant("bakery-demo");
    const sessionId = newSession(bakery);
    const turn = await handleBuyerMessage(bakery, sessionId, null, "Нужен торт до 3000 ₽ к 18:00 завтра на день рождения");
    expect(turn.kind).toBe("OFFERS");
    expect(turn.intent.category).toBe("Торты");
    const skus = turn.offers.map((o) => o.sku);
    expect(skus.length).toBeGreaterThan(0);
    for (const sku of skus) {
      expect(sku.startsWith("cake-")).toBe(true);
      expect(catalog.getBySku("florist-demo", sku)).toBeNull();
    }
    const promise = createPromiseFromOffer(bakery, sessionId, turn.conversationId, skus[0]);
    expect(promise.merchantId).toBe("bakery-demo");
    // Tenant isolation: the other tenant cannot see it.
    expect(promises.get("florist-demo", promise.id)).toBeNull();

    approvePromise(bakery, promise, { termsVersion: promise.termsVersion, termsHash: promise.termsHash, contact: CONTACT });
    let err: unknown;
    try {
      await startPayment(bakery, promise.id);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe("LIVE_CHECKOUT_UNAVAILABLE");
    expect(payments.listByPromise(bakery.id, promise.id)).toHaveLength(0);
    expect(fake.calls).toHaveLength(0);
  });

  it("bakery: nut allergy request excludes nut cakes and flags unverified allergens", async () => {
    const bakery = merchant("bakery-demo");
    const turn = await handleBuyerMessage(bakery, newSession(bakery), null, "Нужен торт без орехов к 18:00 завтра, у ребёнка аллергия на арахис");
    expect(turn.kind).toBe("OFFERS");
    const skus = turn.offers.map((o) => o.sku);
    expect(skus).not.toContain("cake-honey-nut");
    expect(turn.rejected.map((r) => r.sku)).toContain("cake-honey-nut");
    for (const o of turn.offers) expect(o.safetyNote).toBeTruthy();
    const chocolate = turn.offers.find((o) => o.sku === "cake-chocolate");
    if (chocolate) expect(chocolate.safetyNote).toMatch(/не подтвердил/);
  });

  it("a florist paid flow is not visible from the bakery tenant", async () => {
    const florist = merchant();
    const p = await paidPromise(florist, fake);
    expect(promises.get("bakery-demo", p.id)).toBeNull();
    expect(payments.listByPromise("bakery-demo", p.id)).toHaveLength(0);
    expect(mcpTraces.recent("bakery-demo")).toHaveLength(0);
  });

  it("catalog import (non-dry-run) writes only to the importing tenant", async () => {
    const bakery = merchant("bakery-demo");
    const csv = "sku;name;category;price;stock;description\ncake-berry;Торт «Ягодный»;Торты;2 500;3;Свежие ягоды\n";
    // "2 500" is not a number → invalid row; nothing written.
    const bad = importCatalog(bakery, "csv", csv, false);
    expect(bad.invalid).toBe(1);
    expect(catalog.getBySku(bakery.id, "cake-berry")).toBeNull();

    const good = importCatalog(bakery, "csv", csv.replace("2 500", "2500.50"), false);
    expect(good.created).toBe(1);
    expect(catalog.getBySku(bakery.id, "cake-berry")?.priceMinor).toBe(250_050);
    expect(catalog.getBySku("florist-demo", "cake-berry")).toBeNull();
    const again = importCatalog(bakery, "csv", csv.replace("2 500", "2600"), false);
    expect(again.updated).toBe(1);
    expect(catalog.getBySku(bakery.id, "cake-berry")?.priceMinor).toBe(260_000);
  });
});
