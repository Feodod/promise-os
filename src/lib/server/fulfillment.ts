import "server-only";
import { ApiError } from "./context";
import { nowIso, tx } from "./db";
import { agentActions, agentRuns, promises, timeline, type AgentAction, type Merchant, type PromiseRecord } from "./repo";
import { llm } from "./llm/provider";
import { recoverySystemPrompt } from "./agent/prompts";
import { redact } from "./security";
import { assertTransition, MONITORED_STATUSES, statusAfterDelivered } from "@/lib/domain/promise-state";
import { chooseRecovery, evaluateRecovery, type PolicyVerdict, type RecoveryOption } from "@/lib/domain/policy";
import { RecoveryProposalSchema, type RecoveryProposalLlm } from "@/lib/domain/schemas";
import { addMinutes, formatLocal } from "@/lib/domain/time";
import { formatMoney } from "@/lib/domain/money";
import type { PromiseStatus } from "@/lib/domain/types";

/**
 * Fulfillment for the MVP uses a Demo Delivery Adapter. Every delivery fact it produces is marked
 * SIMULATED. Policy checks and state transitions around it are real application logic (LIVE APP).
 */

function add(merchant: Merchant, promiseId: string, eventType: string, source: "LIVE_APP" | "SIMULATED" | "HUMAN" | "LLM", title: string, metadata?: Record<string, unknown>) {
  const actor = { LIVE_APP: "PROMISE.OS", SIMULATED: "Demo Delivery Adapter", HUMAN: "Сотрудник", LLM: "ИИ-агент" }[source];
  timeline.add({ merchantId: merchant.id, promiseId, eventType, source, actor, title, metadata });
}

function move(merchant: Merchant, p: PromiseRecord, to: PromiseStatus, patch: Parameters<typeof promises.update>[3] = {}) {
  assertTransition(p.status, to);
  if (!promises.update(merchant.id, p.id, p.status, { ...patch, status: to })) {
    throw new ApiError(409, "CONCURRENT_UPDATE", "Статус Promise изменился параллельно — обновите страницу");
  }
  return promises.get(merchant.id, p.id)!;
}

export function startMonitoring(merchant: Merchant, promiseId: string, from: "PAID" | "APPROVED") {
  const p = promises.get(merchant.id, promiseId);
  if (!p || p.status !== from) return;
  if (from === "APPROVED" && p.paymentMode !== "DEMO_NO_PAYMENT") throw new ApiError(409, "NOT_PAID", "Исполнение начинается только после оплаты");
  tx(() => {
    move(merchant, p, "FULFILLMENT_MONITORING");
    add(merchant, p.id, "fulfillment_started", "LIVE_APP", "Promise на контроле исполнения");
    add(
      merchant,
      p.id,
      "courier_assigned",
      "SIMULATED",
      `Заказ передан в ${p.delivery.provider}. Прогноз ETA: ${formatLocal(p.delivery.etaIso, merchant.timezone)} (прогноз, не факт)`,
      { etaIso: p.delivery.etaIso },
    );
  });
}

/**
 * Explicit demo order without any payment (for rehearsing the complex case when no MCP token is set).
 * It never becomes PAID; every screen shows "DEMO · БЕЗ ОПЛАТЫ".
 */
export function startDemoOrderWithoutPayment(merchant: Merchant, promiseId: string) {
  if (!merchant.config.features.demoOrdersWithoutPayment) throw new ApiError(403, "DISABLED", "Демо-заказы отключены");
  const p = promises.get(merchant.id, promiseId);
  if (!p) throw new ApiError(404, "NOT_FOUND", "Promise не найден");
  if (p.status !== "APPROVED") throw new ApiError(409, "NOT_APPROVED", "Сначала нужно согласие покупателя");
  tx(() => {
    promises.update(merchant.id, p.id, "APPROVED", { paymentMode: "DEMO_NO_PAYMENT" });
    add(merchant, p.id, "demo_order", "SIMULATED", "DEMO-заказ без оплаты: платёж НЕ создавался, статус PAID не ставится");
  });
  startMonitoring(merchant, promiseId, "APPROVED");
}

/** Options offered by the demo logistics adapter for the current situation (all SIMULATED). */
export function deliveryAlternatives(p: PromiseRecord, params: { altExtraCostMinor: number; nowIso: string }): RecoveryOption[] {
  const deadline = p.deadlineAt;
  const now = Date.parse(params.nowIso);
  const fastEta = deadline ? new Date(Math.max(now + 30 * 60_000, Date.parse(deadline) - 15 * 60_000)).toISOString() : addMinutes(params.nowIso, 45);
  return [
    { id: "keep", label: `Оставить текущего курьера (${p.delivery.provider})`, action: "keep_current", provider: p.delivery.provider, etaIso: p.delivery.etaIso, extraCostMinor: 0, changesItem: false, changesPrice: false },
    { id: "express-courier", label: "Заменить на экспресс-курьера Demo Express", action: "replace_delivery_provider", provider: "Demo Express Courier", etaIso: fastEta, extraCostMinor: params.altExtraCostMinor, changesItem: false, changesPrice: false },
    {
      id: "substitute-ready-item",
      label: "Заменить товар на готовый аналог из ближайшей точки",
      action: "substitute_item",
      provider: "Demo Nearby Store",
      etaIso: addMinutes(params.nowIso, 40),
      extraCostMinor: 0,
      changesItem: true,
      changesPrice: false,
    },
  ];
}

export type RiskSimulation = { delayMinutesAfterDeadline: number; altExtraCostMinor: number };

/** Merchant console button "Симулировать задержку". */
export async function simulateDelayAndRecover(merchant: Merchant, promiseId: string, sim: RiskSimulation) {
  let p = promises.get(merchant.id, promiseId);
  if (!p) throw new ApiError(404, "NOT_FOUND", "Promise не найден");
  if (!["FULFILLMENT_MONITORING", "AT_RISK"].includes(p.status)) {
    throw new ApiError(409, "INVALID_STATE", "Симуляция задержки доступна для Promise на контроле исполнения");
  }
  const now = nowIso();
  const base = p.deadlineAt ?? p.delivery.etaIso;
  const newEta = addMinutes(base, Math.max(5, sim.delayMinutesAfterDeadline));
  const late = p.deadlineAt ? Date.parse(newEta) > Date.parse(p.deadlineAt) : true;

  p = tx(() => {
    const cur = promises.get(merchant.id, promiseId)!;
    const delivery = { ...cur.delivery, etaIso: newEta };
    add(merchant, cur.id, "eta_update", "SIMULATED", `Курьер сообщил новый прогноз: ETA ${formatLocal(newEta, merchant.timezone)}`, { etaIso: newEta });
    agentActions.supersedeOpen(merchant.id, cur.id);
    if (cur.status === "FULFILLMENT_MONITORING") {
      const moved = move(merchant, cur, late ? "AT_RISK" : "FULFILLMENT_MONITORING", { delivery });
      if (late) add(merchant, cur.id, "at_risk", "LIVE_APP", `Promise под угрозой: ETA позже срока ${formatLocal(cur.deadlineAt, merchant.timezone)}`);
      return moved;
    }
    promises.update(merchant.id, cur.id, cur.status, { delivery });
    return promises.get(merchant.id, cur.id)!;
  });
  if (!late) return { promise: p, action: null as AgentAction | null };
  return proposeAndMaybeApply(merchant, p, sim.altExtraCostMinor, now);
}

async function proposeAndMaybeApply(merchant: Merchant, p: PromiseRecord, altExtraCostMinor: number, now: string) {
  const options = deliveryAlternatives(p, { altExtraCostMinor, nowIso: now });
  const verdicts = new Map<string, PolicyVerdict>();
  for (const o of options) {
    verdicts.set(o.id, evaluateRecovery({ policy: merchant.policy, option: o, deadlineIso: p.deadlineAt, nowIso: now, rescueSpentMinor: p.rescueSpentMinor, timezone: merchant.timezone }));
  }

  // The LLM ranks verified options. It cannot change costs, ETAs or the policy verdict.
  let proposal: RecoveryProposalLlm | null = null;
  let llmNote = "";
  const status = llm();
  if (status.provider) {
    const started = Date.now();
    const messages = [
      {
        role: "user" as const,
        content: `Promise ${p.code}. Цель покупателя: ${p.goal}. Приоритет: ${p.priority}. Срок: ${p.deadlineAt ?? "не задан"}.
OPTIONS_JSON: ${JSON.stringify(
          options.map((o) => ({
            id: o.id,
            label: o.label,
            action: o.action,
            etaIso: o.etaIso,
            extraCostMinor: o.extraCostMinor,
            paidBy: "магазин",
            changesItem: o.changesItem,
            meetsDeadline: p.deadlineAt ? Date.parse(o.etaIso) <= Date.parse(p.deadlineAt) : true,
          })),
        )}`,
      },
    ];
    try {
      proposal = await status.provider.structured({ system: recoverySystemPrompt(), messages, schema: RecoveryProposalSchema, schemaName: "RecoveryProposal", task: "recovery" });
      agentRuns.add({ merchantId: merchant.id, promiseId: p.id, conversationId: null, kind: "recovery", provider: status.provider.id, model: status.provider.model, inputRedacted: redact(JSON.stringify(messages)), output: proposal, status: "OK", error: null, latencyMs: Date.now() - started });
    } catch (e) {
      llmNote = `LLM недоступна (${e instanceof Error ? e.message : String(e)}) — выбор сделан только по правилам`;
      agentRuns.add({ merchantId: merchant.id, promiseId: p.id, conversationId: null, kind: "recovery", provider: status.provider.id, model: status.provider.model, inputRedacted: redact(JSON.stringify(messages)), output: null, status: "ERROR", error: llmNote, latencyMs: Date.now() - started });
    }
  } else {
    llmNote = "LLM не настроена — выбор сделан только по правилам";
  }

  const picked = chooseRecovery(options, verdicts, proposal?.selectedOptionId ?? null);
  const proposalJson = {
    options: options.map((o) => ({ ...o, verdict: verdicts.get(o.id) })),
    llm: proposal,
    llmNote: llmNote || null,
    selectedOptionId: picked.option?.id ?? null,
  };
  if (proposal) {
    add(merchant, p.id, "agent_proposal", "LLM", `Агент предлагает: ${options.find((o) => o.id === proposal!.selectedOptionId)?.label ?? "нет подходящего варианта"}. ${proposal.reason}`);
    const llmVerdict = proposal.selectedOptionId ? verdicts.get(proposal.selectedOptionId) : undefined;
    if (proposal.selectedOptionId && proposal.selectedOptionId !== picked.option?.id && llmVerdict) {
      add(merchant, p.id, "policy_override", "LIVE_APP", `Policy Engine не принял вариант модели (${llmVerdict.decision}): ${llmVerdict.checks.filter((c) => !c.pass).map((c) => c.detail).join("; ") || llmVerdict.summary}`);
    }
  }

  if (!picked.option || !picked.verdict) {
    const action = agentActions.add({ merchantId: merchant.id, promiseId: p.id, actionType: "recovery", proposal: proposalJson, policyVerdict: null, decision: "NO_VALID_OPTION", approvalRequired: true, status: "AWAITING_HUMAN" });
    const moved = tx(() => {
      const r = move(merchant, p, "AWAITING_HUMAN");
      add(merchant, p.id, "escalated", "LIVE_APP", "Policy Engine: ни один вариант не проходит правила — нужен сотрудник");
      return r;
    });
    return { promise: moved, action };
  }

  const { option, verdict } = picked;
  if (verdict.decision === "AUTO_APPROVE") {
    const action = agentActions.add({ merchantId: merchant.id, promiseId: p.id, actionType: "recovery", proposal: proposalJson, policyVerdict: verdict, decision: verdict.decision, approvalRequired: false, status: "AUTO_APPLIED" });
    const moved = tx(() => {
      const proposed = move(merchant, p, "RECOVERY_PROPOSED");
      add(merchant, p.id, "policy_pass", "LIVE_APP", `Policy Engine: разрешено автономно — ${verdict.summary}`, { checks: verdict.checks });
      return applyOption(merchant, proposed, option, "ИИ-агент (в рамках политики)");
    });
    return { promise: moved, action };
  }

  const action = agentActions.add({ merchantId: merchant.id, promiseId: p.id, actionType: "recovery", proposal: proposalJson, policyVerdict: verdict, decision: verdict.decision, approvalRequired: true, status: "AWAITING_HUMAN" });
  const moved = tx(() => {
    const r = move(merchant, p, "AWAITING_HUMAN");
    add(merchant, p.id, "policy_escalate", "LIVE_APP", `Policy Engine: ${verdict.summary} Агент не действует сам и ждёт сотрудника.`, { checks: verdict.checks });
    return r;
  });
  return { promise: moved, action };
}

function applyOption(merchant: Merchant, p: PromiseRecord, option: RecoveryOption, by: string): PromiseRecord {
  const delivery = { ...p.delivery, provider: option.provider, etaIso: option.etaIso };
  const updated = move(merchant, p, "FULFILLMENT_MONITORING", { delivery, rescueSpentMinor: p.rescueSpentMinor + option.extraCostMinor });
  add(
    merchant,
    p.id,
    "recovery_applied",
    "SIMULATED",
    `${option.label}: новый ETA ${formatLocal(option.etaIso, merchant.timezone)}, доплата ${formatMoney(option.extraCostMinor)} за счёт магазина (применено demo adapter, решение: ${by})`,
    { optionId: option.id, extraCostMinor: option.extraCostMinor },
  );
  return updated;
}

/** Staff approves or rejects an escalated recovery action. */
export function staffDecideRecovery(merchant: Merchant, actionId: string, decision: "approve" | "reject", note: string | null) {
  const action = agentActions.get(merchant.id, actionId);
  if (!action || action.actionType !== "recovery") throw new ApiError(404, "NOT_FOUND", "Действие не найдено");
  if (action.status !== "AWAITING_HUMAN") throw new ApiError(409, "INVALID_STATE", "Действие уже обработано");
  const p = promises.get(merchant.id, action.promiseId);
  if (!p || p.status !== "AWAITING_HUMAN") throw new ApiError(409, "INVALID_STATE", "Promise не ждёт решения сотрудника");
  const proposal = action.proposal as { options: (RecoveryOption & { verdict: PolicyVerdict })[]; selectedOptionId: string | null };
  const option = proposal.options.find((o) => o.id === proposal.selectedOptionId);

  return tx(() => {
    if (!agentActions.setStatus(merchant.id, actionId, "AWAITING_HUMAN", decision === "approve" ? "APPROVED_APPLIED" : "REJECTED", "staff")) {
      throw new ApiError(409, "INVALID_STATE", "Действие уже обработано");
    }
    if (decision === "approve") {
      if (!option) throw new ApiError(409, "NO_OPTION", "Нет варианта для применения — отклоните или закройте вручную");
      if (option.verdict.decision === "REJECT" || option.verdict.decision === "REQUIRE_BUYER_CONSENT") {
        throw new ApiError(409, "POLICY_FORBIDS", "Этот вариант запрещён политикой или требует согласия покупателя");
      }
      add(merchant, p.id, "staff_approved", "HUMAN", `Сотрудник одобрил вариант сверх лимита: ${option.label} (${formatMoney(option.extraCostMinor)})${note ? ` — ${note}` : ""}`);
      return applyOption(merchant, p, option, "сотрудник");
    }
    add(merchant, p.id, "staff_rejected", "HUMAN", `Сотрудник отклонил предложение агента${note ? `: ${note}` : ""}`);
    return move(merchant, p, "AT_RISK");
  });
}

/** Separate confirmed delivery event — the only way to FULFILLED. */
export function simulateDelivered(merchant: Merchant, promiseId: string) {
  const p = promises.get(merchant.id, promiseId);
  if (!p) throw new ApiError(404, "NOT_FOUND", "Promise не найден");
  if (!MONITORED_STATUSES.includes(p.status) || p.status === "AWAITING_HUMAN") {
    throw new ApiError(409, "INVALID_STATE", "Подтверждение доставки возможно только для Promise на контроле исполнения");
  }
  // Simulated clock: the courier confirms delivery at the current forecast ETA.
  const deliveredAt = p.delivery.etaIso;
  const to = statusAfterDelivered(p.status, deliveredAt, p.deadlineAt);
  return tx(() => {
    add(merchant, p.id, "delivered", "SIMULATED", `Курьер подтвердил вручение в ${formatLocal(deliveredAt, merchant.timezone)}`, { deliveredAt });
    const moved = move(merchant, p, to, { delivery: { ...p.delivery, deliveredAt } });
    add(
      merchant,
      p.id,
      to === "FULFILLED" ? "fulfilled" : "failed_late",
      "LIVE_APP",
      to === "FULFILLED" ? "Promise исполнен: доставлено до срока (по подтверждённому событию)" : "Доставлено позже срока — Promise не исполнен",
    );
    return moved;
  });
}
