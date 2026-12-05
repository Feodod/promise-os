import type { LlmMessage } from "./provider";

/**
 * Deterministic stand-in used ONLY when LLM_PROVIDER=mock (tests, offline rehearsal).
 * It is labelled "MOCK LLM" everywhere in the UI and must never be presented as a language model.
 */
export function mockStructured(task: "intent" | "ranking" | "recovery" | "sales_decision", system: string, messages: LlmMessage[]): unknown {
  if (task === "intent") return mockIntent(system, messages);
  if (task === "ranking") return mockRanking(messages);
  if (task === "sales_decision") return mockSalesDecision(messages);
  return mockRecovery(messages);
}

function extractJsonAfter(marker: string, text: string): unknown {
  const idx = text.indexOf(marker);
  if (idx < 0) return null;
  const rest = text.slice(idx + marker.length);
  const start = rest.search(/[[{]/);
  if (start < 0) return null;
  const open = rest[start];
  const close = open === "[" ? "]" : "}";
  let depth = 0;
  for (let i = start; i < rest.length; i++) {
    if (rest[i] === open) depth++;
    if (rest[i] === close) depth--;
    if (depth === 0) {
      try {
        return JSON.parse(rest.slice(start, i + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

function mockIntent(system: string, messages: LlmMessage[]) {
  const text = messages
    .filter((m) => m.role === "user")
    .map((m) => m.content)
    .join(" \n ");
  const lower = text.toLowerCase();
  const now = /Сейчас в магазине: (\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2})/.exec(system);
  const today = now?.[1] ?? null;

  const categories = (extractJsonAfter("CATEGORIES_JSON:", system) as string[] | null) ?? [];
  let category: string | null = null;
  const map: [RegExp, string][] = [
    [/букет|цвет|роз/, "Букеты"],
    [/композици|коробк/, "Композиции"],
    [/торт/, "Торты"],
    [/пирожн|эклер/, "Пирожные"],
    [/макарон|набор/, "Наборы"],
  ];
  for (const [re, cat] of map) if (re.test(lower) && categories.includes(cat)) (category = category ?? cat);

  let budget: number | null = null;
  // A time such as «до 18:00» / «до 18 ч» is a deadline, not a budget; «к» counts as thousands only when not
  // followed by a number («до 5000 к 19:00»).
  const b1 = /(?:до|не дороже|бюджет[^0-9]{0,12})\s*(\d[\d\s]{1,9})(?!\s*(?:[:.]\d|час|ч(?![а-яё])))\s*(тыс|k|к(?!\s*\d))?/i.exec(text);
  if (b1) {
    budget = Number(b1[1].replace(/\s/g, ""));
    if (b1[2]) budget *= 1000;
  }

  const t = /(?:до|к)\s*(\d{1,2})[:.](\d{2})/.exec(text);
  const time = t ? `${t[1].padStart(2, "0")}:${t[2]}` : null;
  let date: string | null = null;
  if (time && today) {
    date = today;
    if (/завтра/.test(lower)) {
      const d = new Date(`${today}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + 1);
      date = d.toISOString().slice(0, 10);
    }
  }

  const missing: string[] = [];
  if (!category) missing.push("категория товара");
  if (!time) missing.push("срок доставки");
  const safety = /арахис|орех|аллерг|глютен|лактоз/.test(lower) ? ["Покупатель спрашивает о составе/аллергенах"] : [];
  const forbidden: string[] = [];
  if (/без орех|арахис/.test(lower)) forbidden.push("орехи");
  if (/без роз/.test(lower)) forbidden.push("розы");

  return {
    goal: text.slice(0, 140),
    category,
    budgetMaxMajor: budget,
    currency: budget ? "RUB" : null,
    deadlineText: t ? t[0] : null,
    deadlineLocalDate: date,
    deadlineLocalTime: time,
    priority: /успеть|не опоздать|главное.*(врем|срок|успе)/.test(lower) ? "ON_TIME" : budget ? "PRICE" : "OTHER",
    requiredAttributes: [],
    forbiddenAttributes: forbidden,
    preferredProducts: [],
    quantity: 1,
    missingInformation: missing,
    clarificationQuestion: missing.length
      ? !category
        ? "Что именно подобрать?"
        : "К какому времени нужно доставить?"
      : null,
    safetyConcerns: safety,
  };
}

function mockRanking(messages: LlmMessage[]) {
  const last = messages[messages.length - 1]?.content ?? "";
  const candidates = (extractJsonAfter("CANDIDATES_JSON:", last) as { sku: string; priceRub: number }[] | null) ?? [];
  const ranked = [...candidates]
    .sort((a, b) => a.priceRub - b.priceRub)
    .map((c, i) => ({ sku: c.sku, fitScore: Math.max(0.3, 0.9 - i * 0.15), reason: "MOCK: ранжирование по цене внутри бюджета", tradeoffs: [] as string[] }));
  return {
    ranked,
    summary: ranked.length ? "MOCK: варианты отсортированы по цене (это не ответ языковой модели)." : "MOCK: подходящих вариантов нет.",
    unverifiableClaims: [],
  };
}

function mockRecovery(messages: LlmMessage[]) {
  const last = messages[messages.length - 1]?.content ?? "";
  const options = (extractJsonAfter("OPTIONS_JSON:", last) as { id: string; meetsDeadline: boolean; extraCostRub: number; action: string }[] | null) ?? [];
  const best = options.filter((o) => o.meetsDeadline && o.action !== "keep_current").sort((a, b) => a.extraCostRub - b.extraCostRub)[0];
  return {
    selectedOptionId: best?.id ?? null,
    reason: best ? "MOCK: самый дешёвый вариант, успевающий к сроку" : "MOCK: нет варианта, успевающего к сроку",
    customerImpact: best ? "Покупатель получает заказ в срок без доплаты" : "Срок под угрозой",
    requiresHumanApproval: !best,
    uncertainty: ["MOCK: это не языковая модель"],
  };
}

/* ------------------------------------------------------------------ */
/* Sales Recovery decision questions (MOCK — keyword rules, not a model) */
/* ------------------------------------------------------------------ */

// Keyword rules per known reason id. Unknown option ids get no keyword evidence.
const REASON_KEYWORDS: Record<string, RegExp> = {
  PRICE_TOO_HIGH: /дорог|дешевле|скидк|не по карману|цена кусается|многовато|бюджет не позволяет/,
  PAYMENT_FAILED:
    /карт[аеуы]? не прош|не прош[ёе]л (?:платёж|платеж)|оплата не прош|не проходит|ошибк[аи]? (?:при )?оплат|банк отклон|отклонил|не получается оплатить|не могу оплатить|insufficient_funds|card_expired|3d_secure_failed|issuer_unavailable|call_issuer/,
  DISTRACTED: /забыл|отвлек|отвлёк|позже оплач|потом оплач|некогда|закрутил|напомните/,
  DELIVERY_TERMS: /доставк|привез|курьер|успеете|во сколько|самовывоз/,
  NEEDS_INFO: /состав|размер|какого цвета|какие цвет|сколько (?:штук|цветов)|из чего|фото|есть ли|в наличии|аллерг/,
  CHANGED_MIND: /передумал|уже не нужно|не нужно|купил[аи]? в другом|не актуально|отмените|больше не пиш|не пишите/,
};
const NO_CONTACT_RE = /больше не пиш|не пишите|не беспокойте|не звоните|отпишите|не надо (?:мне )?писать|хватит писать|спам/;
const URGENT_RE = /срочно|сегодня|успеть|скорее|быстрее|к \d{1,2}[:.]\d{2}/;

type MockQuestion =
  | { key: string; kind: "choice"; text: string; options: string[] }
  | { key: string; kind: "noul"; text: string }
  | { key: string; kind: "score"; text: string; values: string[] };

function parseDecisionPrompt(text: string): { state: string; questions: MockQuestion[] } {
  const open = text.indexOf("<<<STATE\n");
  const close = text.indexOf("\nSTATE>>>");
  const state = open >= 0 && close > open ? text.slice(open + "<<<STATE\n".length, close) : "";
  const rest = close >= 0 ? text.slice(close) : text;
  const questions: MockQuestion[] = [];
  for (const block of rest.split(/^### /m).slice(1)) {
    const head = /^(\w+) \[(choice|noul|score)\]/.exec(block);
    if (!head) continue;
    const [, key, kind] = head;
    const lines = block.split("\n");
    const items = lines.map((l) => /^- ([^:\s]+): /.exec(l)?.[1]).filter((x): x is string => Boolean(x));
    if (kind === "choice") questions.push({ key, kind, text: block, options: items });
    else if (kind === "score") questions.push({ key, kind, text: block, values: items });
    else questions.push({ key, kind: "noul", text: block });
  }
  return { state, questions };
}

function normalizeWeights(entries: [string, number][]): Record<string, number> {
  const sum = entries.reduce((a, [, w]) => a + w, 0);
  return Object.fromEntries(entries.map(([k, w]) => [k, Math.round((w / sum) * 1000) / 1000]));
}

function mockSalesDecision(messages: LlmMessage[]) {
  const { state, questions } = parseDecisionPrompt(messages[messages.length - 1]?.content ?? "");
  // Prefer buyer lines when the state marks them; otherwise read the whole state.
  const buyerLines = state.split("\n").filter((l) => /^\s*(?:\[[^\]]*\]\s*)?(?:покупатель|buyer|user|клиент)\s*:/i.test(l));
  const evidence = (buyerLines.length ? buyerLines.join("\n") : state).toLowerCase();
  const reasonHits = Object.fromEntries(Object.entries(REASON_KEYWORDS).map(([id, re]) => [id, re.test(evidence)]));
  const anyReasonHit = Object.values(reasonHits).some(Boolean);
  const noContact = NO_CONTACT_RE.test(evidence);

  const out: Record<string, unknown> = {};
  for (const q of questions) {
    const t = `${q.key} ${q.text}`.toLowerCase();
    if (q.kind === "choice") {
      out[q.key] = normalizeWeights(q.options.map((id) => [id, reasonHits[id] ? 4.3 : id === "OTHER" && !anyReasonHit ? 3 : 0.3]));
    } else if (q.kind === "noul") {
      if (/not_to_contact|no_contact|не (?:пис|беспоко|связыв|звон|контакт)/.test(t)) out[q.key] = noContact ? 0.92 : 0.05;
      else if (/wants|buy|purchase|куп|оплат|заказ/.test(t)) out[q.key] = noContact || reasonHits.CHANGED_MIND ? 0.1 : reasonHits.PRICE_TOO_HIGH ? 0.65 : 0.8;
      else out[q.key] = 0.5;
    } else {
      const urgent = /urgen|срочн/.test(t) && URGENT_RE.test(evidence);
      const peak = q.values.length ? (urgent ? Math.min(3, q.values.length - 1) : Math.min(1, q.values.length - 1)) : 0;
      out[q.key] = normalizeWeights(q.values.map((v, i) => [v, i === peak ? 6 : Math.abs(i - peak) === 1 ? 2 : 1]));
    }
  }
  return out;
}
