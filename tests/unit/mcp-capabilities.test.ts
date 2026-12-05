import { describe, expect, it } from "vitest";
import { capabilitiesFromIntegration } from "@/lib/server/mcp/yookassa";
import type { McpIntegration } from "@/lib/server/repo";

function integration(tools: string[]): McpIntegration {
  return {
    id: "i1",
    merchantId: "m1",
    secretRef: "env:YOOKASSA_MCP_TOKEN",
    gatewayId: null,
    connectionStatus: "HEALTHY",
    tools: tools.map((name) => ({ name, description: null, inputSchema: null })),
    lastCheckedAt: null,
    lastError: null,
  };
}

describe("MCP capabilities come only from tools/list", () => {
  it("live hackathon names (get_payments / get_refunds) enable listing", () => {
    const c = capabilitiesFromIntegration(integration(["create_payment", "get_payment", "get_payments", "get_refunds", "create_refund"]), true, null);
    expect(c.liveCheckout).toBe(true);
    expect(c.canListPayments).toBe(true);
    expect(c.canReadRefunds).toBe(true);
    expect(c.canCreateRefund).toBe(true);
  });

  it("legacy names (get_payments_list / get_refunds_list) are accepted too", () => {
    const c = capabilitiesFromIntegration(integration(["create_payment", "get_payment", "get_payments_list", "get_refunds_list"]), true, null);
    expect(c.canListPayments).toBe(true);
    expect(c.canReadRefunds).toBe(true);
    expect(c.canCreateRefund).toBe(false);
  });

  it("no create_payment → no live checkout, even when configured", () => {
    const c = capabilitiesFromIntegration(integration(["get_payment", "get_payments"]), true, null);
    expect(c.liveCheckout).toBe(false);
  });

  it("not configured → nothing is available", () => {
    const c = capabilitiesFromIntegration(integration(["create_payment", "get_payment"]), false, "нет токена");
    expect(c.liveCheckout).toBe(false);
    expect(c.canListPayments).toBe(false);
  });
});
