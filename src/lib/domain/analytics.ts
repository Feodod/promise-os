import type { SessionMode } from "./types";

export type ExperimentEventLite = { sessionId: string; mode: SessionMode; eventName: string; eventAt: string };

export type SessionMetrics = {
  sessionId: string;
  mode: SessionMode;
  startedAt: string;
  timeToOfferSec: number | null;
  timeToPaymentCreatedSec: number | null;
  timeToPaidSec: number | null;
  actionsToPayment: number;
  totalActions: number;
  clarifications: number;
  reachedPayment: boolean;
  paid: boolean;
  staffInterventions: number;
};

export type MetricSummary = { n: number; median: number | null; mean: number | null };

export type ModeSummary = {
  mode: SessionMode;
  sessions: number;
  timeToOfferSec: MetricSummary;
  timeToPaymentCreatedSec: MetricSummary;
  timeToPaidSec: MetricSummary;
  actionsToPayment: MetricSummary;
  clarifications: MetricSummary;
  paymentCreatedRate: number | null;
  paidRate: number | null;
  staffInterventions: number;
};

export function summarize(values: number[]): MetricSummary {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (v.length === 0) return { n: 0, median: null, mean: null };
  const mid = Math.floor(v.length / 2);
  const median = v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
  const mean = v.reduce((a, b) => a + b, 0) / v.length;
  return { n: v.length, median: round1(median), mean: round1(mean) };
}

function round1(x: number) {
  return Math.round(x * 10) / 10;
}

export function sessionMetrics(events: ExperimentEventLite[]): SessionMetrics[] {
  const bySession = new Map<string, ExperimentEventLite[]>();
  for (const e of events) {
    const list = bySession.get(e.sessionId) ?? [];
    list.push(e);
    bySession.set(e.sessionId, list);
  }
  const out: SessionMetrics[] = [];
  for (const [sessionId, list] of bySession) {
    list.sort((a, b) => Date.parse(a.eventAt) - Date.parse(b.eventAt));
    const start = list.find((e) => e.eventName === "session_started");
    if (!start) continue; // only sessions with a measured start are counted
    if (!list.some((e) => e.eventName === "user_action")) continue; // opened and left without any action — not a purchase attempt
    const t0 = Date.parse(start.eventAt);
    const first = (name: string) => list.find((e) => e.eventName === name);
    const secs = (name: string) => {
      const e = first(name);
      return e ? round1((Date.parse(e.eventAt) - t0) / 1000) : null;
    };
    const paymentCreated = first("payment_created");
    const actions = list.filter((e) => e.eventName === "user_action");
    out.push({
      sessionId,
      mode: start.mode,
      startedAt: start.eventAt,
      timeToOfferSec: secs("offer_shown"),
      timeToPaymentCreatedSec: secs("payment_created"),
      timeToPaidSec: secs("payment_succeeded"),
      actionsToPayment: paymentCreated ? actions.filter((a) => Date.parse(a.eventAt) <= Date.parse(paymentCreated.eventAt)).length : actions.length,
      totalActions: actions.length,
      clarifications: list.filter((e) => e.eventName === "clarification_asked").length,
      reachedPayment: Boolean(paymentCreated),
      paid: Boolean(first("payment_succeeded")),
      staffInterventions: list.filter((e) => e.eventName === "staff_intervention").length,
    });
  }
  return out;
}

export function compareModes(events: ExperimentEventLite[]): { sessions: SessionMetrics[]; modes: ModeSummary[] } {
  const sessions = sessionMetrics(events);
  const modes = (["BASELINE", "PROMISE_AI"] as SessionMode[]).map((mode) => {
    const s = sessions.filter((x) => x.mode === mode);
    const reached = s.filter((x) => x.reachedPayment);
    return {
      mode,
      sessions: s.length,
      timeToOfferSec: summarize(s.map((x) => x.timeToOfferSec).filter((x): x is number => x !== null)),
      timeToPaymentCreatedSec: summarize(reached.map((x) => x.timeToPaymentCreatedSec!)),
      timeToPaidSec: summarize(s.map((x) => x.timeToPaidSec).filter((x): x is number => x !== null)),
      actionsToPayment: summarize(reached.map((x) => x.actionsToPayment)),
      clarifications: summarize(s.map((x) => x.clarifications)),
      paymentCreatedRate: s.length ? round1((reached.length / s.length) * 100) : null,
      paidRate: s.length ? round1((s.filter((x) => x.paid).length / s.length) * 100) : null,
      staffInterventions: s.reduce((a, x) => a + x.staffInterventions, 0),
    };
  });
  return { sessions, modes };
}

/* ------------------------------------------------------------------ */
/* ROI (formulas from the master spec, §12)                             */
/* ------------------------------------------------------------------ */

export type RoiInput = {
  orders: number;
  savedMinutesPerOrder: number;
  hourlySupportCost: number;
  sessions: number;
  conversionLiftPct: number;
  aov: number;
  grossMarginPct: number;
  totalCost: number;
};

export type RoiResult = { supportSavings: number; incrementalMargin: number; netBenefit: number; roiPct: number | null };

export function computeRoi(i: RoiInput): RoiResult {
  const supportSavings = (i.orders * i.savedMinutesPerOrder * i.hourlySupportCost) / 60;
  const incrementalMargin = i.sessions * (i.conversionLiftPct / 100) * i.aov * (i.grossMarginPct / 100);
  const netBenefit = supportSavings + incrementalMargin - i.totalCost;
  const roiPct = i.totalCost > 0 ? (netBenefit / i.totalCost) * 100 : null;
  const r = (x: number) => Math.round(x * 100) / 100;
  return { supportSavings: r(supportSavings), incrementalMargin: r(incrementalMargin), netBenefit: r(netBenefit), roiPct: roiPct === null ? null : r(roiPct) };
}
