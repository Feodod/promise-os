import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_RECOVERY_POLICY } from "@/lib/domain/sales-recovery";
import {
  buildConclusions,
  buildLimitations,
  computeMetrics,
  EVAL_REASONS,
  EvalDatasetSchema,
  metricsOn,
  renderMarkdown,
  stratifiedSubset,
  SUBSET_METHOD,
  type CaseOutcome,
  type EvalRecoveryReport,
  type EvalRun,
} from "../../data/eval/eval-lib";

const dataset = EvalDatasetSchema.parse(JSON.parse(fs.readFileSync(path.join(__dirname, "../../data/eval/sales-recovery-cases.json"), "utf8")));

function outcome(id: string, goldReason: CaseOutcome["goldReason"], correct: boolean, latencyMs = 1000): CaseOutcome {
  return {
    id,
    difficulty: "easy",
    goldReason,
    goldWantsToBuy: true,
    goldAskedNotToContact: false,
    goldAction: "REISSUE_INVOICE",
    amountMinor: 100_00,
    outcome: "OK",
    predReason: correct ? goldReason : goldReason === "OTHER" ? "DISTRACTED" : "OTHER",
    reasonConfidence: 0.8,
    reasonProbabilities: null,
    wantsToBuy: 0.9,
    askedNotToContact: 0.1,
    urgency: 3,
    predAction: correct ? "REISSUE_INVOICE" : "ESCALATE_TO_MANAGER",
    discountPercent: 0,
    newAmountMinor: 100_00,
    latencyMs,
    inputTokens: 1000,
    outputTokens: 100,
    costUsd: 0,
    costBasis: "локальная модель: плата за API 0",
    error: null,
  };
}

function run(model: string, cases: CaseOutcome[], extra: Partial<EvalRun> = {}): EvalRun {
  return { engine: "llm", model, label: `LLM · ${model}`, baseUrl: "http://127.0.0.1:11434/v1", status: "RUN", notRunReason: null, startedAt: "x", finishedAt: "y", metrics: computeMetrics(cases), cases, subset: null, reasoningEffort: "none", ...extra };
}

function report(runs: EvalRun[], n: number): EvalRecoveryReport {
  return {
    version: 1,
    label: "TEST DATA",
    generatedAt: "2026-12-05T12:00:00.000Z",
    dataset: { path: "data/eval/sales-recovery-cases.json", n, nTotal: n, limited: false, description: "синтетика", byReason: {}, byAction: {}, byDifficulty: {} },
    policy: DEFAULT_RECOVERY_POLICY,
    questionsSource: "shared",
    methodology: ["м"],
    runs,
  };
}

describe("sales recovery eval: stratified subset", () => {
  it("is deterministic, balanced across reasons and keeps dataset order", () => {
    const a = stratifiedSubset(dataset.cases, 21);
    const b = stratifiedSubset(dataset.cases, 21);
    expect(a.map((c) => c.id)).toEqual(b.map((c) => c.id));
    expect(a).toHaveLength(21);
    for (const r of EVAL_REASONS) expect(a.filter((c) => c.gold.reason === r).length, r).toBe(3);
    const order = dataset.cases.map((c) => c.id);
    expect(a.map((c) => order.indexOf(c.id))).toEqual([...a.map((c) => order.indexOf(c.id))].sort((x, y) => x - y));
  });

  it("n ≥ dataset size → all cases", () => {
    expect(stratifiedSubset(dataset.cases, 999)).toHaveLength(dataset.cases.length);
  });
});

describe("sales recovery eval: conclusions and limitations", () => {
  const ids = ["a", "b", "c", "d"];
  const reasons: CaseOutcome["goldReason"][] = ["PRICE_TOO_HIGH", "PAYMENT_FAILED", "OTHER", "DISTRACTED"];
  const good = run("good-9b", ids.map((id, i) => outcome(id, reasons[i], true, 4000)));
  const weak = run("weak-12b", ids.map((id, i) => outcome(id, reasons[i], i < 2, 2000)));
  const big = run("big-27b", [outcome("a", "PRICE_TOO_HIGH", true, 30000), outcome("b", "PAYMENT_FAILED", false, 40000)], { subset: { n: 2, method: SUBSET_METHOD } });
  const jevNotRun: EvalRun = { engine: "jev", model: "jev-1.13.0", label: "Jev", baseUrl: null, status: "NOT_RUN", notRunReason: "нет API-ключа", startedAt: null, finishedAt: null, metrics: null, cases: [] };

  it("metricsOn restricts a full run to the subset ids", () => {
    const m = metricsOn(weak, new Set(["a", "b"]));
    expect(m?.n).toBe(2);
    expect(m?.reasonAccuracy).toBe(1);
    expect(metricsOn(weak, new Set(["zzz"]))).toBeNull();
  });

  it("ranks models, compares the subset run on the same cases, flags insignificant gaps, Jev NOT RUN", () => {
    const r = report([good, weak, big, jevNotRun], 4);
    const c = buildConclusions(r, { productionModel: "good-9b" }).join("\n");
    expect(c).toMatch(/good-9b 100\.0 %, weak-12b 50\.0 %/);
    expect(c).toMatch(/big-27b прогнан только на подмножестве N=2 из 4/);
    expect(c).toMatch(/На тех же 2 кейсах: good-9b — причина 100\.0 %/);
    expect(c).toMatch(/Jev не запускался \(нет API-ключа\)/);
    expect(c).toMatch(/только справочно, не измерение/);
    expect(c).toMatch(/Рабочий движок приложения — DECISION_ENGINE=auto: Jev .*иначе LLM good-9b/);
    const l = buildLimitations(r).join("\n");
    expect(l).toMatch(/TEST DATA/);
    expect(l).toMatch(/big-27b — N=2/);
    expect(l).toMatch(/--engine jev --merge/);
  });

  it("reports run-to-run spread when a run replaced earlier runs of the same model", () => {
    const repeated = { ...good, previous: [{ startedAt: "t0", n: 4, reasonAccuracy: 0.75, actionAccuracy: 0.75, latencyP50Ms: 4000 }] };
    const c = buildConclusions(report([repeated, weak], 4)).join("\n");
    expect(c).toMatch(/good-9b — причина 75\.0 % → 100\.0 % \(разброс 25\.0 п\. п\.\)/);
  });

  it("markdown has N per model, subset marker, cost basis, conclusions and limitations", () => {
    const r = report([good, weak, big, jevNotRun], 4);
    const md = renderMarkdown({ ...r, conclusions: buildConclusions(r), limitations: buildLimitations(r) });
    expect(md).toContain("| N |");
    expect(md).toContain("| 2 (подмножество) |");
    expect(md).toContain("reasoning_effort=none");
    expect(md).toContain("Основание стоимости:");
    expect(md).toContain("## Выводы");
    expect(md).toContain("## Чего этот отчёт НЕ показывает");
    expect(md).toContain("**NOT RUN** — нет API-ключа");
  });
});
