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
  return `${item.name} ${item.description} ${Object.values(item.attributes).join(" ")}`;
}

/** Lower-case and fold ё→е: the catalog and the model may spell either way. */
function normalize(s: string): string {
  return s.toLowerCase().replace(/ё/g, "е");
}

/** Words of a text (Unicode-aware, so Cyrillic word boundaries are respected). */
function wordsOf(s: string): string[] {
  return normalize(s).match(/[\p{L}\p{N}]+/gu) ?? [];
}

// Russian noun/adjective inflections, longest first.
const ENDINGS = [
  "иями", "иях", "ией", "ями", "ами", "ого", "его", "ому", "ему", "ыми", "ими",
  "ия", "ии", "ию", "ий", "ей", "ой", "ый", "ая", "яя", "ое", "ее", "ые", "ие", "ую", "юю",
  "ом", "ем", "ам", "ям", "ах", "ях", "ов", "ев", "ых", "их", "ым", "им",
  "ы", "и", "а", "я", "е", "у", "ю", "о", "ь", "й",
];
/** What may follow a short base: an inflection, optionally after an adjective suffix («соевый», «медовые»). */
const INFLECTION_RE = new RegExp(`^(?:ов|ев)?(?:${ENDINGS.join("|")})?$`, "u");
/** Words that carry no meaning of their own inside a multi-word forbidden term. */
const STOP_WORDS = new Set(["без", "или", "для", "что", "это", "все", "нет", "and", "with", "without"]);
/**
 * Bases of at least this length match any word that starts with them, so derived words count too:
 * «сыр» → «сырный», «кофе» → «кофейный», «мёд» → «медовик», «орех» → «ореховый».
 * Over-excluding is the safe direction; only 2-letter bases («соя» → «со») need the strict rule.
 */
const LONG_BASE = 3;

/** Small stemmer: strips one inflection, never leaving fewer than 2 letters («соя»/«сои»/«сою» → «со», «лилии»/«лилий» → «лил»). */
function stem(word: string): string {
  for (const e of ENDINGS) {
    if (word.endsWith(e) && word.length - e.length >= 2) return word.slice(0, -e.length);
  }
  return word;
}

/**
 * Does catalog word `token` name the same thing as forbidden word `term`?
 * Bases of 3+ letters match by prefix; a 2-letter base only with an inflection,
 * so «соя» matches «сои»/«соей»/«соевый» but not «со», «сок» or «сода».
 */
function wordMatches(token: string, term: string): boolean {
  if (token === term) return true;
  // The whole forbidden word as a prefix: «чай» (base «ча») → «чайный».
  if (term.length >= LONG_BASE && token.startsWith(term)) return true;
  const base = stem(term);
  if (!token.startsWith(base)) return false;
  if (base.length >= LONG_BASE) return true;
  const rest = token.slice(base.length);
  return rest !== "" && INFLECTION_RE.test(rest);
}

type ForbiddenCheck = { violated: boolean; unchecked: string[] };

/**
 * A forbidden term is never dropped silently: either it is matched against the item text,
 * or (if it has no usable words at all) it is reported as unchecked so the offer carries a warning.
 */
function checkForbidden(item: CatalogItem, forbidden: string[]): ForbiddenCheck {
  const words = wordsOf(textOf(item));
  const unchecked: string[] = [];
  const present = (term: string) => words.some((token, i) => words[i - 1] !== "без" && wordMatches(token, term));
  // A list in one string («соя и молоко», «мёд, орехи») is several separate exclusions.
  for (const f of forbidden.flatMap((x) => x.split(/[,;/]|\s+(?:и|или|and|or)\s+/iu))) {
    const termWords = wordsOf(f);
    if (termWords.length === 0) {
      if (f.trim() !== "") unchecked.push(f.trim());
      continue;
    }
    const content = termWords.filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
    const significant = content.length > 0 ? content : termWords;
    // Nut safety stays conservative: «лесные орехи» excludes anything flagged containsNuts or mentioning nuts at all.
    const nutWords = significant.filter((w) => /орех|арахис|nut/.test(w));
    if (nutWords.length > 0 && (item.attributes.containsNuts === true || nutWords.some(present))) return { violated: true, unchecked };
    // A phrase («жёлтые цветы») is one exclusion: every significant word must be present.
    if (significant.every(present)) return { violated: true, unchecked };
  }
  return { violated: false, unchecked };
}

function safetyNoteFor(item: CatalogItem, concerns: string[]): string | null {
  if (concerns.length === 0) return null;
  if (item.attributes.allergensVerified === true) {
    return item.attributes.allergens ? `Состав подтверждён магазином: ${item.attributes.allergens}` : "Состав подтверждён магазином";
  }
  return "Магазин не подтвердил состав и аллергены — безопасность не гарантируется, нужно подтверждение магазина";
}

function joinNotes(notes: (string | null)[]): string | null {
  const present = notes.filter((n): n is string => !!n);
  return present.length ? present.join(". ") : null;
}

/**
 * Shortlist for ranking: round-robin across categories (each keeps the catalog's price order),
 * so without a category filter one alphabetically-first category cannot fill every slot.
 */
export function diverseShortlist<T extends { category: string }>(candidates: T[], size: number): T[] {
  const byCategory = new Map<string, T[]>();
  for (const c of candidates) {
    const list = byCategory.get(c.category);
    if (list) list.push(c);
    else byCategory.set(c.category, [c]);
  }
  const queues = [...byCategory.values()];
  const out: T[] = [];
  for (let i = 0; out.length < size && queues.some((q) => i < q.length); i++) {
    for (const q of queues) {
      if (i < q.length && out.length < size) out.push(q[i]);
    }
  }
  return out;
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
    const forbidden = checkForbidden(item, input.forbiddenAttributes);
    if (forbidden.violated) {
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
      safetyNote: joinNotes([
        safetyNoteFor(item, input.safetyConcerns),
        forbidden.unchecked.length ? `Не удалось проверить исключение ${forbidden.unchecked.map((u) => `«${u}»`).join(", ")} — нужно подтверждение магазина` : null,
      ]),
    };
    if (!meetsDeadline) rejected.push({ sku: item.sku, name: item.name, reason: "не успевает к сроку" });
    else if (!withinBudget) rejected.push({ sku: item.sku, name: item.name, reason: "дороже бюджета" });
    else offers.push(candidate);
  }
  return { offers, rejected };
}
