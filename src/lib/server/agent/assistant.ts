import "server-only";
import { ApiError } from "../context";
import { agentRuns, conversations, experiments, type Conversation, type Merchant } from "../repo";
import { redact } from "../security";
import { llm, LlmError, type LlmMessage, type LlmProvider } from "../llm/provider";
import { intentSystemPrompt, rankingSystemPrompt } from "./prompts";
import { diverseShortlist, searchCatalog, type Candidate } from "./catalog-search";
import { BuyerIntentSchema, RankingSchema, type BuyerIntent } from "@/lib/domain/schemas";
import { majorToMinor } from "@/lib/domain/money";
import { localToUtcIso, nowInZone } from "@/lib/domain/time";

/** "сегодня 16:35" / "завтра 12:00" / "2026-12-08 10:00" in the shop's timezone — unambiguous for small models. */
function localDayTime(iso: string, timeZone: string): string {
  const today = nowInZone(timeZone);
  const at = nowInZone(timeZone, new Date(iso));
  const tomorrow = nowInZone(timeZone, new Date(Date.now() + 86_400_000)).date;
  const day = at.date === today.date ? "сегодня" : at.date === tomorrow ? "завтра" : at.date;
  return `${day} ${at.time}`;
}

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
/** Largest quantity of one item the shop takes in a single order. */
export const MAX_QUANTITY_PER_ORDER = 20;
const SHORTLIST_SIZE = 8;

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
  // PAST: the named time has passed; UNPARSED: a time was named but could not be converted.
  // In both cases there is no enforceable deadline, so the caller must ask again or say so explicitly.
  let deadlineIssue: "PAST" | "UNPARSED" | null = null;
  if (intent.deadlineLocalTime) {
    const date = intent.deadlineLocalDate ?? nowInZone(merchant.timezone, now).date;
    deadlineIso = localToUtcIso(date, intent.deadlineLocalTime, merchant.timezone);
    if (!deadlineIso) {
      warnings.push("Не удалось разобрать срок — уточните время");
      deadlineIssue = "UNPARSED";
    } else if (Date.parse(deadlineIso) <= now.getTime()) {
      warnings.push("Названный срок уже прошёл");
      deadlineIso = null;
      deadlineIssue = "PAST";
    } else if (Date.parse(deadlineIso) - now.getTime() < merchant.policy.minLeadMinutes * 60_000) {
      warnings.push(`До срока меньше ${merchant.policy.minLeadMinutes} мин — магазин может не успеть`);
    }
  }
  // A quantity above the limit is never silently replaced: the caller tells the buyer the limit.
  const quantityOverLimit = intent.quantity !== null && intent.quantity > MAX_QUANTITY_PER_ORDER;
  if (quantityOverLimit) warnings.push(`В одном заказе можно оформить не больше ${MAX_QUANTITY_PER_ORDER} шт.`);
  const quantity = intent.quantity !== null && intent.quantity > 0 ? intent.quantity : 1;
  return { category, budgetMinor, deadlineIso, deadlineIssue, quantity, quantityOverLimit, warnings };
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

  const canClarify = clarificationsSoFar < MAX_CLARIFICATIONS;
  const askedDeadline = (intent.deadlineText ?? intent.deadlineLocalTime ?? "").slice(0, 60);
  const clarify = (question: string): AssistantTurn => {
    const reply = `❓ ${question}`;
    conv.messages.push({ role: "assistant", content: reply, at: new Date().toISOString() });
    conv.intent = intent;
    conversations.save(conv);
    experiments.add({ merchantId: merchant.id, sessionId, mode: "PROMISE_AI", eventName: "clarification_asked" });
    return { ...base, reply, kind: "CLARIFICATION", offers: [], rejected: [], unverifiableClaims: [], messages: conv.messages };
  };

  // 2. Clarify if critical information is missing or unusable (bounded number of rounds).
  if (derived.deadlineIssue === "PAST") return clarify("Этот срок уже прошёл. К какому времени нужно доставить?");
  if (derived.quantityOverLimit) {
    const limitText = `В одном заказе магазин может оформить не больше ${MAX_QUANTITY_PER_ORDER} шт., а вы просили ${intent.quantity}.`;
    if (canClarify) return clarify(`${limitText} Сколько штук оформить (до ${MAX_QUANTITY_PER_ORDER})?`);
    // Out of clarification rounds: still never substitute another quantity on the buyer's behalf.
    const reply = `${limitText} Напишите количество до ${MAX_QUANTITY_PER_ORDER} шт. — подберу снова.`;
    conv.messages.push({ role: "assistant", content: reply, at: new Date().toISOString() });
    conv.intent = intent;
    conv.offers = [];
    conversations.save(conv);
    return { ...base, reply, kind: "NO_MATCH", offers: [], rejected: [], unverifiableClaims: [], messages: conv.messages };
  }
  if (derived.deadlineIssue === "UNPARSED" && canClarify) {
    return clarify(`Не получилось понять срок${askedDeadline ? ` «${askedDeadline}»` : ""}. К какому времени нужно доставить? Например: «к 18:30».`);
  }
  // Small models often list a field as "missing" although they extracted it; trust the validated values instead.
  const stillMissing = intent.missingInformation.filter((m) => {
    if (derived.category && /categor|категор|тип товар|что именно/i.test(m)) return false;
    if (derived.budgetMinor !== null && /budget|бюджет|цен|сумм/i.test(m)) return false;
    if (derived.deadlineIso && /deadline|срок|врем|дат|когда/i.test(m)) return false;
    return true;
  });
  // A category plus a budget or a deadline is enough to search; taste questions would only add a round trip.
  const enoughToSearch = derived.category !== null && (derived.budgetMinor !== null || derived.deadlineIso !== null);
  if (!enoughToSearch && stillMissing.length > 0 && intent.clarificationQuestion && canClarify) return clarify(intent.clarificationQuestion);

  // Out of clarification rounds with an unparsed deadline: offers are shown, but explicitly marked as not deadline-checked.
  const deadlineUnchecked = derived.deadlineIssue === "UNPARSED";
  const deadlineUncheckedNote = `Срок${askedDeadline ? ` «${askedDeadline}»` : ""} не распознан, поэтому варианты не проверены на успевание к сроку.`;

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
    const reply = `В каталоге «${merchant.name}» нет вариантов, которые проходят по всем условиям.${reasons ? ` Проверено: ${reasons}.` : ""} Можно изменить бюджет или срок — подберу снова.${deadlineUnchecked ? ` ${deadlineUncheckedNote}` : ""}`;
    conv.messages.push({ role: "assistant", content: reply, at: new Date().toISOString() });
    conv.intent = intent;
    conv.offers = [];
    conversations.save(conv);
    return { ...base, reply, kind: "NO_MATCH", offers: [], rejected, unverifiableClaims: [], messages: conv.messages };
  }

  // 4. LLM ranks only the verified candidates.
  // Without a category filter, keep the shortlist spread across categories rather than alphabetical-first.
  const shortlist = diverseShortlist(candidates, SHORTLIST_SIZE);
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
            // Rubles and shop-local time: small local models misread kopecks and UTC ISO strings.
            priceRub: c.priceMinor / 100,
            totalRub: c.totalMinor / 100,
            deliveryEtaLocal: localDayTime(c.delivery.etaIso, merchant.timezone),
            // Server-verified; the model must not re-judge it.
            meetsDeadline: derived.deadlineIso ? Date.parse(c.delivery.etaIso) <= Date.parse(derived.deadlineIso) : null,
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
  const withDeadlineNote = (tradeoffs: string[]) => (deadlineUnchecked ? ["Срок не проверен: время доставки не распознано", ...tradeoffs] : tradeoffs);
  const bySku = new Map(shortlist.map((c) => [c.sku, c]));
  const offers: Offer[] = [];
  const seen = new Set<string>();
  for (const r of ranking.ranked) {
    const c = bySku.get(r.sku);
    if (!c || seen.has(r.sku)) continue;
    seen.add(r.sku);
    offers.push({ ...c, rank: offers.length + 1, reason: r.reason, tradeoffs: withDeadlineNote(r.tradeoffs), fitScore: Math.max(0, Math.min(1, r.fitScore)), deadlineIso: derived.deadlineIso });
    if (offers.length >= 3) break;
  }
  if (offers.length === 0) {
    // Model returned nothing usable: fall back to the server order rather than inventing.
    const reason = deadlineUnchecked ? "Подходит по бюджету и наличию (проверено сервером); срок не проверен" : "Подходит по бюджету, наличию и сроку (проверено сервером)";
    shortlist.slice(0, 3).forEach((c, i) => offers.push({ ...c, rank: i + 1, reason, tradeoffs: withDeadlineNote([]), fitScore: 0.5, deadlineIso: derived.deadlineIso }));
  }

  const reply = deadlineUnchecked ? `⚠ ${deadlineUncheckedNote} ${ranking.summary}` : ranking.summary;
  conv.messages.push({ role: "assistant", content: reply, at: new Date().toISOString() });
  conv.intent = intent;
  conv.offers = offers;
  conversations.save(conv);
  if (!experiments.hasEvent(sessionId, "offer_shown")) {
    experiments.add({ merchantId: merchant.id, sessionId, mode: "PROMISE_AI", eventName: "offer_shown", metadata: { offers: offers.length } });
  }
  return { ...base, reply, kind: "OFFERS", offers, rejected, unverifiableClaims: ranking.unverifiableClaims, messages: conv.messages };
}
