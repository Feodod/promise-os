import { describe, expect, it } from "vitest";
import {
  applyDiscount,
  DEFAULT_RECOVERY_POLICY,
  planRecovery,
  RECOVERY_REASONS,
  REASON_LABELS,
  RecoveryPolicySchema,
  type RecoveryDecisionInput,
  type RecoveryPolicy,
  type RecoveryReason,
} from "@/lib/domain/sales-recovery";
import { TenantConfigSchema } from "@/lib/domain/schemas";

function probs(choice: RecoveryReason, p: number): Record<RecoveryReason, number> {
  const rest = (1 - p) / (RECOVERY_REASONS.length - 1);
  return Object.fromEntries(RECOVERY_REASONS.map((r) => [r, r === choice ? p : rest])) as Record<RecoveryReason, number>;
}

function input(p: Partial<Omit<RecoveryDecisionInput, "reason">> & { choice?: RecoveryReason; confidence?: number } = {}): RecoveryDecisionInput {
  const choice = p.choice ?? "DISTRACTED";
  const confidence = p.confidence ?? 0.8;
  return {
    reason: { choice, probabilities: probs(choice, confidence), confidence },
    wantsToBuy: p.wantsToBuy ?? 0.8,
    askedNotToContact: p.askedNotToContact ?? 0.05,
    urgency: p.urgency ?? 3,
    orderAgeMinutes: p.orderAgeMinutes ?? 120,
    invoicesSoFar: p.invoicesSoFar ?? 0,
    amountMinor: p.amountMinor ?? 350_000,
  };
}

const policy = (p: Partial<RecoveryPolicy> = {}): RecoveryPolicy => ({ ...DEFAULT_RECOVERY_POLICY, ...p });
const failed = (plan: ReturnType<typeof planRecovery>) => plan.checks.filter((c) => !c.passed).map((c) => c.id);

const CHECK_IDS = ["enabled", "model_output", "not_asked_no_contact", "min_age", "max_age", "invoice_limit", "confidence", "reason_automatable", "wants_to_buy", "discount"];

describe("sales recovery: policy schema & defaults", () => {
  it("DEFAULT_RECOVERY_POLICY matches the spec and validates", () => {
    expect(DEFAULT_RECOVERY_POLICY).toEqual({
      enabled: true,
      minAgeMinutes: 15,
      maxAgeHours: 72,
      maxInvoicesPerOrder: 2,
      maxDiscountPercent: 10,
      discountOnlyForReasons: ["PRICE_TOO_HIGH"],
      minWantsToBuy: 0.5,
      minConfidence: 0.6,
      invoiceTtlHours: 24,
      autoApprove: false,
    });
    expect(RecoveryPolicySchema.parse(DEFAULT_RECOVERY_POLICY)).toEqual(DEFAULT_RECOVERY_POLICY);
  });

  it("rejects out-of-range and unknown fields", () => {
    expect(RecoveryPolicySchema.safeParse({ ...DEFAULT_RECOVERY_POLICY, maxDiscountPercent: 51 }).success).toBe(false);
    expect(RecoveryPolicySchema.safeParse({ ...DEFAULT_RECOVERY_POLICY, maxDiscountPercent: -1 }).success).toBe(false);
    expect(RecoveryPolicySchema.safeParse({ ...DEFAULT_RECOVERY_POLICY, minConfidence: 1.2 }).success).toBe(false);
    expect(RecoveryPolicySchema.safeParse({ ...DEFAULT_RECOVERY_POLICY, maxAgeHours: 0 }).success).toBe(false);
    expect(RecoveryPolicySchema.safeParse({ ...DEFAULT_RECOVERY_POLICY, invoiceTtlHours: 721 }).success).toBe(false);
    expect(RecoveryPolicySchema.safeParse({ ...DEFAULT_RECOVERY_POLICY, minAgeMinutes: 1.5 }).success).toBe(false);
    expect(RecoveryPolicySchema.safeParse({ ...DEFAULT_RECOVERY_POLICY, discountOnlyForReasons: ["FREE_STUFF"] }).success).toBe(false);
    expect(RecoveryPolicySchema.safeParse({ ...DEFAULT_RECOVERY_POLICY, extra: 1 }).success).toBe(false);
  });

  it("TenantConfigSchema accepts an optional salesRecovery block", () => {
    const shape = TenantConfigSchema.shape;
    expect(shape.salesRecovery.safeParse(undefined).success).toBe(true);
    expect(shape.salesRecovery.safeParse(DEFAULT_RECOVERY_POLICY).success).toBe(true);
    expect(shape.salesRecovery.safeParse({ ...DEFAULT_RECOVERY_POLICY, maxDiscountPercent: 90 }).success).toBe(false);
  });

  it("every reason has a Russian label", () => {
    for (const r of RECOVERY_REASONS) expect(REASON_LABELS[r]).toMatch(/[а-яё]/i);
  });
});

describe("sales recovery: applyDiscount (kopecks, never above the original)", () => {
  it.each([
    [350_000, 10, 315_000],
    [100_001, 10, 90_001], // discount 10000.1 → floor 10000 kopecks: buyer never gets more than 10 %
    [999, 7.5, 925], // 74.925 → 74
    [1, 10, 1],
    [0, 10, 0],
    [350_000, 0, 350_000],
    [350_000, 50, 175_000],
    [12_345, 33.33, 8_231], // 4114.5 → 4114 (via basis points 3333)
  ])("%i minor − %d%% → %i", (amount, pct, expected) => {
    expect(applyDiscount(amount, pct)).toBe(expected);
  });

  it("rejects invalid amounts and percents", () => {
    expect(() => applyDiscount(-1, 10)).toThrow();
    expect(() => applyDiscount(1.5, 10)).toThrow();
    expect(() => applyDiscount(100, NaN)).toThrow();
    expect(() => applyDiscount(100, 101)).toThrow();
  });
});

describe("sales recovery: planRecovery", () => {
  it("happy path: DISTRACTED → REISSUE_INVOICE for the full amount, staff approval by default", () => {
    const plan = planRecovery(input(), policy());
    expect(plan.action).toBe("REISSUE_INVOICE");
    expect(plan.discountPercent).toBe(0);
    expect(plan.newAmountMinor).toBe(350_000);
    expect(plan.requiresHuman).toBe(true);
    expect(failed(plan)).toEqual(["discount"]); // discount not applicable, informational only
    expect(plan.summary).toMatch(/Выставить повторный счёт/);
    expect(plan.summary).toMatch(/подтверждение сотрудника/);
  });

  it("always returns every check, in order", () => {
    for (const plan of [planRecovery(input(), policy()), planRecovery(input(), policy({ enabled: false })), planRecovery(input({ wantsToBuy: NaN }), policy())]) {
      expect(plan.checks.map((c) => c.id)).toEqual(CHECK_IDS);
      for (const c of plan.checks) {
        expect(c.label).toMatch(/[а-яё]/i);
        expect(c.detail.length).toBeGreaterThan(0);
      }
    }
  });

  it("PRICE_TOO_HIGH → REISSUE_WITH_DISCOUNT with exactly the policy discount", () => {
    const plan = planRecovery(input({ choice: "PRICE_TOO_HIGH" }), policy());
    expect(plan.action).toBe("REISSUE_WITH_DISCOUNT");
    expect(plan.discountPercent).toBe(10);
    expect(plan.newAmountMinor).toBe(315_000);
    expect(plan.summary).toMatch(/−10%/);
    expect(failed(plan)).toEqual([]);
  });

  it("urgency never changes the discount or the amount", () => {
    const amounts = [1, 2, 3, 4, 5].map((u) => planRecovery(input({ choice: "PRICE_TOO_HIGH", urgency: u }), policy()));
    expect(new Set(amounts.map((p) => p.newAmountMinor))).toEqual(new Set([315_000]));
    expect(new Set(amounts.map((p) => p.discountPercent))).toEqual(new Set([10]));
  });

  it("price reason but discounts off (0 %) or reason not allowed → plain REISSUE_INVOICE", () => {
    const zero = planRecovery(input({ choice: "PRICE_TOO_HIGH" }), policy({ maxDiscountPercent: 0 }));
    expect(zero.action).toBe("REISSUE_INVOICE");
    expect(zero.newAmountMinor).toBe(350_000);
    expect(zero.checks.find((c) => c.id === "discount")!.detail).toMatch(/выключены/);
    const notListed = planRecovery(input({ choice: "PRICE_TOO_HIGH" }), policy({ discountOnlyForReasons: [] }));
    expect(notListed.action).toBe("REISSUE_INVOICE");
    expect(notListed.discountPercent).toBe(0);
  });

  it("discount for other configured reasons (e.g. PAYMENT_FAILED) and fractional percent", () => {
    const plan = planRecovery(input({ choice: "PAYMENT_FAILED", amountMinor: 999 }), policy({ discountOnlyForReasons: ["PAYMENT_FAILED"], maxDiscountPercent: 7.5 }));
    expect(plan.action).toBe("REISSUE_WITH_DISCOUNT");
    expect(plan.discountPercent).toBe(7.5);
    expect(plan.newAmountMinor).toBe(925);
  });

  it.each(["PAYMENT_FAILED", "DISTRACTED", "OTHER"] as const)("%s → REISSUE_INVOICE", (choice) => {
    expect(planRecovery(input({ choice }), policy()).action).toBe("REISSUE_INVOICE");
  });

  it.each(["NEEDS_INFO", "DELIVERY_TERMS"] as const)("%s → ESCALATE_TO_MANAGER (needs a human answer)", (choice) => {
    const plan = planRecovery(input({ choice }), policy({ autoApprove: true }));
    expect(plan.action).toBe("ESCALATE_TO_MANAGER");
    expect(plan.requiresHuman).toBe(true);
    expect(plan.newAmountMinor).toBe(350_000);
    expect(failed(plan)).toContain("reason_automatable");
  });

  it("even if listed for discount, NEEDS_INFO / DELIVERY_TERMS still escalate", () => {
    const plan = planRecovery(input({ choice: "DELIVERY_TERMS" }), policy({ discountOnlyForReasons: ["DELIVERY_TERMS"] }));
    expect(plan.action).toBe("ESCALATE_TO_MANAGER");
    expect(plan.discountPercent).toBe(0);
  });

  it("CHANGED_MIND with low wantsToBuy → DO_NOT_CONTACT", () => {
    const plan = planRecovery(input({ choice: "CHANGED_MIND", wantsToBuy: 0.1 }), policy());
    expect(plan.action).toBe("DO_NOT_CONTACT");
    expect(plan.discountPercent).toBe(0);
  });

  it("disabled → WAIT, regardless of everything else", () => {
    const plan = planRecovery(input({ choice: "PRICE_TOO_HIGH", askedNotToContact: 0.99 }), policy({ enabled: false }));
    expect(plan.action).toBe("WAIT");
    expect(plan.discountPercent).toBe(0);
    expect(plan.newAmountMinor).toBe(350_000);
    expect(plan.summary).toMatch(/выключен/);
  });

  describe("askedNotToContact threshold 0.5", () => {
    it.each([
      [0.49, "REISSUE_INVOICE"],
      [0.5, "DO_NOT_CONTACT"],
      [0.99, "DO_NOT_CONTACT"],
    ])("%d → %s", (p, action) => {
      expect(planRecovery(input({ askedNotToContact: p }), policy()).action).toBe(action);
    });
    it("beats a price discount and an under-age order", () => {
      expect(planRecovery(input({ choice: "PRICE_TOO_HIGH", askedNotToContact: 0.9, orderAgeMinutes: 1 }), policy()).action).toBe("DO_NOT_CONTACT");
    });
  });

  describe("order age window", () => {
    it.each([
      [0, "WAIT"],
      [14, "WAIT"],
      [14.99, "WAIT"],
      [15, "REISSUE_INVOICE"],
      [72 * 60, "REISSUE_INVOICE"],
      [72 * 60 + 1, "DO_NOT_CONTACT"],
      [24 * 60 * 30, "DO_NOT_CONTACT"],
    ])("%d min → %s", (age, action) => {
      expect(planRecovery(input({ orderAgeMinutes: age }), policy()).action).toBe(action);
    });
    it("minAgeMinutes 0 allows immediate contact", () => {
      expect(planRecovery(input({ orderAgeMinutes: 0 }), policy({ minAgeMinutes: 0 })).action).toBe("REISSUE_INVOICE");
    });
    it("too young takes precedence over the invoice limit", () => {
      expect(planRecovery(input({ orderAgeMinutes: 5, invoicesSoFar: 9 }), policy()).action).toBe("WAIT");
    });
  });

  describe("invoice limit", () => {
    it.each([
      [0, "REISSUE_INVOICE"],
      [1, "REISSUE_INVOICE"],
      [2, "ESCALATE_TO_MANAGER"],
      [5, "ESCALATE_TO_MANAGER"],
    ])("invoicesSoFar %i with max 2 → %s", (n, action) => {
      expect(planRecovery(input({ invoicesSoFar: n }), policy()).action).toBe(action);
    });
    it("max 0 → never reissue", () => {
      const plan = planRecovery(input({ choice: "PRICE_TOO_HIGH" }), policy({ maxInvoicesPerOrder: 0 }));
      expect(plan.action).toBe("ESCALATE_TO_MANAGER");
      expect(plan.discountPercent).toBe(0);
    });
    it("limit is checked before the model's confidence", () => {
      const plan = planRecovery(input({ invoicesSoFar: 2, confidence: 0.2 }), policy());
      expect(plan.summary).toMatch(/лимит счетов/);
    });
  });

  describe("confidence threshold", () => {
    it.each([
      [0.59, "ESCALATE_TO_MANAGER"],
      [0.6, "REISSUE_INVOICE"],
      [1, "REISSUE_INVOICE"],
    ])("confidence %d → %s", (c, action) => {
      expect(planRecovery(input({ confidence: c }), policy()).action).toBe(action);
    });
    it("low confidence escalates even before low wantsToBuy", () => {
      const plan = planRecovery(input({ confidence: 0.3, wantsToBuy: 0.1 }), policy());
      expect(plan.action).toBe("ESCALATE_TO_MANAGER");
      expect(plan.summary).toMatch(/не уверена/);
    });
  });

  describe("wantsToBuy threshold", () => {
    it.each([
      [0.49, "DO_NOT_CONTACT"],
      [0.5, "REISSUE_INVOICE"],
    ])("wantsToBuy %d → %s", (w, action) => {
      expect(planRecovery(input({ wantsToBuy: w }), policy()).action).toBe(action);
    });
    it("low wantsToBuy beats a discount, but an open question still goes to a human", () => {
      // Hesitating because of an unanswered question is not "changed mind": a person answers it.
      expect(planRecovery(input({ choice: "NEEDS_INFO", wantsToBuy: 0.2 }), policy()).action).toBe("ESCALATE_TO_MANAGER");
      expect(planRecovery(input({ choice: "DELIVERY_TERMS", wantsToBuy: 0.4 }), policy()).action).toBe("ESCALATE_TO_MANAGER");
      expect(planRecovery(input({ choice: "PRICE_TOO_HIGH", wantsToBuy: 0.2 }), policy()).action).toBe("DO_NOT_CONTACT");
      expect(planRecovery(input({ choice: "CHANGED_MIND", wantsToBuy: 0.2 }), policy()).action).toBe("DO_NOT_CONTACT");
    });
  });

  describe("requiresHuman", () => {
    it("autoApprove true → reissue does not require a human", () => {
      const plan = planRecovery(input({ choice: "PRICE_TOO_HIGH" }), policy({ autoApprove: true }));
      expect(plan.requiresHuman).toBe(false);
      expect(plan.summary).not.toMatch(/подтверждение/);
    });
    it("autoApprove true → ESCALATE still requires a human", () => {
      expect(planRecovery(input({ confidence: 0.1 }), policy({ autoApprove: true })).requiresHuman).toBe(true);
    });
    it("autoApprove false → always true", () => {
      for (const p of [input(), input({ askedNotToContact: 0.9 }), input({ orderAgeMinutes: 1 })]) {
        expect(planRecovery(p, policy()).requiresHuman).toBe(true);
      }
    });
    it("autoApprove true → WAIT / DO_NOT_CONTACT do not require a human", () => {
      expect(planRecovery(input({ orderAgeMinutes: 1 }), policy({ autoApprove: true })).requiresHuman).toBe(false);
      expect(planRecovery(input({ askedNotToContact: 0.9 }), policy({ autoApprove: true })).requiresHuman).toBe(false);
    });
  });

  describe("invalid model output never produces an invoice", () => {
    const bad: [string, RecoveryDecisionInput][] = [
      ["NaN wantsToBuy", input({ wantsToBuy: NaN })],
      ["wantsToBuy > 1", input({ wantsToBuy: 1.5 })],
      ["negative askedNotToContact", input({ askedNotToContact: -0.1 })],
      ["confidence > 1", { ...input(), reason: { ...input().reason, confidence: 2 } }],
      ["unknown reason", { ...input(), reason: { ...input().reason, choice: "GIVE_90_PERCENT" as RecoveryReason } }],
      ["missing probability", { ...input(), reason: { ...input().reason, probabilities: { DISTRACTED: 1 } as Record<RecoveryReason, number> } }],
      ["Infinity urgency", input({ urgency: Infinity })],
      ["negative age", input({ orderAgeMinutes: -5 })],
      ["fractional invoices", input({ invoicesSoFar: 0.5 })],
    ];
    it.each(bad)("%s → ESCALATE_TO_MANAGER, full amount", (_name, inp) => {
      const plan = planRecovery(inp, policy({ autoApprove: true }));
      expect(plan.action).toBe("ESCALATE_TO_MANAGER");
      expect(plan.discountPercent).toBe(0);
      expect(plan.newAmountMinor).toBe(inp.amountMinor);
      expect(plan.requiresHuman).toBe(true);
      expect(failed(plan)).toContain("model_output");
    });
  });

  it("throws on an invalid amount (amounts come from order terms, a bug otherwise)", () => {
    expect(() => planRecovery(input({ amountMinor: -1 }), policy())).toThrow();
    expect(() => planRecovery(input({ amountMinor: 10.5 }), policy())).toThrow();
  });

  it("newAmountMinor is always an integer within [0, amountMinor] (sweep)", () => {
    for (const amount of [0, 1, 99, 100, 101, 12_345, 350_000, 9_999_999]) {
      for (const pct of [0, 1, 5, 7.5, 10, 33.33, 50]) {
        for (const choice of RECOVERY_REASONS) {
          const plan = planRecovery(input({ choice, amountMinor: amount }), policy({ maxDiscountPercent: pct, discountOnlyForReasons: [...RECOVERY_REASONS] }));
          expect(Number.isSafeInteger(plan.newAmountMinor)).toBe(true);
          expect(plan.newAmountMinor).toBeLessThanOrEqual(amount);
          expect(plan.newAmountMinor).toBeGreaterThanOrEqual(0);
          if (plan.action !== "REISSUE_WITH_DISCOUNT") {
            expect(plan.discountPercent).toBe(0);
            expect(plan.newAmountMinor).toBe(amount);
          } else {
            expect(plan.discountPercent).toBe(pct);
            expect(plan.newAmountMinor).toBe(applyDiscount(amount, pct));
          }
        }
      }
    }
  });

  it("is deterministic and does not mutate its inputs", () => {
    const inp = input({ choice: "PRICE_TOO_HIGH" });
    const pol = policy();
    const snapshot = JSON.stringify([inp, pol]);
    expect(planRecovery(inp, pol)).toEqual(planRecovery(inp, pol));
    expect(JSON.stringify([inp, pol])).toBe(snapshot);
  });
});
