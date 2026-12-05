import type { AutonomousAction, MerchantPolicy } from "./schemas";
import { formatMoney } from "./money";
import { formatLocal } from "./time";

/**
 * Deterministic Policy Engine. The LLM may *propose* an option; only this code decides
 * whether the agent may apply it autonomously, must ask a human, or must not do it at all.
 */

export type RecoveryOption = {
  id: string;
  label: string;
  action: AutonomousAction | "keep_current";
  provider: string;
  etaIso: string;
  extraCostMinor: number;
  changesItem: boolean;
  changesPrice: boolean;
};

export type PolicyCheck = { name: string; pass: boolean; detail: string };

export type PolicyDecision = "AUTO_APPROVE" | "REQUIRE_HUMAN" | "REQUIRE_BUYER_CONSENT" | "REJECT";

export type PolicyVerdict = {
  decision: PolicyDecision;
  checks: PolicyCheck[];
  summary: string;
};

export type PolicyInput = {
  policy: MerchantPolicy;
  option: RecoveryOption;
  deadlineIso: string | null;
  nowIso: string;
  /** Rescue budget already spent on this Promise. */
  rescueSpentMinor: number;
  /** Merchant timezone, only for human-readable check details. */
  timezone?: string;
};

export function evaluateRecovery(input: PolicyInput): PolicyVerdict {
  const { policy, option, deadlineIso, nowIso, rescueSpentMinor } = input;
  const tz = input.timezone ?? "Europe/Moscow";
  const checks: PolicyCheck[] = [];

  const actionAllowed = option.action === "keep_current" || policy.allowedActions.includes(option.action);
  checks.push({
    name: "Действие разрешено политикой",
    pass: actionAllowed,
    detail: actionAllowed
      ? `«${option.action}» есть в списке разрешённых`
      : `«${option.action}» не входит в разрешённые: ${policy.allowedActions.join(", ") || "—"}`,
  });

  const etaMs = Date.parse(option.etaIso);
  const etaValid = Number.isFinite(etaMs) && etaMs >= Date.parse(nowIso);
  const meetsDeadline = deadlineIso ? etaValid && etaMs <= Date.parse(deadlineIso) : etaValid;
  checks.push({
    name: "Срок покупателя соблюдается",
    pass: meetsDeadline,
    detail: deadlineIso
      ? etaValid
        ? `ETA ${formatLocal(option.etaIso, tz)} ${meetsDeadline ? "≤" : ">"} срок ${formatLocal(deadlineIso, tz)}`
        : "ETA некорректна или в прошлом"
      : etaValid
        ? "Дедлайн не задан, ETA в будущем"
        : "ETA некорректна или в прошлом",
  });

  const remaining = Math.max(0, policy.rescueBudgetMinor - rescueSpentMinor);
  const withinBudget = option.extraCostMinor <= remaining;
  checks.push({
    name: "Доплата в пределах лимита магазина",
    pass: withinBudget,
    detail: `${formatMoney(option.extraCostMinor)} ${withinBudget ? "≤" : ">"} доступно ${formatMoney(remaining)} (лимит ${formatMoney(policy.rescueBudgetMinor)})`,
  });

  const needsBuyerConsent =
    (option.changesItem && policy.requireBuyerConsentForItemChange) ||
    (option.changesPrice && policy.requireBuyerConsentForPriceChange);
  checks.push({
    name: "Не меняет товар и цену для покупателя",
    pass: !needsBuyerConsent,
    detail: needsBuyerConsent ? "Изменение условий требует нового согласия покупателя" : "Условия покупателя не меняются",
  });

  const staffAlways = policy.recoveryApprover === "STAFF_ALWAYS";
  checks.push({
    name: "Магазин разрешил агенту действовать сам",
    pass: !staffAlways,
    detail: staffAlways ? "Политика: каждое решение подтверждает сотрудник" : "Политика: агент действует в пределах правил",
  });

  let decision: PolicyDecision;
  let summary: string;
  if (!actionAllowed) {
    decision = "REJECT";
    summary = "Действие запрещено политикой магазина — агент его не выполняет.";
  } else if (!meetsDeadline) {
    decision = "REJECT";
    summary = "Вариант не спасает срок — применять бессмысленно.";
  } else if (needsBuyerConsent) {
    decision = "REQUIRE_BUYER_CONSENT";
    summary = "Вариант меняет условия покупки — нужно новое согласие покупателя.";
  } else if (!withinBudget) {
    decision = "REQUIRE_HUMAN";
    summary = "Доплата превышает лимит — нужно решение сотрудника.";
  } else if (staffAlways) {
    decision = "REQUIRE_HUMAN";
    summary = "По политике решение подтверждает сотрудник.";
  } else {
    decision = "AUTO_APPROVE";
    summary = "Все проверки пройдены — агент может применить вариант сам.";
  }
  return { decision, checks, summary };
}

/**
 * Pick the best option the policy allows. The LLM's preference is used only as a tie-breaker
 * among options with the same verdict; it can never upgrade a verdict.
 */
export function chooseRecovery(
  options: RecoveryOption[],
  verdicts: Map<string, PolicyVerdict>,
  llmPreferredId: string | null,
): { option: RecoveryOption | null; verdict: PolicyVerdict | null } {
  const rank: Record<PolicyDecision, number> = {
    AUTO_APPROVE: 0,
    REQUIRE_HUMAN: 1,
    REQUIRE_BUYER_CONSENT: 2,
    REJECT: 3,
  };
  const candidates = options
    .filter((o) => o.action !== "keep_current")
    .map((o) => ({ o, v: verdicts.get(o.id)! }))
    .filter((x) => x.v && x.v.decision !== "REJECT")
    .sort((a, b) => {
      const r = rank[a.v.decision] - rank[b.v.decision];
      if (r !== 0) return r;
      if (a.o.id === llmPreferredId) return -1;
      if (b.o.id === llmPreferredId) return 1;
      return a.o.extraCostMinor - b.o.extraCostMinor;
    });
  const best = candidates[0];
  return best ? { option: best.o, verdict: best.v } : { option: null, verdict: null };
}
