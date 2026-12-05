import "server-only";
import { ApiError } from "../context";
import { agentRuns, conversations, experiments, type Conversation, type Merchant } from "../repo";
import { redact } from "../security";
import { llm, LlmError, type LlmMessage, type LlmProvider } from "../llm/provider";
import { intentSystemPrompt, rankingSystemPrompt } from "./prompts";
import { searchCatalog, type Candidate } from "./catalog-search";
import { BuyerIntentSchema, RankingSchema, type BuyerIntent } from "@/lib/domain/schemas";
import { majorToMinor } from "@/lib/domain/money";
import { localToUtcIso, nowInZone } from "@/lib/domain/time";

export type Offer = Candidate & { rank: number; reason: string; tradeoffs: string[]; fitScore: number; deadlineIso: string | null };

export type AssistantTurn = {
  conversationId: string;
  reply: string;
  kind: "CLARIFICATION" | "OFFERS" | "NO_MATCH";
  intent: BuyerIntent;
  derived: { budgetMinor: number | null; deadlineIso: string | null; quantity: number; warnings: string[] };
  offers: Offer[];
  rejected: { sku: string; name: string; reason: string }[];
  unverifiableClaims: string[];
  llm: { status: string; label: string };
  messages: Conversation["messages"];
};

const MAX_CLARIFICATIONS = 2;

async function runStructured<T>(
  provider: LlmProvider,
  merchantId: string,
  conversationId: string,
  kind: string,
  req: Parameters<LlmProvider["structured"]>[0] & { schema: import("zod").ZodType<T> },
): Promise<T> {
  const started = Date.now();
  try {
    const out = await provider.structured<T>(req);
    agentRuns.add({
      merchantId,
      promiseId: null,
      conversationId,
      kind,
      provider: provider.id,
      model: provider.model,
      inputRedacted: redact(JSON.stringify(req.messages)).slice(0, 8000),
      output: out,
      status: "OK",
      error: null,
      latencyMs: Date.now() - started,
    });
    return out;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    agentRuns.add({
      merchantId,
      promiseId: null,
      conversationId,
      kind,
      provider: provider.id,
      model: provider.model,
      inputRedacted: redact(JSON.stringify(req.messages)).slice(0, 8000),
      output: null,
      status: "ERROR",
      error: redact(message),
      latencyMs: Date.now() - started,
    });
    if (e instanceof LlmError) {
      throw new ApiError(e.code === "NOT_CONFIGURED" ? 503 : 502, `LLM_${e.code}`, `Языковая модель недоступна: ${e.message}`);
    }
    throw e;
  }
}

/** Server-side normalisation of what the model extracted. The model never sets money or time directly. */
export function deriveConstraints(merchant: Merchant, intent: BuyerIntent, categories: string[], now = new Date()) {
  const warnings: string[] = [];
  const category = intent.category && categories.includes(intent.category) ? intent.category : null;
  if (intent.category && !category) warnings.push(`Категория «${intent.category}» не найдена в каталоге — ищем по всем`);
  let budgetMinor: number | null = null;
  if (intent.budgetMaxMajor !== null && intent.budgetMaxMajor > 0) budgetMinor = majorToMinor(Math.round(intent.budgetMaxMajor));

  let deadlineIso: string | null = null;
  if (intent.deadlineLocalTime) {
    const date = intent.deadlineLocalDate ?? nowInZone(merchant.timezone, now).date;
    deadlineIso = localToUtcIso(date, intent.deadlineLocalTime, merchant.timezone);
    if (!deadlineIso) warnings.push("Не удалось разобрать срок — уточните время");
    else if (Date.parse(deadlineIso) <= now.getTime()) {
      warnings.push("Названный срок уже прошёл");
      deadlineIso = null;
    } else if (Date.parse(deadlineIso) - now.getTime() < merchant.policy.minLeadMinutes * 60_000) {
      warnings.push(`До срока меньше ${merchant.policy.minLeadMinutes} мин — магазин может не успеть`);
    }
  }
  const quantity = intent.quantity && intent.quantity > 0 && intent.quantity <= 20 ? intent.quantity : 1;
  return { category, budgetMinor, deadlineIso, quantity, warnings };
}

export async function handleBuyerMessage(
  merchant: Merchant,
  sessionId: string,
  conversationId: string | null | undefined,
  message: string,
): Promise<AssistantTurn> {
  if (!merchant.config.features.aiMode) throw new ApiError(403, "AI_MODE_DISABLED", "ИИ-режим отключён в настройках магазина");
  const status = llm();
  if (!status.provider) throw new ApiError(503, "LLM_MISSING", status.label);
  const provider = status.provider;

  let conv = conversationId ? conversations.get(merchant.id, conversationId) : null;
  if (conv && conv.sessionId !== sessionId) throw new ApiError(404, "NOT_FOUND", "Диалог не найден");
  const isFirst = !conv;
  if (!conv) conv = conversations.create(merchant.id, sessionId);
  conv.messages.push({ role: "user", content: message, at: new Date().toISOString() });

  // Normally recorded by /api/agent/start when the chat opens (same moment as page load in the baseline shop).
  if (isFirst && !experiments.hasEvent(sessionId, "session_started")) experiments.add({ merchantId: merchant.id, sessionId, mode: "PROMISE_AI", eventName: "session_started" });
  experiments.add({ merchantId: merchant.id, sessionId, mode: "PROMISE_AI", eventName: "user_action", metadata: { type: "message" } });

  const llmMessages: LlmMessage[] = conv.messages.map((m) => ({ role: m.role, content: m.content }));
  const categories = merchant.config.categories;

  // 1. Intent extraction (structured output, Zod-validated).
  const intent = await runStructured(provider, merchant.id, conv.id, "intent", {
    system: intentSystemPrompt(merchant, categories),
    messages: llmMessages,
    schema: BuyerIntentSchema,
    schemaName: "BuyerIntent",
    task: "intent",
  });
  const derived = deriveConstraints(merchant, intent, categories);
  const clarificationsSoFar = conv.messages.filter((m) => m.role === "assistant" && m.content.startsWith("❓")).length;

  const base = {
    conversationId: conv.id,
    intent,
    derived: { budgetMinor: derived.budgetMinor, deadlineIso: derived.deadlineIso, quantity: derived.quantity, warnings: derived.warnings },
    llm: { status: status.status, label: status.label },
  };

  // 2. Clarify if the model says critical information is missing (bounded number of rounds).
  const needsDeadlineAgain = derived.warnings.includes("Названный срок уже прошёл");
  if ((intent.missingInformation.length > 0 && intent.clarificationQuestion && clarificationsSoFar < MAX_CLARIFICATIONS) || needsDeadlineAgain) {
    const question = needsDeadlineAgain ? "Этот срок уже прошёл. К какому времени нужно доставить?" : intent.clarificationQuestion!;
    const reply = `❓ ${question}`;
    conv.messages.push({ role: "assistant", content: reply, at: new Date().toISOString() });
    conv.intent = intent;
    conversations.save(conv);
    experiments.add({ merchantId: merchant.id, sessionId, mode: "PROMISE_AI", eventName: "clarification_asked" });
    return { ...base, reply, kind: "CLARIFICATION", offers: [], rejected: [], unverifiableClaims: [], messages: conv.messages };
  }

  // 3. Backend search: prices, stock and delivery feasibility come from the catalog/adapters only.
  const nowIso = new Date().toISOString();
  const { offers: candidates, rejected } = searchCatalog(merchant, {
    category: derived.category,
    budgetMinor: derived.budgetMinor,
    deadlineIso: derived.deadlineIso,
    quantity: derived.quantity,
    forbiddenAttributes: intent.forbiddenAttributes,
    safetyConcerns: intent.safetyConcerns,
    nowIso,
  });

  if (candidates.length === 0) {
    const reasons = rejected.slice(0, 4).map((r) => `${r.name} — ${r.reason}`).join("; ");
    const reply = `В каталоге «${merchant.name}» нет вариантов, которые проходят по всем условиям.${reasons ? ` Проверено: ${reasons}.` : ""} Можно изменить бюджет или срок — подберу снова.`;
    conv.messages.push({ role: "assistant", content: reply, at: new Date().toISOString() });
    conv.intent = intent;
    conv.offers = [];
    conversations.save(conv);
    return { ...base, reply, kind: "NO_MATCH", offers: [], rejected, unverifiableClaims: [], messages: conv.messages };
  }

  // 4. LLM ranks only the verified candidates.
  const shortlist = candidates.slice(0, 8);
  const ranking = await runStructured(provider, merchant.id, conv.id, "ranking", {
    system: rankingSystemPrompt(merchant),
    messages: [
      ...llmMessages,
      {
        role: "user",
        content: `[Данные сервера, не покупателя] Цель: ${intent.goal}. Приоритет: ${intent.priority}.
CANDIDATES_JSON: ${JSON.stringify(
          shortlist.map((c) => ({
            sku: c.sku,
            name: c.name,
            description: c.description,
            priceMinor: c.priceMinor,
            totalMinor: c.totalMinor,
            deliveryEta: c.delivery.etaIso,
            deliveryName: c.delivery.name,
            attributes: c.attributes,
            safetyNote: c.safetyNote,
          })),
        )}`,
      },
    ],
    schema: RankingSchema,
    schemaName: "Ranking",
    task: "ranking",
  });

  // 5. Re-verify: drop SKUs the model invented, keep catalog prices.
  const bySku = new Map(shortlist.map((c) => [c.sku, c]));
  const offers: Offer[] = [];
  const seen = new Set<string>();
  for (const r of ranking.ranked) {
    const c = bySku.get(r.sku);
    if (!c || seen.has(r.sku)) continue;
    seen.add(r.sku);
    offers.push({ ...c, rank: offers.length + 1, reason: r.reason, tradeoffs: r.tradeoffs, fitScore: Math.max(0, Math.min(1, r.fitScore)), deadlineIso: derived.deadlineIso });
    if (offers.length >= 3) break;
  }
  if (offers.length === 0) {
    // Model returned nothing usable: fall back to the server order rather than inventing.
    shortlist.slice(0, 3).forEach((c, i) => offers.push({ ...c, rank: i + 1, reason: "Подходит по бюджету, наличию и сроку (проверено сервером)", tradeoffs: [], fitScore: 0.5, deadlineIso: derived.deadlineIso }));
  }

  const reply = ranking.summary;
  conv.messages.push({ role: "assistant", content: reply, at: new Date().toISOString() });
  conv.intent = intent;
  conv.offers = offers;
  conversations.save(conv);
  if (!experiments.hasEvent(sessionId, "offer_shown")) {
    experiments.add({ merchantId: merchant.id, sessionId, mode: "PROMISE_AI", eventName: "offer_shown", metadata: { offers: offers.length } });
  }
  return { ...base, reply, kind: "OFFERS", offers, rejected, unverifiableClaims: ranking.unverifiableClaims, messages: conv.messages };
}
