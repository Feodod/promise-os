import "server-only";
import { ApiError } from "./context";
import { nowIso, tx } from "./db";
import { env } from "./env";
import { agentActions, agentRuns, integrations, payments, promises, timeline, type AgentAction, type Merchant, type PromiseRecord } from "./repo";
import { capabilitiesFromIntegration, resolveConnection } from "./mcp/yookassa";
import { llm } from "./llm/provider";
import { recoverySystemPrompt } from "./agent/prompts";
import { redact } from "./security";
import { freshDeliveryEtaIso, orderReadyAtIso } from "./promise-service";
import { assertTransition, statusAfterDelivered } from "@/lib/domain/promise-state";
import { chooseRecovery, evaluateRecovery, type PolicyVerdict, type RecoveryOption } from "@/lib/domain/policy";
import { RecoveryProposalSchema, type RecoveryProposalLlm } from "@/lib/domain/schemas";
import { addMinutes, formatLocal } from "@/lib/domain/time";
import { formatMoney } from "@/lib/domain/money";
import type { PromiseStatus } from "@/lib/domain/types";

/**
 * Fulfillment for the MVP uses a Demo Delivery Adapter. Every delivery fact it produces is marked
 * SIMULATED. Policy checks and state transitions around it are real application logic (LIVE APP).
 */

/** Extra cost of the demo express courier when a risk is detected by the app itself (not by a staff simulation). */
const DEFAULT_ALT_EXTRA_COST_MINOR = 45_000;

/** The demo express courier needs at least this long from pickup (or from booking, if the order is ready). */
const EXPRESS_MIN_MINUTES = 30;

/** Statuses where a delivery event may close the Promise (AWAITING_HUMAN first needs the staff decision). */
const DELIVERABLE_STATUSES: PromiseStatus[] = ["FULFILLMENT_MONITORING", "AT_RISK", "RECOVERY_PROPOSED"];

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

/**
 * Hand the order to delivery. The ETA is recomputed from *now*: the creation-time forecast is stale if the
 * buyer approved or paid later. If the fresh ETA already misses the deadline, the Promise goes straight to
 * AT_RISK and the Policy Engine picks a recovery (rules only, no LLM wait, so this stays synchronous).
 */
export function startMonitoring(merchant: Merchant, promiseId: string, from: "PAID" | "APPROVED") {
  const p = promises.get(merchant.id, promiseId);
  if (!p || p.status !== from) return;
  if (from === "APPROVED" && p.paymentMode !== "DEMO_NO_PAYMENT") throw new ApiError(409, "NOT_PAID", "Исполнение начинается только после оплаты");
  const now = nowIso();
  const etaIso = freshDeliveryEtaIso(merchant, p, now);
  // Preparation starts now; recovery options must not promise a courier before the order is ready.
  const readyAtIso = orderReadyAtIso(merchant, p, now);
  const late = p.deadlineAt ? Date.parse(etaIso) > Date.parse(p.deadlineAt) : false;
  tx(() => {
    const monitored = move(merchant, p, "FULFILLMENT_MONITORING", { delivery: { ...p.delivery, etaIso } });
    add(merchant, p.id, "fulfillment_started", "LIVE_APP", "Promise на контроле исполнения", { readyAtIso });
    add(
      merchant,
      p.id,
      "courier_assigned",
      "SIMULATED",
      `Заказ передан в ${p.delivery.provider}. Прогноз ETA: ${formatLocal(etaIso, merchant.timezone)} (прогноз, не факт)`,
      { etaIso },
    );
    if (!late) return;
    const atRisk = move(merchant, monitored, "AT_RISK");
    add(merchant, p.id, "at_risk", "LIVE_APP", `Promise под угрозой с начала исполнения: прогноз ETA ${formatLocal(etaIso, merchant.timezone)} позже срока ${formatLocal(p.deadlineAt, merchant.timezone)}`);
    decideRecovery(merchant, atRisk, {
      altExtraCostMinor: DEFAULT_ALT_EXTRA_COST_MINOR,
      proposal: null,
      llmNote: "Риск выявлен при старте исполнения — выбор сделан только по правилам",
    });
  });
}

/**
 * Explicit demo order without any payment (for rehearsing the complex case when no MCP token is set).
 * It never becomes PAID; every screen shows "DEMO · БЕЗ ОПЛАТЫ".
 */
export function startDemoOrderWithoutPayment(merchant: Merchant, promiseId: string) {
  if (env().APP_MODE !== "demo") throw new ApiError(403, "DEMO_ONLY", "Демо-заказ без оплаты доступен только в демо-режиме");
  if (!merchant.config.features.demoOrdersWithoutPayment) throw new ApiError(403, "DISABLED", "Демо-заказы отключены");
  const p = promises.get(merchant.id, promiseId);
  if (!p) throw new ApiError(404, "NOT_FOUND", "Promise не найден");
  if (p.status !== "APPROVED") throw new ApiError(409, "NOT_APPROVED", "Сначала нужно согласие покупателя");
  // Defence in depth (the route also runs a fresh tools/list): never for a tenant whose last discovery showed live checkout.
  const conn = resolveConnection(merchant.id);
  if (capabilitiesFromIntegration(integrations.getMcp(merchant.id), conn.ok, null).liveCheckout) {
    throw new ApiError(409, "LIVE_AVAILABLE", "Live-оплата через MCP доступна — демо-заказ без оплаты не нужен");
  }
  // A payment attempt may exist at the provider: this Promise is settled through payment or reconciliation only.
  if (payments.listByPromise(merchant.id, p.id).length > 0) {
    throw new ApiError(409, "PAYMENT_EXISTS", "Для этого Promise уже создавался платёж — демо-заказ без оплаты невозможен");
  }
  tx(() => {
    if (!promises.update(merchant.id, p.id, "APPROVED", { paymentMode: "DEMO_NO_PAYMENT" })) {
      throw new ApiError(409, "CONCURRENT_UPDATE", "Статус Promise изменился параллельно — обновите страницу");
    }
    add(merchant, p.id, "demo_order", "SIMULATED", "DEMO-заказ без оплаты: платёж НЕ создавался, статус PAID не ставится");
  });
  startMonitoring(merchant, promiseId, "APPROVED");
}

/** When the order is ready for pickup: recorded when monitoring started (preparation began then). */
function readyAtFor(merchant: Merchant, p: PromiseRecord, now: string): string {
  const started = timeline.forPromise(merchant.id, p.id).find((e) => e.eventType === "fulfillment_started");
  const recorded = (started?.metadata as { readyAtIso?: unknown } | null)?.readyAtIso;
  if (typeof recorded === "string" && Number.isFinite(Date.parse(recorded))) return recorded;
  return started ? orderReadyAtIso(merchant, p, started.occurredAt) : now;
}

/**
 * Options offered by the demo logistics adapter for the current situation (all SIMULATED).
 * A replacement courier can pick the order up only once it is ready (`readyAtIso`, defaults to now).
 */
export function deliveryAlternatives(p: PromiseRecord, params: { altExtraCostMinor: number; nowIso: string; readyAtIso?: string }): RecoveryOption[] {
  const deadline = p.deadlineAt;
  const pickup = Math.max(Date.parse(params.nowIso), params.readyAtIso ? Date.parse(params.readyAtIso) : 0);
  const fastEta = deadline
    ? new Date(Math.max(pickup + EXPRESS_MIN_MINUTES * 60_000, Date.parse(deadline) - 15 * 60_000)).toISOString()
    : new Date(pickup + 45 * 60_000).toISOString();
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
  const base = p.deadlineAt ?? p.delivery.etaIso;
  const newEta = addMinutes(base, Math.max(5, sim.delayMinutesAfterDeadline));
  const late = p.deadlineAt ? Date.parse(newEta) > Date.parse(p.deadlineAt) : true;

  p = tx(() => {
    const cur = promises.get(merchant.id, promiseId)!;
    const delivery = { ...cur.delivery, etaIso: newEta };
    add(merchant, cur.id, "eta_update", "SIMULATED", `Курьер сообщил новый прогноз: ETA ${formatLocal(newEta, merchant.timezone)}`, { etaIso: newEta });
    // Only stale recovery proposals are replaced; pending refund decisions stay with staff.
    for (const a of agentActions.forPromise(merchant.id, cur.id)) {
      if (a.actionType === "recovery" && (a.status === "PROPOSED" || a.status === "AWAITING_HUMAN")) {
        agentActions.setStatus(merchant.id, a.id, a.status, "SUPERSEDED");
      }
    }
    if (cur.status === "FULFILLMENT_MONITORING") {
      const moved = move(merchant, cur, late ? "AT_RISK" : "FULFILLMENT_MONITORING", { delivery });
      if (late) add(merchant, cur.id, "at_risk", "LIVE_APP", `Promise под угрозой: ETA позже срока ${formatLocal(cur.deadlineAt, merchant.timezone)}`);
      return moved;
    }
    if (!promises.update(merchant.id, cur.id, cur.status, { delivery })) {
      throw new ApiError(409, "CONCURRENT_UPDATE", "Статус Promise изменился параллельно — обновите страницу");
    }
    return promises.get(merchant.id, cur.id)!;
  });
  if (!late) return { promise: p, action: null as AgentAction | null };
  return proposeAndMaybeApply(merchant, p, sim.altExtraCostMinor);
}

async function proposeAndMaybeApply(merchant: Merchant, p: PromiseRecord, altExtraCostMinor: number) {
  const now = nowIso();
  const options = deliveryAlternatives(p, { altExtraCostMinor, nowIso: now, readyAtIso: readyAtFor(merchant, p, now) });

  // The LLM ranks verified options. It cannot change costs, ETAs or the policy verdict.
  let proposal: RecoveryProposalLlm | null = null;
  let llmNote = "";
  const status = llm();
  if (status.provider) {
    const started = Date.now();
    const messages = [
      {
        role: "user" as const,
        content: `Promise ${p.code}. Цель покупателя: ${p.goal}. Приоритет: ${p.priority}. Срок: ${p.deadlineAt ? formatLocal(p.deadlineAt, merchant.timezone) : "не задан"}.
OPTIONS_JSON: ${JSON.stringify(
          options.map((o) => ({
            id: o.id,
            label: o.label,
            action: o.action,
            etaLocal: formatLocal(o.etaIso, merchant.timezone),
            extraCostRub: o.extraCostMinor / 100,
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

  // The Promise may have changed while the LLM was thinking (another delay, an applied rescue):
  // decide only if it is exactly the state the options were built for, from a fresh read, in one tx.
  return tx(() => {
    const cur = promises.get(merchant.id, p.id);
    if (
      !cur ||
      cur.status !== "AT_RISK" ||
      cur.status !== p.status ||
      cur.updatedAt !== p.updatedAt ||
      cur.rescueSpentMinor !== p.rescueSpentMinor ||
      cur.delivery.etaIso !== p.delivery.etaIso
    ) {
      throw new ApiError(409, "CONCURRENT_UPDATE", "Promise изменился, пока агент готовил решение — обновите страницу");
    }
    return decideRecovery(merchant, cur, { altExtraCostMinor, proposal, llmNote });
  });
}

/**
 * Policy Engine decision for an AT_RISK Promise. Must run inside tx() with `cur` read inside it.
 * The agent action is recorded only after the guarded status move succeeded.
 */
function decideRecovery(
  merchant: Merchant,
  cur: PromiseRecord,
  input: { altExtraCostMinor: number; proposal: RecoveryProposalLlm | null; llmNote: string },
): { promise: PromiseRecord; action: AgentAction } {
  const { proposal, llmNote } = input;
  const now = nowIso();
  const readyAtIso = readyAtFor(merchant, cur, now);
  const options = deliveryAlternatives(cur, { altExtraCostMinor: input.altExtraCostMinor, nowIso: now, readyAtIso });
  const verdicts = new Map<string, PolicyVerdict>();
  for (const o of options) {
    verdicts.set(o.id, evaluateRecovery({ policy: merchant.policy, option: o, deadlineIso: cur.deadlineAt, nowIso: now, rescueSpentMinor: cur.rescueSpentMinor, timezone: merchant.timezone }));
  }

  const picked = chooseRecovery(options, verdicts, proposal?.selectedOptionId ?? null);
  const proposalJson = {
    options: options.map((o) => ({ ...o, verdict: verdicts.get(o.id) })),
    llm: proposal,
    llmNote: llmNote || null,
    selectedOptionId: picked.option?.id ?? null,
  };
  if (proposal) {
    add(merchant, cur.id, "agent_proposal", "LLM", `Агент предлагает: ${options.find((o) => o.id === proposal.selectedOptionId)?.label ?? "нет подходящего варианта"}. ${proposal.reason}`);
    const llmVerdict = proposal.selectedOptionId ? verdicts.get(proposal.selectedOptionId) : undefined;
    if (proposal.selectedOptionId && proposal.selectedOptionId !== picked.option?.id && llmVerdict) {
      add(merchant, cur.id, "policy_override", "LIVE_APP", `Policy Engine не принял вариант модели (${llmVerdict.decision}): ${llmVerdict.checks.filter((c) => !c.pass).map((c) => c.detail).join("; ") || llmVerdict.summary}`);
    }
  }

  if (!picked.option || !picked.verdict) {
    const moved = move(merchant, cur, "AWAITING_HUMAN");
    add(merchant, cur.id, "escalated", "LIVE_APP", "Policy Engine: ни один вариант не проходит правила — нужен сотрудник");
    const action = agentActions.add({ merchantId: merchant.id, promiseId: cur.id, actionType: "recovery", proposal: proposalJson, policyVerdict: null, decision: "NO_VALID_OPTION", approvalRequired: true, status: "AWAITING_HUMAN" });
    return { promise: moved, action };
  }

  const { option, verdict } = picked;
  if (verdict.decision === "AUTO_APPROVE") {
    const proposed = move(merchant, cur, "RECOVERY_PROPOSED");
    add(merchant, cur.id, "policy_pass", "LIVE_APP", `Policy Engine: разрешено автономно — ${verdict.summary}`, { checks: verdict.checks });
    const moved = applyOption(merchant, proposed, option, "ИИ-агент (в рамках политики)");
    const action = agentActions.add({ merchantId: merchant.id, promiseId: cur.id, actionType: "recovery", proposal: proposalJson, policyVerdict: verdict, decision: verdict.decision, approvalRequired: false, status: "AUTO_APPLIED" });
    return { promise: moved, action };
  }

  const moved = move(merchant, cur, "AWAITING_HUMAN");
  add(merchant, cur.id, "policy_escalate", "LIVE_APP", `Policy Engine: ${verdict.summary} Агент не действует сам и ждёт сотрудника.`, { checks: verdict.checks });
  const action = agentActions.add({ merchantId: merchant.id, promiseId: cur.id, actionType: "recovery", proposal: proposalJson, policyVerdict: verdict, decision: verdict.decision, approvalRequired: true, status: "AWAITING_HUMAN" });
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

/**
 * Staff approves or rejects an escalated recovery action. Approval re-runs the Policy Engine at the current
 * time and current rescue spend: staff may override only the budget / "staff decides" checks, never a
 * forbidden action, a missed deadline or a change that needs the buyer's consent.
 */
export function staffDecideRecovery(merchant: Merchant, actionId: string, decision: "approve" | "reject", note: string | null) {
  return tx(() => {
    const action = agentActions.get(merchant.id, actionId);
    if (!action || action.actionType !== "recovery") throw new ApiError(404, "NOT_FOUND", "Действие не найдено");
    if (action.status !== "AWAITING_HUMAN") throw new ApiError(409, "INVALID_STATE", "Действие уже обработано");
    const p = promises.get(merchant.id, action.promiseId);
    if (!p || p.status !== "AWAITING_HUMAN") throw new ApiError(409, "INVALID_STATE", "Promise не ждёт решения сотрудника");

    if (decision === "reject") {
      if (!agentActions.setStatus(merchant.id, actionId, "AWAITING_HUMAN", "REJECTED", "staff")) throw new ApiError(409, "INVALID_STATE", "Действие уже обработано");
      add(merchant, p.id, "staff_rejected", "HUMAN", `Сотрудник отклонил предложение агента${note ? `: ${note}` : ""}`);
      return move(merchant, p, "AT_RISK");
    }

    const proposal = action.proposal as { options?: RecoveryOption[]; selectedOptionId?: string | null };
    const stored = proposal.options?.find((o) => o.id === proposal.selectedOptionId);
    if (!stored) throw new ApiError(409, "NO_OPTION", "Нет варианта для применения — отклоните предложение");
    // The stored ETA was forecast at proposal time: ask the adapter again for *now* (same option, same cost).
    const now = nowIso();
    const option = deliveryAlternatives(p, { altExtraCostMinor: stored.extraCostMinor, nowIso: now, readyAtIso: readyAtFor(merchant, p, now) }).find(
      (o) => o.id === stored.id && o.action === stored.action && o.extraCostMinor === stored.extraCostMinor,
    );
    if (!option) throw new ApiError(409, "RECOVERY_STALE", "Вариант больше недоступен у службы доставки. Отклоните предложение и запустите подбор заново");
    const verdict = evaluateRecovery({ policy: merchant.policy, option, deadlineIso: p.deadlineAt, nowIso: now, rescueSpentMinor: p.rescueSpentMinor, timezone: merchant.timezone });
    const failed = verdict.checks.filter((c) => !c.pass).map((c) => c.detail).join("; ");
    if (verdict.decision === "REQUIRE_BUYER_CONSENT") {
      throw new ApiError(409, "POLICY_FORBIDS", "Вариант меняет товар или цену — нужно новое согласие покупателя, сотрудник не может одобрить его сам. Отклоните предложение");
    }
    if (verdict.decision === "REJECT") {
      const forbidden = option.action !== "keep_current" && !merchant.policy.allowedActions.includes(option.action);
      throw new ApiError(
        409,
        forbidden ? "POLICY_FORBIDS" : "RECOVERY_STALE",
        forbidden
          ? `Вариант запрещён политикой магазина: ${failed}. Отклоните предложение`
          : `Вариант больше не спасает срок: ${failed}. Отклоните предложение и запустите подбор заново`,
        { checks: verdict.checks },
      );
    }
    if (!agentActions.setStatus(merchant.id, actionId, "AWAITING_HUMAN", "APPROVED_APPLIED", "staff")) throw new ApiError(409, "INVALID_STATE", "Действие уже обработано");
    const overBudget = verdict.checks.some((c) => c.name.includes("лимит") && !c.pass);
    add(
      merchant,
      p.id,
      "staff_approved",
      "HUMAN",
      `Сотрудник одобрил вариант${overBudget ? " сверх лимита" : ""}: ${option.label} (${formatMoney(option.extraCostMinor)})${note ? ` — ${note}` : ""}`,
      { checks: verdict.checks },
    );
    return applyOption(merchant, p, option, "сотрудник");
  });
}

/** Separate confirmed delivery event — the only way to FULFILLED. */
export function simulateDelivered(merchant: Merchant, promiseId: string) {
  return tx(() => {
    const p = promises.get(merchant.id, promiseId);
    if (!p) throw new ApiError(404, "NOT_FOUND", "Promise не найден");
    if (!DELIVERABLE_STATUSES.includes(p.status)) {
      throw new ApiError(
        409,
        "INVALID_STATE",
        p.status === "AWAITING_HUMAN" ? "Сначала нужно решение сотрудника по предложению агента" : "Подтверждение доставки возможно только для Promise на контроле исполнения",
      );
    }
    // Simulated clock: the courier confirms delivery at the current forecast ETA, never earlier than now.
    const now = nowIso();
    const deliveredAt = Date.parse(p.delivery.etaIso) > Date.parse(now) ? p.delivery.etaIso : now;
    const to = statusAfterDelivered(p.status, deliveredAt, p.deadlineAt);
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
