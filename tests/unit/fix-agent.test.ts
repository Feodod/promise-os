import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { resetDemoData } from "@/lib/server/seed";
import { catalog, merchants, type CatalogItem, type Merchant } from "@/lib/server/repo";
import { diverseShortlist, searchCatalog, type SearchInput } from "@/lib/server/agent/catalog-search";
import { deriveConstraints, MAX_QUANTITY_PER_ORDER } from "@/lib/server/agent/assistant";
import { importCatalog } from "@/lib/server/catalog-import";
import { mockStructured } from "@/lib/server/llm/mock";
import { llm, LlmError } from "@/lib/server/llm/provider";
import { resetEnvCache } from "@/lib/server/env";
import type { BuyerIntent } from "@/lib/domain/schemas";

function bakery(): Merchant {
  const m = merchants.get("bakery-demo");
  if (!m) throw new Error("bakery-demo not seeded");
  return m;
}

function florist(): Merchant {
  const m = merchants.get("florist-demo");
  if (!m) throw new Error("florist-demo not seeded");
  return m;
}

type ItemInput = Omit<CatalogItem, "id" | "merchantId" | "updatedAt">;

function item(sku: string, name: string, description: string, extra: Partial<ItemInput> = {}): ItemInput {
  return { sku, name, description, category: "Торты", priceMinor: 100_000, currency: "RUB", stock: 5, attributes: { prepMinutes: 10 }, active: true, ...extra };
}

function search(m: Merchant, over: Partial<SearchInput>) {
  return searchCatalog(m, {
    category: null,
    budgetMinor: null,
    deadlineIso: null,
    quantity: 1,
    forbiddenAttributes: [],
    safetyConcerns: [],
    nowIso: new Date().toISOString(),
    ...over,
  });
}

function intent(over: Partial<BuyerIntent> = {}): BuyerIntent {
  return {
    goal: "тест",
    category: null,
    budgetMaxMajor: null,
    currency: null,
    deadlineText: null,
    deadlineLocalDate: null,
    deadlineLocalTime: null,
    priority: "OTHER",
    requiredAttributes: [],
    forbiddenAttributes: [],
    preferredProducts: [],
    quantity: null,
    missingInformation: [],
    clarificationQuestion: null,
    safetyConcerns: [],
    ...over,
  };
}

describe("#3 forbidden attributes are never silently dropped", () => {
  beforeEach(() => {
    resetDemoData();
    const m = bakery();
    for (const it of [
      item("soy-1", "Веганский торт", "Бисквит на растительном молоке", { attributes: { allergens: "соя, глютен", prepMinutes: 10 } }),
      item("soy-2", "Ореховый рулет", "Без сахара, с добавлением сои"),
      item("soy-3", "Соевый десерт", "Лёгкий десерт"),
      item("cream-1", "Торт со сливками", "Сливочный крем, сок лимона, сода"),
      item("lily-1", "Торт «Лилия»", "Украшен сахарными лилиями"),
      item("nut-free", "Торт без орехов", "Медовые коржи без орехов"),
    ]) catalog.upsert(m.id, it);
  });

  for (const term of ["соя", "сои", "сою", "Соя"]) {
    it(`«${term}» excludes every soy item but keeps «со сливками»`, () => {
      const r = search(bakery(), { forbiddenAttributes: [term] });
      const offered = r.offers.map((o) => o.sku);
      expect(offered).not.toContain("soy-1");
      expect(offered).not.toContain("soy-2");
      expect(offered).not.toContain("soy-3");
      expect(offered).toContain("cream-1");
      expect(r.rejected.filter((x) => x.sku.startsWith("soy-")).map((x) => x.reason)).toEqual([
        "содержит то, что покупатель исключил",
        "содержит то, что покупатель исключил",
        "содержит то, что покупатель исключил",
      ]);
    });
  }

  for (const term of ["орехи", "орехов", "орех"]) {
    it(`«${term}» excludes nut items (containsNuts or text) but not «без орехов»`, () => {
      const r = search(bakery(), { forbiddenAttributes: [term] });
      const offered = r.offers.map((o) => o.sku);
      expect(offered).not.toContain("cake-honey-nut");
      expect(offered).not.toContain("macarons-box");
      expect(offered).not.toContain("soy-2"); // «Ореховый рулет»
      expect(offered).toContain("nut-free");
    });
  }

  for (const term of ["лилии", "лилий", "лилия"]) {
    it(`«${term}» excludes the lily item`, () => {
      const r = search(bakery(), { forbiddenAttributes: [term] });
      expect(r.offers.map((o) => o.sku)).not.toContain("lily-1");
      expect(r.offers.map((o) => o.sku)).toContain("cream-1");
    });
  }

  it("a term that cannot be checked at all is flagged on every offer, not ignored", () => {
    const r = search(bakery(), { forbiddenAttributes: ["—"] });
    expect(r.offers.length).toBeGreaterThan(0);
    for (const o of r.offers) expect(o.safetyNote).toMatch(/Не удалось проверить исключение «—»/);
  });

  it("«без роз» does not exclude a bouquet described as «без роз», but excludes rose bouquets", () => {
    const r = search(florist(), { forbiddenAttributes: ["розы"] });
    const offered = r.offers.map((o) => o.sku);
    expect(offered).toContain("bouquet-field");
    expect(offered).not.toContain("bouquet-classic");
    expect(offered).not.toContain("box-roses");
  });
});

describe("#27 shortlist is spread across categories", () => {
  it("round-robins categories instead of filling up with the first one", () => {
    const cands = [
      ...Array.from({ length: 10 }, (_, i) => ({ sku: `a${i}`, category: "Букеты" })),
      { sku: "c0", category: "Композиции" },
      { sku: "c1", category: "Композиции" },
      { sku: "o0", category: "Открытки" },
    ];
    const short = diverseShortlist(cands, 8);
    expect(short).toHaveLength(8);
    expect(short.map((c) => c.sku)).toEqual(["a0", "c0", "o0", "a1", "c1", "a2", "a3", "a4"]);
  });

  it("single category keeps the original order", () => {
    const cands = Array.from({ length: 5 }, (_, i) => ({ sku: `a${i}`, category: "Торты" }));
    expect(diverseShortlist(cands, 8).map((c) => c.sku)).toEqual(["a0", "a1", "a2", "a3", "a4"]);
  });
});

describe("#16/#17 deriveConstraints flags instead of silently dropping", () => {
  beforeEach(() => resetDemoData());

  for (const time of ["24:00", "18:00:00", "завтра"]) {
    it(`unparseable deadline «${time}» is flagged UNPARSED with a warning`, () => {
      const d = deriveConstraints(bakery(), intent({ deadlineLocalTime: time }), bakery().config.categories);
      expect(d.deadlineIso).toBeNull();
      expect(d.deadlineIssue).toBe("UNPARSED");
      expect(d.warnings).toContain("Не удалось разобрать срок — уточните время");
    });
  }

  it("quantity above the per-order limit is flagged, never turned into 1", () => {
    const d = deriveConstraints(bakery(), intent({ quantity: 30 }), bakery().config.categories);
    expect(d.quantityOverLimit).toBe(true);
    expect(d.quantity).toBe(30);
    expect(d.warnings.join(" ")).toMatch(new RegExp(`не больше ${MAX_QUANTITY_PER_ORDER} шт`));
  });

  it("quantity within the limit passes through; missing quantity defaults to 1", () => {
    expect(deriveConstraints(bakery(), intent({ quantity: 20 }), []).quantity).toBe(20);
    expect(deriveConstraints(bakery(), intent({ quantity: 20 }), []).quantityOverLimit).toBe(false);
    expect(deriveConstraints(bakery(), intent({ quantity: null }), []).quantity).toBe(1);
  });
});

describe("#18 catalog import adds new categories to the tenant config", () => {
  beforeEach(() => resetDemoData());
  const csv = "sku,name,category,price,stock\nflower-1,Пионы,Цветы,3000,5\nflower-2,Розы поштучно,Цветы,200,50\nb-x,Букет X,Букеты,4000,2\n";

  it("dry run reports newCategories without changing the config", () => {
    const r = importCatalog(florist(), "csv", csv, true);
    expect(r.newCategories).toEqual(["Цветы"]);
    expect(florist().config.categories).not.toContain("Цветы");
  });

  it("real import appends the new category once", () => {
    const before = florist().config.categories;
    const r = importCatalog(florist(), "csv", csv, false);
    expect(r.created).toBe(3);
    expect(r.newCategories).toEqual(["Цветы"]);
    expect(florist().config.categories).toEqual([...before, "Цветы"]);
    const again = importCatalog(florist(), "csv", csv, false);
    expect(again.newCategories).toEqual([]);
    expect(florist().config.categories).toEqual([...before, "Цветы"]);
  });

  it("broken input reports an empty newCategories", () => {
    expect(importCatalog(florist(), "json", "{nope", false).newCategories).toEqual([]);
  });
});

describe("#28 MOCK intent does not read a time as a budget", () => {
  const system = `Сейчас в магазине: 2026-12-05 10:00 (суббота)\nCATEGORIES_JSON: ["Торты","Пирожные","Наборы"]`;
  const budgetOf = (text: string) => (mockStructured("intent", system, [{ role: "user", content: text }]) as { budgetMaxMajor: number | null }).budgetMaxMajor;

  it("«до 18:00, бюджет 4000» → budget 4000, time 18:00", () => {
    const out = mockStructured("intent", system, [{ role: "user", content: "Нужен торт без орехов до 18:00, бюджет 4000" }]) as { budgetMaxMajor: number | null; deadlineLocalTime: string | null };
    expect(out.budgetMaxMajor).toBe(4000);
    expect(out.deadlineLocalTime).toBe("18:00");
  });

  it("other time phrasings", () => {
    expect(budgetOf("торт до 18.30 не дороже 2500")).toBe(2500);
    expect(budgetOf("торт до 18 часов")).toBeNull();
    expect(budgetOf("торт к 19:00")).toBeNull();
    expect(budgetOf("Нужен букет до 5000 ₽ к 19:00 завтра")).toBe(5000);
    expect(budgetOf("торт до 5000 к 19:00")).toBe(5000);
    expect(budgetOf("торт бюджет 3 тыс к 19:00")).toBe(3000);
  });
});

describe("#29 Anthropic provider classifies refusal / max_tokens even though the SDK parses first", () => {
  const Schema = z.strictObject({ answer: z.string() });
  const saved = { ...process.env };

  function anthropicReturning(text: string, stopReason: string) {
    process.env.LLM_PROVIDER = "anthropic";
    process.env.LLM_API_KEY = "test-llm-key";
    process.env.LLM_BASE_URL = "http://llm.test";
    resetEnvCache();
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: "msg_test",
            type: "message",
            role: "assistant",
            model: "claude-opus-5-5",
            content: [{ type: "text", text }],
            stop_reason: stopReason,
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json", "request-id": "req_test" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const status = llm();
    if (!status.provider) throw new Error("provider missing");
    return { provider: status.provider, fetchMock };
  }

  async function errorOf(p: Promise<unknown>): Promise<LlmError> {
    try {
      await p;
    } catch (e) {
      if (e instanceof LlmError) return e;
      throw e;
    }
    throw new Error("expected an LlmError");
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    process.env = { ...saved };
    resetEnvCache();
  });

  const req = { system: "s", messages: [{ role: "user" as const, content: "привет" }], schema: Schema, schemaName: "T", task: "intent" as const };

  it("refusal text (not JSON) → REFUSAL", async () => {
    const { provider, fetchMock } = anthropicReturning("Я не могу помочь с этим запросом.", "refusal");
    const e = await errorOf(provider.structured(req));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(e.code).toBe("REFUSAL");
    expect(e.message).toBe("Модель отказалась обработать запрос");
  });

  it("output cut by max_tokens → INVALID_OUTPUT", async () => {
    const { provider } = anthropicReturning('{"answer": "нач', "max_tokens");
    const e = await errorOf(provider.structured(req));
    expect(e.code).toBe("INVALID_OUTPUT");
    expect(e.message).toMatch(/max_tokens/);
  });

  it("end_turn with non-schema text → INVALID_OUTPUT, not PROVIDER_ERROR", async () => {
    const { provider } = anthropicReturning("not json", "end_turn");
    const e = await errorOf(provider.structured(req));
    expect(e.code).toBe("INVALID_OUTPUT");
    expect(e.message).not.toMatch(/Failed to parse/);
  });

  it("valid JSON still parses", async () => {
    const { provider } = anthropicReturning('{"answer":"ок"}', "end_turn");
    await expect(provider.structured(req)).resolves.toEqual({ answer: "ок" });
  });
});
