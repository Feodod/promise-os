import "server-only";
import { catalog, type CatalogItem, type Merchant } from "../repo";
import { addMinutes } from "@/lib/domain/time";
import type { DeliveryOption } from "@/lib/domain/schemas";

/**
 * Backend catalog search: the single source of truth for price, stock and delivery feasibility.
 * The LLM only ranks what this function returns.
 */

export type Candidate = {
  sku: string;
  name: string;
  description: string;
  category: string;
  priceMinor: number;
  currency: string;
  stock: number;
  attributes: CatalogItem["attributes"];
  quantity: number;
  delivery: { optionId: string; name: string; provider: string; priceMinor: number; etaIso: string };
  totalMinor: number;
  meetsDeadline: boolean;
  withinBudget: boolean;
  safetyNote: string | null;
};

export type SearchInput = {
  category: string | null;
  budgetMinor: number | null;
  deadlineIso: string | null;
  quantity: number;
  forbiddenAttributes: string[];
  safetyConcerns: string[];
  nowIso: string;
};

export function estimateEta(item: Pick<CatalogItem, "attributes">, option: DeliveryOption, nowIso: string): string {
  const prep = Number(item.attributes.prepMinutes ?? 30);
  return addMinutes(nowIso, (Number.isFinite(prep) ? prep : 30) + option.etaMinutes);
}

function textOf(item: CatalogItem): string {
  return `${item.name} ${item.description} ${Object.values(item.attributes).join(" ")}`.toLowerCase();
}

/** Very small stemmer so "орехи"/"орехов"/"орех" and "розы"/"роз" match. */
function stem(word: string): string {
  return word.toLowerCase().trim().replace(/(ами|ями|ов|ев|ей|ах|ях|ы|и|а|я|е|у|ю|о)$/u, "");
}

function violatesForbidden(item: CatalogItem, forbidden: string[]): boolean {
  const text = textOf(item);
  return forbidden.some((f) => {
    const st = stem(f);
    if (st.length < 3) return false;
    if (/орех|арахис|nut/.test(st) && item.attributes.containsNuts === true) return true;
    return text.includes(st);
  });
}

function safetyNoteFor(item: CatalogItem, concerns: string[]): string | null {
  if (concerns.length === 0) return null;
  if (item.attributes.allergensVerified === true) {
    return item.attributes.allergens ? `Состав подтверждён магазином: ${item.attributes.allergens}` : "Состав подтверждён магазином";
  }
  return "Магазин не подтвердил состав и аллергены — безопасность не гарантируется, нужно подтверждение магазина";
}

export function searchCatalog(merchant: Merchant, input: SearchInput): { offers: Candidate[]; rejected: { sku: string; name: string; reason: string }[] } {
  const items = catalog.list(merchant.id, { activeOnly: true });
  const offers: Candidate[] = [];
  const rejected: { sku: string; name: string; reason: string }[] = [];
  const options = [...merchant.config.deliveryOptions].sort((a, b) => a.priceMinor - b.priceMinor);

  for (const item of items) {
    if (input.category && item.category !== input.category) continue;
    if (item.attributes.addon === true) continue;
    if (item.currency !== merchant.currency) continue;
    if (item.stock < input.quantity) {
      rejected.push({ sku: item.sku, name: item.name, reason: "нет в наличии" });
      continue;
    }
    if (violatesForbidden(item, input.forbiddenAttributes)) {
      rejected.push({ sku: item.sku, name: item.name, reason: "содержит то, что покупатель исключил" });
      continue;
    }
    // Cheapest delivery option that meets the deadline; if none does, the fastest one (marked as late).
    let chosen: { option: DeliveryOption; etaIso: string } | null = null;
    for (const option of options) {
      const etaIso = estimateEta(item, option, input.nowIso);
      if (!input.deadlineIso || Date.parse(etaIso) <= Date.parse(input.deadlineIso)) {
        chosen = { option, etaIso };
        break;
      }
    }
    const meetsDeadline = chosen !== null;
    if (!chosen) {
      const fastest = [...options].sort((a, b) => a.etaMinutes - b.etaMinutes)[0];
      chosen = { option: fastest, etaIso: estimateEta(item, fastest, input.nowIso) };
    }
    const totalMinor = item.priceMinor * input.quantity + chosen.option.priceMinor;
    const withinBudget = input.budgetMinor === null || totalMinor <= input.budgetMinor;
    const candidate: Candidate = {
      sku: item.sku,
      name: item.name,
      description: item.description,
      category: item.category,
      priceMinor: item.priceMinor,
      currency: item.currency,
      stock: item.stock,
      attributes: item.attributes,
      quantity: input.quantity,
      delivery: {
        optionId: chosen.option.id,
        name: chosen.option.name,
        provider: chosen.option.provider,
        priceMinor: chosen.option.priceMinor,
        etaIso: chosen.etaIso,
      },
      totalMinor,
      meetsDeadline,
      withinBudget,
      safetyNote: safetyNoteFor(item, input.safetyConcerns),
    };
    if (!meetsDeadline) rejected.push({ sku: item.sku, name: item.name, reason: "не успевает к сроку" });
    else if (!withinBudget) rejected.push({ sku: item.sku, name: item.name, reason: "дороже бюджета" });
    else offers.push(candidate);
  }
  return { offers, rejected };
}
