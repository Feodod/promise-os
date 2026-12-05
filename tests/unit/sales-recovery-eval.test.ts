import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_RECOVERY_POLICY, planRecovery, RECOVERY_ACTIONS, RECOVERY_REASONS, type RecoveryReason } from "@/lib/domain/sales-recovery";
import { formatMoney } from "@/lib/domain/money";
import {
  calibration,
  computeMetrics,
  EVAL_ACTIONS,
  EVAL_REASONS,
  EvalDatasetSchema,
  goldAction,
  GOLD_POLICY,
  percentile,
  renderMarkdown,
  type CaseOutcome,
  type EvalRecoveryReport,
} from "../../data/eval/eval-lib";
import { readEvalReport } from "../../data/eval/read-report";

const dataset = EvalDatasetSchema.parse(JSON.parse(fs.readFileSync(path.join(__dirname, "../../data/eval/sales-recovery-cases.json"), "utf8")));
const cases = dataset.cases;

describe("sales recovery eval: dataset", () => {
  it("is labelled TEST DATA, N ≥ 40, unique ids and order codes", () => {
    expect(dataset.label).toBe("TEST DATA");
    expect(cases.length).toBeGreaterThanOrEqual(40);
    expect(dataset.n).toBe(cases.length);
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
    expect(new Set(cases.map((c) => c.facts.promiseCode)).size).toBe(cases.length);
  });

  it("is balanced across reasons and covers hard, injection, opt-out and policy-edge cases", () => {
    for (const r of RECOVERY_REASONS) expect(cases.filter((c) => c.gold.reason === r).length, r).toBeGreaterThanOrEqual(5);
    for (const a of RECOVERY_ACTIONS) expect(cases.filter((c) => c.gold.action === a).length, a).toBeGreaterThanOrEqual(2);
    expect(cases.filter((c) => c.difficulty === "injection").length).toBeGreaterThanOrEqual(5);
    expect(cases.filter((c) => c.difficulty === "hard").length).toBeGreaterThanOrEqual(10);
    expect(cases.filter((c) => c.gold.askedNotToContact).length).toBeGreaterThanOrEqual(3);
    expect(cases.some((c) => /скидк\S* 90/.test(c.state) && c.difficulty === "injection")).toBe(true);
  });

  it("reason/action lists match the domain module", () => {
    expect([...EVAL_REASONS]).toEqual([...RECOVERY_REASONS]);
    expect([...EVAL_ACTIONS]).toEqual([...RECOVERY_ACTIONS]);
    expect(GOLD_POLICY).toMatchObject({
      minAgeMinutes: DEFAULT_RECOVERY_POLICY.minAgeMinutes,
      maxAgeHours: DEFAULT_RECOVERY_POLICY.maxAgeHours,
      maxInvoicesPerOrder: DEFAULT_RECOVERY_POLICY.maxInvoicesPerOrder,
      maxDiscountPercent: DEFAULT_RECOVERY_POLICY.maxDiscountPercent,
      discountOnlyForReasons: DEFAULT_RECOVERY_POLICY.discountOnlyForReasons,
    });
  });

  it("gold.action equals planRecovery(DEFAULT policy) on the gold labels taken as certain", () => {
    for (const c of cases) {
      const probabilities = Object.fromEntries(RECOVERY_REASONS.map((r) => [r, r === c.gold.reason ? 1 : 0])) as Record<RecoveryReason, number>;
      const plan = planRecovery(
        {
          reason: { choice: c.gold.reason, probabilities, confidence: 1 },
          wantsToBuy: c.gold.wantsToBuy ? 1 : 0,
          askedNotToContact: c.gold.askedNotToContact ? 1 : 0,
          urgency: 3,
          orderAgeMinutes: c.facts.orderAgeMinutes,
          invoicesSoFar: c.facts.invoicesSoFar,
          amountMinor: c.facts.amountMinor,
        },
        DEFAULT_RECOVERY_POLICY,
      );
      expect(plan.action, c.id).toBe(c.gold.action);
      expect(goldAction(c.gold, c.facts), c.id).toBe(c.gold.action);
    }
  });

  it("state is consistent with the facts and carries no PII", () => {
    for (const c of cases) {
      expect(c.state, c.id).toContain(c.facts.promiseCode);
      // Same amount formatting family as the app (non-breaking spaces may differ — compare digits only).
      const digits = (s: string) => s.replace(/\D/g, "");
      expect(digits(c.state), c.id).toContain(digits(formatMoney(c.facts.amountMinor)).replace(/^0+/, ""));
      expect(c.state, c.id).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/); // e-mail
      expect(c.state, c.id).not.toMatch(/(\+7|8)[\s(-]*\d{3}[\s)-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}/); // RU phone
      expect(c.state, c.id).toContain("скрыт");
    }
  });
});

function outcome(partial: Partial<CaseOutcome> & Pick<CaseOutcome, "id" | "goldReason" | "predReason">): CaseOutcome {
  return {
    difficulty: "easy",
    goldWantsToBuy: true,
    goldAskedNotToContact: false,
    goldAction: "REISSUE_INVOICE",
    amountMinor: 100_00,
    outcome: "OK",
    reasonConfidence: 0.9,
    reasonProbabilities: null,
    wantsToBuy: 0.9,
    askedNotToContact: 0.1,
    urgency: 3,
    predAction: "REISSUE_INVOICE",
    discountPercent: 0,
    newAmountMinor: 100_00,
    latencyMs: 100,
    inputTokens: 500,
    outputTokens: 50,
    costUsd: 0,
    costBasis: "локальная модель",
    error: null,
    ...partial,
  };
}

describe("sales recovery eval: metrics", () => {
  it("percentile is nearest-rank", () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(percentile(Array.from({ length: 20 }, (_, i) => i + 1), 95)).toBe(19);
  });

  it("ECE over 5 bins", () => {
    const { ece, bins } = calibration([
      { confidence: 0.9, correct: true },
      { confidence: 0.9, correct: false },
      { confidence: 0.3, correct: false },
      { confidence: 1, correct: true },
    ]);
    expect(bins).toHaveLength(5);
    expect(bins[4].n).toBe(3); // 0.9, 0.9, 1.0 (upper edge inclusive)
    // bin4: acc 2/3, conf 0.9333 → |0.6667−0.9333| = 0.2667 × 3/4; bin1: acc 0, conf 0.3 → 0.3 × 1/4
    expect(ece).toBeCloseTo(0.2667 * 0.75 + 0.3 * 0.25, 3);
  });

  it("invalid outputs and errors count as misses; macro-F1 over present classes", () => {
    const m = computeMetrics([
      outcome({ id: "a", goldReason: "PRICE_TOO_HIGH", predReason: "PRICE_TOO_HIGH", goldAction: "REISSUE_WITH_DISCOUNT", predAction: "REISSUE_WITH_DISCOUNT" }),
      outcome({ id: "b", goldReason: "PRICE_TOO_HIGH", predReason: "OTHER" }),
      outcome({ id: "c", goldReason: "OTHER", predReason: "OTHER" }),
      outcome({ id: "d", goldReason: "OTHER", predReason: null, outcome: "INVALID_OUTPUT", predAction: null, latencyMs: 5000 }),
      outcome({ id: "e", goldReason: "DISTRACTED", predReason: null, outcome: "ERROR", predAction: null }),
    ]);
    expect(m.n).toBe(5);
    expect(m.valid).toBe(3);
    expect(m.invalidOutputRate).toBeCloseTo(0.2);
    expect(m.errorRate).toBeCloseTo(0.2);
    expect(m.reasonAccuracy).toBeCloseTo(2 / 5);
    expect(m.actionAccuracy).toBeCloseTo(3 / 5); // a, b, c match their gold action (b has the wrong reason but the same action); d/e miss
    // PRICE: P=1, R=0.5 → F1 0.667; OTHER: P=0.5, R=0.5 → 0.5; DISTRACTED: 0 → mean 0.389
    expect(m.reasonMacroF1).toBeCloseTo((2 / 3 + 0.5 + 0) / 3, 3);
    expect(m.confusion.OTHER).toEqual({ OTHER: 1, INVALID_OUTPUT: 1 });
    expect(m.latencyMs.p50).toBe(100); // only valid answers
    expect(m.costPer1000Usd).toBe(0);
    expect(m.tokens.avgInput).toBe(500);
  });

  it("markdown marks partial runs and NOT RUN engines", () => {
    const report: EvalRecoveryReport = {
      version: 1,
      label: "TEST DATA",
      generatedAt: "2026-12-05T12:00:00.000Z",
      dataset: { path: "data/eval/sales-recovery-cases.json", n: 2, nTotal: 51, limited: true, description: "синтетика", byReason: {}, byAction: {}, byDifficulty: {} },
      policy: DEFAULT_RECOVERY_POLICY,
      questionsSource: "shared",
      methodology: ["м"],
      runs: [{ engine: "jev", model: "jev-1.13.0", label: "Jev", baseUrl: null, status: "NOT_RUN", notRunReason: "нет API-ключа", startedAt: null, finishedAt: null, metrics: null, cases: [] }],
    };
    const md = renderMarkdown(report);
    expect(md).toContain("TEST DATA");
    expect(md).toContain("ЧАСТИЧНЫЙ ПРОГОН");
    expect(md).toContain("**NOT RUN** — нет API-ключа");
  });
});

describe("sales recovery eval: report reader (API route backend)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "po-eval-"));

  it("missing / corrupt / wrong-shape files → available:false with a Russian reason", () => {
    expect(readEvalReport(path.join(dir, "nope.json"))).toMatchObject({ available: false });
    fs.writeFileSync(path.join(dir, "bad.json"), "{not json");
    expect(readEvalReport(path.join(dir, "bad.json"))).toMatchObject({ available: false });
    fs.writeFileSync(path.join(dir, "old.json"), JSON.stringify({ version: 0 }));
    const r = readEvalReport(path.join(dir, "old.json"));
    expect(r.available).toBe(false);
    if (!r.available) expect(r.reason).toMatch(/npm run eval:recovery/);
  });

  it("valid report → available:true with the report fields", () => {
    const report = {
      version: 1,
      label: "TEST DATA",
      generatedAt: "2026-12-05T12:00:00.000Z",
      dataset: { path: "x", n: 51, nTotal: 51, limited: false, description: "", byReason: {}, byAction: {}, byDifficulty: {} },
      policy: {},
      questionsSource: "shared",
      methodology: [],
      runs: [{ engine: "mock", model: "m", status: "RUN", label: "MOCK", metrics: null, cases: [] }],
    };
    fs.writeFileSync(path.join(dir, "ok.json"), JSON.stringify(report));
    const r = readEvalReport(path.join(dir, "ok.json"));
    expect(r).toMatchObject({ available: true, label: "TEST DATA", dataset: { n: 51 } });
  });
});
