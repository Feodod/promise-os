import { RECOVERY_REASONS, REASON_DESCRIPTIONS, type RecoveryDecisionInput, type RecoveryReason } from "@/lib/domain/sales-recovery";
import { DecisionError, type DecisionAnswer, type DecisionQuestion, type DecisionResult } from "./types";

/**
 * The Sales Recovery question set, shared by the service (analyzeCase) and the eval runner so that
 * every engine is asked exactly the same questions. Pure — no server-only imports.
 */
export const RECOVERY_QUESTIONS: Record<"reason" | "wants_to_buy" | "asked_not_to_contact" | "urgency", DecisionQuestion> = {
  reason: {
    kind: "choice",
    prompt: "Почему покупатель не оплатил заказ?",
    options: RECOVERY_REASONS.map((id) => ({ id, description: REASON_DESCRIPTIONS[id] })),
  },
  wants_to_buy: { kind: "noul", statement: "Покупатель всё ещё хочет купить этот заказ" },
  asked_not_to_contact: { kind: "noul", statement: "Покупатель прямо попросил больше ему не писать и не беспокоить его" },
  urgency: {
    kind: "score",
    prompt: "Насколько покупателю срочно нужен заказ?",
    scale: [
      { value: 1, description: "совсем не срочно" },
      { value: 2, description: "не срочно" },
      { value: 3, description: "обычная срочность" },
      { value: 4, description: "срочно (нужно сегодня-завтра)" },
      { value: 5, description: "очень срочно, к конкретному времени" },
    ],
  },
};

function pick<K extends DecisionAnswer["kind"]>(answers: Record<string, DecisionAnswer>, key: string, kind: K): Extract<DecisionAnswer, { kind: K }> {
  const a = answers[key];
  if (!a || a.kind !== kind) throw new DecisionError("INVALID_OUTPUT", `Нет ответа ${kind} на вопрос ${key}`);
  return a as Extract<DecisionAnswer, { kind: K }>;
}

/** Map engine answers to the policy input. Order facts (age, invoices, amount) come from our data, never from the model. */
export function toRecoveryDecisionInput(
  result: Pick<DecisionResult, "answers">,
  facts: { orderAgeMinutes: number; invoicesSoFar: number; amountMinor: number },
): RecoveryDecisionInput {
  const reason = pick(result.answers, "reason", "choice");
  const probabilities = Object.fromEntries(RECOVERY_REASONS.map((r) => [r, reason.probabilities[r] ?? 0])) as Record<RecoveryReason, number>;
  return {
    reason: { choice: reason.choice as RecoveryReason, probabilities, confidence: reason.confidence },
    wantsToBuy: pick(result.answers, "wants_to_buy", "noul").noul,
    askedNotToContact: pick(result.answers, "asked_not_to_contact", "noul").noul,
    urgency: pick(result.answers, "urgency", "score").score,
    ...facts,
  };
}
