import { describe, expect, it } from "vitest";
import { chooseRecovery, evaluateRecovery, type PolicyVerdict, type RecoveryOption } from "@/lib/domain/policy";
import type { MerchantPolicy } from "@/lib/domain/schemas";

const florist: MerchantPolicy = {
  rescueBudgetMinor: 50_000,
  allowedActions: ["replace_delivery_provider", "notify_customer"],
  requireBuyerConsentForItemChange: true,
  requireBuyerConsentForPriceChange: true,
  recoveryApprover: "AGENT_WITHIN_POLICY",
  minLeadMinutes: 90,
  refundsRequireHuman: true,
};

const NOW = "2026-12-05T10:00:00.000Z";
const DEADLINE = "2026-12-05T16:00:00.000Z";

function option(p: Partial<RecoveryOption> = {}): RecoveryOption {
  return {
    id: "express",
    label: "Express courier",
    action: "replace_delivery_provider",
    provider: "Demo Express",
    etaIso: "2026-12-05T15:45:00.000Z",
    extraCostMinor: 45_000,
    changesItem: false,
    changesPrice: false,
    ...p,
  };
}

function verdict(o: RecoveryOption, policy: MerchantPolicy = florist, rescueSpentMinor = 0, deadlineIso: string | null = DEADLINE) {
  return evaluateRecovery({ policy, option: o, deadlineIso, nowIso: NOW, rescueSpentMinor });
}

describe("Policy Engine: evaluateRecovery", () => {
  it("450 ₽ within the 500 ₽ rescue budget → AUTO_APPROVE, all checks pass", () => {
    const v = verdict(option());
    expect(v.decision).toBe("AUTO_APPROVE");
    expect(v.checks).toHaveLength(5);
    expect(v.checks.every((c) => c.pass)).toBe(true);
  });

  it("exactly the budget (500 ₽) is still within budget", () => {
    expect(verdict(option({ extraCostMinor: 50_000 })).decision).toBe("AUTO_APPROVE");
  });

  it("650 ₽ over budget → REQUIRE_HUMAN", () => {
    const v = verdict(option({ extraCostMinor: 65_000 }));
    expect(v.decision).toBe("REQUIRE_HUMAN");
    expect(v.checks.filter((c) => !c.pass).map((c) => c.name)).toEqual(["Доплата в пределах лимита магазина"]);
  });

  it("budget already partly spent on this Promise counts", () => {
    expect(verdict(option({ extraCostMinor: 45_000 }), florist, 10_000).decision).toBe("REQUIRE_HUMAN");
    expect(verdict(option({ extraCostMinor: 40_000 }), florist, 10_000).decision).toBe("AUTO_APPROVE");
    // Overspent budget never goes negative.
    expect(verdict(option({ extraCostMinor: 0 }), florist, 90_000).decision).toBe("AUTO_APPROVE");
  });

  it("action not allowed by the merchant → REJECT (even if free)", () => {
    const v = verdict(option({ action: "upgrade_delivery_speed", extraCostMinor: 0 }));
    expect(v.decision).toBe("REJECT");
    expect(v.checks[0].pass).toBe(false);
  });

  it("option that misses the deadline → REJECT", () => {
    expect(verdict(option({ etaIso: "2026-12-05T16:00:01.000Z" })).decision).toBe("REJECT");
    // ETA in the past is also rejected.
    expect(verdict(option({ etaIso: "2026-12-05T09:00:00.000Z" })).decision).toBe("REJECT");
    // ETA exactly at the deadline is fine.
    expect(verdict(option({ etaIso: DEADLINE })).decision).toBe("AUTO_APPROVE");
  });

  it("malformed ETA without a deadline → REJECT", () => {
    expect(verdict(option({ etaIso: "not-a-date" }), florist, 0, null).decision).toBe("REJECT");
  });

  // Regression: the deterministic Policy Engine never throws on bad adapter data.
  it("malformed ETA with a deadline → REJECT", () => {
    expect(verdict(option({ etaIso: "not-a-date" })).decision).toBe("REJECT");
  });

  it("no deadline: any future ETA meets it", () => {
    expect(verdict(option({ etaIso: "2026-12-07T10:00:00.000Z" }), florist, 0, null).decision).toBe("AUTO_APPROVE");
    expect(verdict(option({ etaIso: "2026-12-04T10:00:00.000Z" }), florist, 0, null).decision).toBe("REJECT");
  });

  it("item change → REQUIRE_BUYER_CONSENT (beats over-budget)", () => {
    expect(verdict(option({ changesItem: true })).decision).toBe("REQUIRE_BUYER_CONSENT");
    expect(verdict(option({ changesItem: true, extraCostMinor: 99_000 })).decision).toBe("REQUIRE_BUYER_CONSENT");
    expect(verdict(option({ changesPrice: true })).decision).toBe("REQUIRE_BUYER_CONSENT");
    const lax = { ...florist, requireBuyerConsentForItemChange: false };
    expect(verdict(option({ changesItem: true }), lax).decision).toBe("AUTO_APPROVE");
  });

  it("disallowed action wins over item change (REJECT, not consent)", () => {
    expect(verdict(option({ action: "substitute_item", changesItem: true, extraCostMinor: 0 })).decision).toBe("REJECT");
  });

  it("STAFF_ALWAYS → REQUIRE_HUMAN even within budget", () => {
    const v = verdict(option({ extraCostMinor: 1 }), { ...florist, recoveryApprover: "STAFF_ALWAYS" });
    expect(v.decision).toBe("REQUIRE_HUMAN");
    expect(v.checks.find((c) => c.name.includes("сам"))?.pass).toBe(false);
  });

  it("keep_current is always an allowed action", () => {
    expect(verdict(option({ action: "keep_current", extraCostMinor: 0 })).decision).toBe("AUTO_APPROVE");
  });
});

describe("Policy Engine: chooseRecovery", () => {
  function verdicts(options: RecoveryOption[], policy: MerchantPolicy = florist) {
    return new Map<string, PolicyVerdict>(options.map((o) => [o.id, verdict(o, policy)]));
  }

  const autoCheap = option({ id: "auto-cheap", extraCostMinor: 10_000 });
  const autoPricier = option({ id: "auto-pricier", extraCostMinor: 40_000 });
  const human = option({ id: "human", extraCostMinor: 80_000 });
  const rejected = option({ id: "rejected", action: "substitute_item", extraCostMinor: 0 });
  const keep = option({ id: "keep", action: "keep_current", extraCostMinor: 0 });

  it("LLM preference cannot upgrade a REQUIRE_HUMAN option over an AUTO_APPROVE one", () => {
    const opts = [human, autoPricier];
    const r = chooseRecovery(opts, verdicts(opts), "human");
    expect(r.option?.id).toBe("auto-pricier");
    expect(r.verdict?.decision).toBe("AUTO_APPROVE");
  });

  it("LLM preference breaks ties among same-verdict options", () => {
    const opts = [autoCheap, autoPricier];
    expect(chooseRecovery(opts, verdicts(opts), "auto-pricier").option?.id).toBe("auto-pricier");
    expect(chooseRecovery(opts, verdicts(opts), "auto-cheap").option?.id).toBe("auto-cheap");
  });

  it("without preference the cheapest same-verdict option wins", () => {
    const opts = [autoPricier, autoCheap];
    expect(chooseRecovery(opts, verdicts(opts), null).option?.id).toBe("auto-cheap");
    expect(chooseRecovery(opts, verdicts(opts), "unknown-id").option?.id).toBe("auto-cheap");
  });

  it("REJECT options and keep_current are never chosen, even if the LLM prefers them", () => {
    const opts = [keep, rejected, human];
    const r = chooseRecovery(opts, verdicts(opts), "rejected");
    expect(r.option?.id).toBe("human");
    expect(r.verdict?.decision).toBe("REQUIRE_HUMAN");
    expect(chooseRecovery(opts, verdicts(opts), "keep").option?.id).toBe("human");
  });

  it("nothing acceptable → null", () => {
    const opts = [keep, rejected];
    expect(chooseRecovery(opts, verdicts(opts), "rejected")).toEqual({ option: null, verdict: null });
  });
});
