import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { approvedPromise, installFake, merchant, resetWorld } from "../fixtures/flow";
import type { FakeYooKassaMcp } from "../fixtures/fake-yookassa-mcp";
import { setTransportFactoryForTests } from "@/lib/server/mcp/client";
import { ensureDiscovery } from "@/lib/server/mcp/yookassa";
import { simulateDelayAndRecover, simulateDelivered, staffDecideRecovery, startDemoOrderWithoutPayment } from "@/lib/server/fulfillment";
import { buildTerms, rebuildIfChanged } from "@/lib/server/promise-service";
import { refreshPayment, startPayment } from "@/lib/server/payment-service";
import { agentActions, promises, timeline } from "@/lib/server/repo";
import { resetEnvCache } from "@/lib/server/env";
import { ApiError } from "@/lib/server/context";

let fake: FakeYooKassaMcp;

beforeAll(() => {
  fake = installFake();
});
afterAll(() => setTransportFactoryForTests(null));
beforeEach(() => resetWorld(fake));
afterEach(() => {
  vi.useRealTimers();
});

function setClock(iso: string) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(iso));
}

function minutesFrom(iso: string, minutes: number) {
  return new Date(Date.parse(iso) + minutes * 60_000).toISOString();
}

async function expectApiError(p: Promise<unknown> | (() => unknown), code: string): Promise<ApiError> {
  let err: unknown;
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ApiError);
  expect((err as ApiError).code).toBe(code);
  return err as ApiError;
}

function withEnv(patch: Record<string, string>, fn: () => void) {
  const saved = Object.fromEntries(Object.keys(patch).map((k) => [k, process.env[k]]));
  Object.assign(process.env, patch);
  resetEnvCache();
  try {
    fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetEnvCache();
  }
}

describe("recovery at the start of monitoring counts item preparation", () => {
  it("prep + express courier fits → express applied with ETA ≥ start + prep + 30 min, then FULFILLED", async () => {
    const m = merchant();
    const p = await approvedPromise(m); // bouquet-classic: 30 min prep
    const start = minutesFrom(p.deadlineAt!, -70);
    setClock(start);
    startDemoOrderWithoutPayment(m, p.id);
    const after = promises.get(m.id, p.id)!;
    expect(after.status).toBe("FULFILLMENT_MONITORING");
    expect(after.delivery.provider).toBe("Demo Express Courier");
    expect(Date.parse(after.delivery.etaIso)).toBeGreaterThanOrEqual(Date.parse(minutesFrom(start, 30 + 30)));
    expect(Date.parse(after.delivery.etaIso)).toBeLessThanOrEqual(Date.parse(after.deadlineAt!));
    const started = timeline.forPromise(m.id, p.id).find((e) => e.eventType === "fulfillment_started");
    expect(started?.metadata).toEqual({ readyAtIso: minutesFrom(start, 30) });
    expect(simulateDelivered(m, p.id).status).toBe("FULFILLED");
  });

  it("express option offered at the start never arrives before the order is ready", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    const start = minutesFrom(p.deadlineAt!, -40);
    setClock(start);
    startDemoOrderWithoutPayment(m, p.id);
    const [action] = agentActions.forPromise(m.id, p.id).filter((a) => a.actionType === "recovery");
    const express = (action.proposal as { options: { id: string; etaIso: string; verdict: { decision: string } }[] }).options.find((o) => o.id === "express-courier")!;
    expect(Date.parse(express.etaIso)).toBeGreaterThanOrEqual(Date.parse(minutesFrom(start, 60)));
    expect(express.verdict.decision).toBe("REJECT");
    expect(promises.get(m.id, p.id)!.rescueSpentMinor).toBe(0);
  });
});

describe("staff approval uses a fresh adapter ETA, not the one stored at proposal time", () => {
  async function escalatedOverBudget() {
    const m = merchant();
    const p = await approvedPromise(m);
    setClock(minutesFrom(p.deadlineAt!, -300));
    startDemoOrderWithoutPayment(m, p.id);
    const { action } = await simulateDelayAndRecover(m, p.id, { delayMinutesAfterDeadline: 30, altExtraCostMinor: 65_000 });
    expect(action?.status).toBe("AWAITING_HUMAN");
    const stored = (action!.proposal as { options: { id: string; etaIso: string }[] }).options.find((o) => o.id === "express-courier")!;
    expect(stored.etaIso).toBe(minutesFrom(p.deadlineAt!, -15));
    return { m, p, action: action! };
  }

  it("approved 25 min before the deadline: the courier booked now cannot make it → RECOVERY_STALE, nothing applied", async () => {
    const { m, p, action } = await escalatedOverBudget();
    // The stored ETA (deadline − 15 min) is still in the future, but a courier booked now needs 30 min.
    setClock(minutesFrom(p.deadlineAt!, -25));
    await expectApiError(() => staffDecideRecovery(m, action.id, "approve", null), "RECOVERY_STALE");
    const cur = promises.get(m.id, p.id)!;
    expect(cur.status).toBe("AWAITING_HUMAN");
    expect(cur.rescueSpentMinor).toBe(0);
    expect(agentActions.get(m.id, action.id)!.status).toBe("AWAITING_HUMAN");
  });

  it("approved in time: the fresh option is applied with the cost staff saw", async () => {
    const { m, p, action } = await escalatedOverBudget();
    setClock(minutesFrom(p.deadlineAt!, -50));
    const applied = staffDecideRecovery(m, action.id, "approve", null);
    expect(applied.status).toBe("FULFILLMENT_MONITORING");
    expect(applied.rescueSpentMinor).toBe(65_000);
    expect(applied.delivery.etaIso).toBe(minutesFrom(p.deadlineAt!, -15));
  });
});

describe("startDemoOrderWithoutPayment guards (defence in depth)", () => {
  it("refused outside demo mode", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    withEnv({ APP_MODE: "production" }, () => {
      expect(() => startDemoOrderWithoutPayment(m, p.id)).toThrowError(expect.objectContaining({ code: "DEMO_ONLY", status: 403 }));
    });
    expect(promises.get(m.id, p.id)!.status).toBe("APPROVED");
  });

  it("refused when the last discovery showed live checkout", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    expect((await ensureDiscovery(m.id)).liveCheckout).toBe(true);
    await expectApiError(() => startDemoOrderWithoutPayment(m, p.id), "LIVE_AVAILABLE");
    expect(promises.get(m.id, p.id)!.paymentMode).toBe("LIVE_MCP");
  });

  it("refused when a payment attempt already exists for the Promise (even after the token was removed)", async () => {
    const m = merchant();
    const p = await approvedPromise(m);
    const started = await startPayment(m, p.id);
    fake.setPaymentStatus(started.payment.externalPaymentId!, "canceled");
    await refreshPayment(m, p.id, { force: true });
    expect(promises.get(m.id, p.id)!.status).toBe("APPROVED");
    withEnv({ YOOKASSA_MCP_TOKEN: "" }, () => {
      expect(() => startDemoOrderWithoutPayment(m, p.id)).toThrowError(expect.objectContaining({ code: "PAYMENT_EXISTS" }));
    });
    expect(promises.get(m.id, p.id)!.status).toBe("APPROVED");
    expect(timeline.forPromise(m.id, p.id).some((e) => e.eventType === "demo_order")).toBe(false);
  });
});

describe("unrecognised buyer deadline is marked as not confirmed in the terms", () => {
  it("deadline text without a deadline → «срок не подтверждён» condition; rebuild keeps the same hash", async () => {
    const m = merchant();
    const { terms } = buildTerms(m, [{ sku: "bouquet-classic", quantity: 1 }], "standard", null, "к полуночи");
    expect(terms.conditions[0]).toContain("Срок «к полуночи» не подтверждён");
    expect(terms.conditions.some((c) => c.startsWith("Критичное условие"))).toBe(false);

    const withDeadline = buildTerms(m, [{ sku: "bouquet-classic", quantity: 1 }], "standard", minutesFrom(new Date().toISOString(), 24 * 60), "к 19:00 завтра");
    expect(withDeadline.terms.conditions.some((c) => c.includes("не подтверждён"))).toBe(false);

    const p = await approvedPromise(m);
    expect(rebuildIfChanged(m, p)).toBeNull();
  });
});
