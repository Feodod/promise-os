import { describe, expect, it } from "vitest";
import {
  canDismiss,
  engineBadge,
  formatAge,
  isDemoCase,
  policyRows,
  readDecision,
  readEvents,
  readPlan,
  readScan,
  sortedProbabilities,
  type RecoveryCaseView,
} from "@/app/merchant/recovery/model";
import { METRICS, bestIndex, formatMetric, readEvalReport, topConfusions } from "@/app/merchant/recovery/eval/eval-model";

function caseView(over: Partial<RecoveryCaseView> = {}): RecoveryCaseView {
  return {
    id: "c1",
    promiseId: "p1",
    promiseCode: "PO-ABC123",
    source: "LOCAL",
    externalPaymentId: null,
    amountMinor: 350000,
    currency: "RUB",
    description: "Букет «Нежность»",
    state: "ANALYZED",
    reason: null,
    decision: null,
    plan: null,
    engine: null,
    invoiceId: null,
    invoiceUrl: null,
    invoiceStatus: null,
    invoiceAmountMinor: null,
    recoveredPaymentId: null,
    sentAt: null,
    error: null,
    createdAt: "2026-12-05T10:00:00.000Z",
    updatedAt: "2026-12-05T10:00:00.000Z",
    canApprove: false,
    canAnalyze: true,
    canRefresh: false,
    canResolve: false,
    ...over,
  };
}

describe("sales recovery UI model", () => {
  it("reads a full DecisionResult and keeps engine/latency/cost", () => {
    const d = readDecision({
      answers: {
        reason: { kind: "choice", choice: "PRICE_TOO_HIGH", probabilities: { PRICE_TOO_HIGH: 0.7, OTHER: 0.3 }, confidence: 0.62 },
        wants_to_buy: { kind: "noul", noul: 0.8 },
        urgency: { kind: "score", score: 3.4, probabilities: { "1": 0.1, "3": 0.5, "5": 0.4 }, confidence: 0.3 },
        junk: { kind: "choice" },
      },
      engine: { id: "llm", model: "qwen3.5:9b-q8_0", label: "LLM" },
      latencyMs: 1234,
      usage: { inputTokens: 900, outputTokens: 120 },
      cost: { usd: 0, basis: "локальная модель" },
    });
    expect(d).not.toBeNull();
    expect(Object.keys(d!.answers).sort()).toEqual(["reason", "urgency", "wants_to_buy"]);
    expect(d!.engine?.model).toBe("qwen3.5:9b-q8_0");
    expect(d!.latencyMs).toBe(1234);
    expect(d!.usage).toEqual({ inputTokens: 900, outputTokens: 120 });
    expect(d!.cost).toEqual({ usd: 0, basis: "локальная модель" });
  });

  it("reads bare answers with engine/latency stored separately and clamps probabilities", () => {
    const d = readDecision({ wants_to_buy: { noul: 1.7 }, reason: { choice: "OTHER", probabilities: { OTHER: 2, DISTRACTED: -1 } } }, { id: "mock", model: "mock-1", label: "MOCK", latencyMs: 5 });
    expect(d!.answers.wants_to_buy).toEqual({ kind: "noul", noul: 1 });
    expect(d!.answers.reason).toMatchObject({ kind: "choice", probabilities: { OTHER: 1, DISTRACTED: 0 }, confidence: null });
    expect(d!.engine).toEqual({ id: "mock", model: "mock-1", label: "MOCK" });
    expect(d!.latencyMs).toBe(5);
    expect(readDecision(null)).toBeNull();
  });

  it("reads plans and their checks; rejects garbage", () => {
    const p = readPlan({ action: "REISSUE_WITH_DISCOUNT", discountPercent: 10, newAmountMinor: 315000, requiresHuman: true, checks: [{ id: "age", label: "Возраст", passed: true, detail: "ok" }, "x"], summary: "s" });
    expect(p).toMatchObject({ action: "REISSUE_WITH_DISCOUNT", discountPercent: 10, newAmountMinor: 315000, requiresHuman: true });
    expect(p!.checks).toEqual([{ id: "age", label: "Возраст", passed: true, detail: "ok" }]);
    expect(readPlan({ discountPercent: 90 })).toBeNull();
    expect(readPlan("REISSUE_INVOICE")).toBeNull();
  });

  it("reads events with metadata object or metadataJson string", () => {
    const ev = readEvents([
      { id: "e1", caseId: "c1", eventType: "INVOICE_SENT", source: "SIMULATED", title: "t", metadataJson: '{"a":1}', createdAt: "x" },
      { id: "e2", source: "LIVE_MCP", title: "t2", metadata: { b: 2 } },
      { nope: true },
    ]);
    expect(ev.map((e) => e.id)).toEqual(["e1", "e2"]);
    expect(ev[0].metadata).toEqual({ a: 1 });
    expect(ev[1].metadata).toEqual({ b: 2 });
  });

  it("reads the scan summary at top level or nested", () => {
    expect(readScan({ created: 2, existing: 1, providerChecked: true, providerNote: null, cases: [] })).toEqual({ created: 2, existing: 1, providerChecked: true, providerNote: null });
    expect(readScan({ result: { created: 0, existing: 3, providerChecked: false, providerNote: "MCP не настроен" } })).toMatchObject({ existing: 3, providerNote: "MCP не настроен" });
    expect(readScan({ cases: [] })).toBeNull();
  });

  it("dismiss is never offered while an invoice exists or its outcome is unknown; server flag wins", () => {
    expect(canDismiss(caseView({ state: "AWAITING_APPROVAL" }))).toBe(true);
    for (const state of ["INVOICE_CREATING", "INVOICE_SENT", "OUTCOME_UNKNOWN", "RECOVERED", "CLOSED_NO_CONTACT"]) expect(canDismiss(caseView({ state }))).toBe(false);
    expect(canDismiss(caseView({ state: "AWAITING_APPROVAL", canDismiss: false }))).toBe(false);
  });

  it("labels the engine honestly", () => {
    expect(engineBadge({ id: "jev", model: "jev-1.13.0", label: "Jev", status: "NOT_CONFIGURED" }).text).toBe("JEV — НЕ ПОДКЛЮЧЁН");
    expect(engineBadge({ id: "llm", model: "m", label: "L", status: "MOCK" })).toEqual({ source: "SIMULATED", text: "MOCK · m" });
    expect(engineBadge({ id: "llm", model: "qwen", label: "L", status: "LIVE" })).toEqual({ source: "LLM", text: "LIVE LLM · qwen" });
  });

  it("formats helpers", () => {
    expect(formatAge(5)).toBe("5 мин");
    expect(formatAge(130)).toBe("2 ч 10 мин");
    expect(formatAge(60 * 26)).toBe("1 д 2 ч");
    expect(sortedProbabilities({ a: 0.1, b: 0.6, c: 0.3 }).map(([k]) => k)).toEqual(["b", "c", "a"]);
    expect(isDemoCase(caseView({ description: "DEMO: букет" }))).toBe(true);
    expect(isDemoCase(caseView({ description: "Демонстрация" }))).toBe(false);
    expect(isDemoCase(caseView({ isDemo: true }))).toBe(true);
    const rows = policyRows({ enabled: true, minAgeMinutes: 15, maxDiscountPercent: 10, discountOnlyForReasons: ["PRICE_TOO_HIGH"], autoApprove: false });
    expect(rows.find((r) => r.label === "Скидка только если причина")?.value).toBe("Дорого");
  });
});

describe("eval report reader", () => {
  it("returns unavailable for {available:false}", () => {
    expect(readEvalReport({ available: false })).toEqual({ available: false, reason: null });
    expect(readEvalReport(null)).toEqual({ available: false, reason: null });
  });

  it("reads nested and flat metrics, NOT RUN rows and confusion", () => {
    const r = readEvalReport({
      generatedAt: "2026-12-05T12:00:00Z",
      dataset: { n: 48, label: "TEST DATA" },
      engines: [
        {
          engine: "llm",
          model: "qwen3.5:9b-q8_0",
          status: "OK",
          metrics: { reasonAccuracy: 0.75, macroF1: 0.7, latency: { p50Ms: 900, p95Ms: 2100 }, costPer1000Usd: 0, costBasis: "локально", confusion: { PRICE_TOO_HIGH: { PRICE_TOO_HIGH: 5, OTHER: 2 }, OTHER: { OTHER: 4 } } },
        },
        { engine: "llm", model: "gemma", reasonAccuracy: 0.8, latencyP50Ms: 1500 },
        { engine: "jev", model: "jev-1.13.0", status: "NOT_RUN", reason: "нет API-ключа" },
      ],
      methodology: "строка 1\nстрока 2",
    });
    if (!r.available) throw new Error("expected available");
    expect(r.n).toBe(48);
    expect(r.methodology).toEqual(["строка 1", "строка 2"]);
    expect(r.rows.map((x) => x.ran)).toEqual([true, true, false]);
    expect(r.rows[2].note).toBe("нет API-ключа");
    expect(r.rows[0].values.latencyP50Ms).toBe(900);
    expect(r.rows[0].costBasis).toBe("локально");
    expect(r.rows[0].confusion?.labels).toEqual(["PRICE_TOO_HIGH", "OTHER"]);
    expect(topConfusions(r.rows[0].confusion!)).toEqual([{ gold: "PRICE_TOO_HIGH", predicted: "OTHER", count: 2 }]);
    const acc = METRICS.find((m) => m.id === "reasonAccuracy")!;
    const lat = METRICS.find((m) => m.id === "latencyP50Ms")!;
    expect(bestIndex(r.rows, acc)).toBe(1);
    expect(bestIndex(r.rows, lat)).toBe(0);
    expect(formatMetric(0.75, "pct")).toBe("75%");
    expect(formatMetric(null, "pct")).toBe("—");
  });

  it("reads the runner's real report shape (runs[], latencyMs.p50, tokens.avgInput — not token totals)", () => {
    const r = readEvalReport({
      available: true,
      label: "TEST DATA",
      generatedAt: "2026-12-05T12:00:00Z",
      dataset: { n: 51 },
      runs: [
        {
          engine: "jev",
          model: "jev-latest",
          label: "Jev",
          status: "RUN",
          metrics: { reasonAccuracy: 0.84, latencyMs: { p50: 191, p95: 304, mean: 202 }, tokens: { input: 69788, output: 7046, avgInput: 1368.4, avgOutput: 138.2 }, costPer1000Usd: 0.057 },
          cases: [],
        },
      ],
    });
    if (!r.available) throw new Error("expected available");
    expect(r.rows[0].values.latencyP50Ms).toBe(191);
    expect(r.rows[0].values.latencyP95Ms).toBe(304);
    expect(r.rows[0].values.inputTokens).toBeCloseTo(1368.4);
    expect(r.rows[0].values.outputTokens).toBeCloseTo(138.2);
  });

  it("best value: MOCK never wins, ties are not highlighted", () => {
    const row = (engine: string, latency: number, invalid: number) => ({ engine, model: engine, status: "RUN", metrics: { latencyMs: { p50: latency }, invalidOutputRate: invalid } });
    const r = readEvalReport({ available: true, dataset: { n: 3 }, runs: [row("llm", 4000, 0), row("mock", 0, 0), row("jev", 190, 0)] });
    if (!r.available) throw new Error("expected available");
    expect(bestIndex(r.rows, METRICS.find((m) => m.id === "latencyP50Ms")!)).toBe(2);
    const invalid = METRICS.find((m) => m.id === "invalidOutputRate");
    if (invalid) expect(bestIndex(r.rows, invalid)).toBe(-1);
  });
});
