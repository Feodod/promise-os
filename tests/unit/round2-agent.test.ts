import { beforeEach, describe, expect, it } from "vitest";
import { resetDemoData } from "@/lib/server/seed";
import { catalog, merchants, type CatalogItem, type Merchant } from "@/lib/server/repo";
import { searchCatalog, type SearchInput } from "@/lib/server/agent/catalog-search";

function merchant(id: string): Merchant {
  const m = merchants.get(id);
  if (!m) throw new Error(`${id} not seeded`);
  return m;
}

type ItemInput = Omit<CatalogItem, "id" | "merchantId" | "updatedAt">;

function item(sku: string, name: string, description: string, category = "Торты"): ItemInput {
  return { sku, name, description, category, priceMinor: 100_000, currency: "RUB", stock: 5, attributes: { prepMinutes: 10 }, active: true };
}

function offered(m: Merchant, forbiddenAttributes: string[], over: Partial<SearchInput> = {}): string[] {
  return searchCatalog(m, {
    category: null,
    budgetMinor: null,
    deadlineIso: null,
    quantity: 1,
    forbiddenAttributes,
    safetyConcerns: [],
    nowIso: new Date().toISOString(),
    ...over,
  }).offers.map((o) => o.sku);
}

describe("round 2: forbidden words match derived forms", () => {
  beforeEach(() => {
    resetDemoData();
    const m = merchant("bakery-demo");
    for (const it of [
      item("r2-cheese", "Сырники", "Со сметаной"),
      item("r2-cheese-adj", "Пирог", "Нежный сырный крем"),
      item("r2-coffee", "Кофейный торт", "Бисквит"),
      item("r2-honey", "Торт «Медовик»", "Классика"),
      item("r2-meat", "Мясной пирог", "Сытный"),
      item("r2-fish", "Пирог", "Рыбный, с луком"),
      item("r2-lily", "Торт", "Украшение по лилиям"),
      item("r2-tea", "Чайный набор", "Печенье"),
      item("r2-clean", "Торт со сливками", "Сливочный крем, сок лимона, сода"),
    ]) catalog.upsert(m.id, it);
  });

  const cases: [string, string][] = [
    ["сыр", "r2-cheese"],
    ["сыр", "r2-cheese-adj"],
    ["кофе", "r2-coffee"],
    ["мёд", "r2-honey"],
    ["мед", "r2-honey"],
    ["мясо", "r2-meat"],
    ["рыба", "r2-fish"],
    ["лилии", "r2-lily"],
    ["чай", "r2-tea"],
  ];
  for (const [term, sku] of cases) {
    it(`«${term}» excludes ${sku}`, () => {
      const skus = offered(merchant("bakery-demo"), [term]);
      expect(skus).not.toContain(sku);
      expect(skus).toContain("r2-clean");
    });
  }

  it("«соя» still does not match «со», «сок» or «сода»", () => {
    expect(offered(merchant("bakery-demo"), ["соя"])).toContain("r2-clean");
  });
});

describe("round 2: multi-word forbidden terms", () => {
  beforeEach(() => {
    resetDemoData();
    const m = merchant("florist-demo");
    for (const it of [
      item("r2-red", "Букет из красных роз", "Свежие цветы", "Букеты"),
      item("r2-yellow", "Букет", "Жёлтые цветы и зелень", "Букеты"),
      item("r2-white", "Белые хризантемы", "Нежный букет", "Букеты"),
    ]) catalog.upsert(m.id, it);
  });

  it("a phrase needs every significant word: «жёлтые цветы» keeps red roses, excludes the yellow bouquet", () => {
    const skus = offered(merchant("florist-demo"), ["жёлтые цветы"]);
    expect(skus).toContain("r2-red");
    expect(skus).not.toContain("r2-yellow");
  });

  it("«белые розы» does not exclude white chrysanthemums", () => {
    expect(offered(merchant("florist-demo"), ["белые розы"])).toContain("r2-white");
  });

  it("a list in one string is split into separate exclusions", () => {
    const skus = offered(merchant("florist-demo"), ["розы и хризантемы"]);
    expect(skus).not.toContain("r2-red");
    expect(skus).not.toContain("r2-white");
    expect(skus).toContain("r2-yellow");
  });

  it("nut phrases stay conservative via containsNuts", () => {
    const m = merchant("bakery-demo");
    catalog.upsert(m.id, { ...item("r2-nuts", "Торт", "Шоколадный"), attributes: { prepMinutes: 10, containsNuts: true } });
    catalog.upsert(m.id, item("r2-walnut", "Торт", "С грецкими орехами"));
    const skus = offered(m, ["лесные орехи"]);
    expect(skus).not.toContain("r2-nuts");
    expect(skus).not.toContain("r2-walnut");
  });
});
