import { describe, expect, it } from "vitest";
import { compareModes, computeRoi, sessionMetrics, summarize, type ExperimentEventLite } from "@/lib/domain/analytics";

const T0 = Date.parse("2026-12-05T10:00:00.000Z");
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();

describe("analytics: summarize", () => {
  it("empty → nulls", () => {
    expect(summarize([])).toEqual({ n: 0, median: null, mean: null });
  });
  it("odd / even medians and means, rounded to 0.1", () => {
    expect(summarize([3, 1, 2])).toEqual({ n: 3, median: 2, mean: 2 });
    expect(summarize([4, 1, 3, 2])).toEqual({ n: 4, median: 2.5, mean: 2.5 });
    expect(summarize([1, 1, 2])).toEqual({ n: 3, median: 1, mean: 1.3 });
  });
  it("ignores non-finite values", () => {
    expect(summarize([1, Number.NaN, Number.POSITIVE_INFINITY, 3])).toEqual({ n: 2, median: 2, mean: 2 });
  });
});

describe("analytics: sessionMetrics / compareModes", () => {
  const events: ExperimentEventLite[] = [
    // Baseline session: 3 actions, payment created at 120 s, paid at 180 s.
    { sessionId: "b1", mode: "BASELINE", eventName: "session_started", eventAt: at(0) },
    { sessionId: "b1", mode: "BASELINE", eventName: "user_action", eventAt: at(10) },
    { sessionId: "b1", mode: "BASELINE", eventName: "user_action", eventAt: at(40) },
    { sessionId: "b1", mode: "BASELINE", eventName: "offer_shown", eventAt: at(50) },
    { sessionId: "b1", mode: "BASELINE", eventName: "user_action", eventAt: at(100) },
    { sessionId: "b1", mode: "BASELINE", eventName: "payment_created", eventAt: at(120) },
    { sessionId: "b1", mode: "BASELINE", eventName: "user_action", eventAt: at(130) },
    { sessionId: "b1", mode: "BASELINE", eventName: "payment_succeeded", eventAt: at(180) },
    // Baseline session that never reaches payment.
    { sessionId: "b2", mode: "BASELINE", eventName: "session_started", eventAt: at(0) },
    { sessionId: "b2", mode: "BASELINE", eventName: "user_action", eventAt: at(5) },
    // AI session: clarification, then payment at 60 s; staff stepped in once. Events out of order on purpose.
    { sessionId: "a1", mode: "PROMISE_AI", eventName: "payment_created", eventAt: at(60) },
    { sessionId: "a1", mode: "PROMISE_AI", eventName: "session_started", eventAt: at(0) },
    { sessionId: "a1", mode: "PROMISE_AI", eventName: "user_action", eventAt: at(5) },
    { sessionId: "a1", mode: "PROMISE_AI", eventName: "clarification_asked", eventAt: at(6) },
    { sessionId: "a1", mode: "PROMISE_AI", eventName: "offer_shown", eventAt: at(20) },
    { sessionId: "a1", mode: "PROMISE_AI", eventName: "user_action", eventAt: at(30) },
    { sessionId: "a1", mode: "PROMISE_AI", eventName: "staff_intervention", eventAt: at(300) },
    // Session without a measured start → ignored.
    { sessionId: "x", mode: "PROMISE_AI", eventName: "payment_created", eventAt: at(1) },
  ];

  it("computes per-session metrics", () => {
    const sessions = sessionMetrics(events);
    expect(sessions.map((s) => s.sessionId).sort()).toEqual(["a1", "b1", "b2"]);
    const b1 = sessions.find((s) => s.sessionId === "b1")!;
    expect(b1).toMatchObject({ timeToOfferSec: 50, timeToPaymentCreatedSec: 120, timeToPaidSec: 180, actionsToPayment: 3, totalActions: 4, reachedPayment: true, paid: true });
    const a1 = sessions.find((s) => s.sessionId === "a1")!;
    expect(a1).toMatchObject({ timeToOfferSec: 20, timeToPaymentCreatedSec: 60, timeToPaidSec: null, actionsToPayment: 2, clarifications: 1, paid: false, staffInterventions: 1 });
    const b2 = sessions.find((s) => s.sessionId === "b2")!;
    expect(b2).toMatchObject({ reachedPayment: false, actionsToPayment: 1, timeToPaymentCreatedSec: null });
  });

  it("compareModes summarises both arms", () => {
    const { modes } = compareModes(events);
    const base = modes.find((m) => m.mode === "BASELINE")!;
    const ai = modes.find((m) => m.mode === "PROMISE_AI")!;
    expect(base.sessions).toBe(2);
    expect(base.paymentCreatedRate).toBe(50);
    expect(base.paidRate).toBe(50);
    expect(base.timeToPaymentCreatedSec).toEqual({ n: 1, median: 120, mean: 120 });
    expect(base.actionsToPayment).toEqual({ n: 1, median: 3, mean: 3 });
    expect(ai.sessions).toBe(1);
    expect(ai.paymentCreatedRate).toBe(100);
    expect(ai.paidRate).toBe(0);
    expect(ai.timeToPaymentCreatedSec.median).toBe(60);
    expect(ai.clarifications).toEqual({ n: 1, median: 1, mean: 1 });
    expect(ai.staffInterventions).toBe(1);
  });

  it("no events → empty arms with null rates", () => {
    const { sessions, modes } = compareModes([]);
    expect(sessions).toEqual([]);
    for (const m of modes) {
      expect(m.sessions).toBe(0);
      expect(m.paymentCreatedRate).toBeNull();
      expect(m.paidRate).toBeNull();
    }
  });
});

describe("analytics: computeRoi", () => {
  it("applies the spec formulas", () => {
    const r = computeRoi({ orders: 100, savedMinutesPerOrder: 6, hourlySupportCost: 600, sessions: 1000, conversionLiftPct: 2, aov: 3000, grossMarginPct: 40, totalCost: 10_000 });
    expect(r.supportSavings).toBe(6000);
    expect(r.incrementalMargin).toBe(24_000);
    expect(r.netBenefit).toBe(20_000);
    expect(r.roiPct).toBe(200);
  });
  it("zero cost → roiPct null; rounding to cents", () => {
    const r = computeRoi({ orders: 1, savedMinutesPerOrder: 1, hourlySupportCost: 1, sessions: 0, conversionLiftPct: 0, aov: 0, grossMarginPct: 0, totalCost: 0 });
    expect(r.roiPct).toBeNull();
    expect(r.supportSavings).toBe(0.02);
  });
  it("negative ROI is reported as-is", () => {
    const r = computeRoi({ orders: 0, savedMinutesPerOrder: 0, hourlySupportCost: 0, sessions: 0, conversionLiftPct: 0, aov: 0, grossMarginPct: 0, totalCost: 500 });
    expect(r.netBenefit).toBe(-500);
    expect(r.roiPct).toBe(-100);
  });
});
