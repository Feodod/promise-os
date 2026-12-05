import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BuyerIntent } from "@/lib/domain/schemas";

/**
 * Scripted LLM: each test sets the BuyerIntent the "model" returns; ranking echoes the server's
 * candidates in the order received, so the test sees exactly what reached the ranking step.
 */
const script = vi.hoisted(() => ({ intent: null as unknown, rankingInput: [] as string[] }));

vi.mock("@/lib/server/llm/provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/llm/provider")>();
  const provider: import("@/lib/server/llm/provider").LlmProvider = {
    id: "mock",
    model: "scripted-test",
    async structured<T>(req: import("@/lib/server/llm/provider").StructuredRequest<T>): Promise<T> {
      if (req.task === "intent") return req.schema.parse(script.intent);
      const last = req.messages[req.messages.length - 1]?.content ?? "";
      const json = last.slice(last.indexOf("CANDIDATES_JSON:") + "CANDIDATES_JSON:".length);
      const skus = (JSON.parse(json) as { sku: string }[]).map((c) => c.sku);
      script.rankingInput = skus;
      return req.schema.parse({ ranked: skus.map((sku) => ({ sku, fitScore: 0.8, reason: "тест", tradeoffs: [] })), summary: "Варианты ниже.", unverifiableClaims: [] });
    },
  };
  return { ...actual, llm: () => ({ status: "MOCK" as const, provider, label: "SCRIPTED TEST LLM" }) };
});

import { resetDemoData } from "@/lib/server/seed";
import { catalog, merchants, sessions, type Merchant } from "@/lib/server/repo";
import { handleBuyerMessage, MAX_QUANTITY_PER_ORDER } from "@/lib/server/agent/assistant";

function florist(): Merchant {
  const m = merchants.get("florist-demo");
  if (!m) throw new Error("florist-demo not seeded");
  return m;
}

function tomorrow(): string {
  const d = new Date(Date.now() + 36 * 3600_000);
  return d.toISOString().slice(0, 10);
}

function intent(over: Partial<BuyerIntent> = {}): BuyerIntent {
  return {
    goal: "подарок маме",
    category: "Букеты",
    budgetMaxMajor: null,
    currency: null,
    deadlineText: "к 19:00 завтра",
    deadlineLocalDate: tomorrow(),
    deadlineLocalTime: "19:00",
    priority: "ON_TIME",
    requiredAttributes: [],
    forbiddenAttributes: [],
    preferredProducts: [],
    quantity: 1,
    missingInformation: [],
    clarificationQuestion: null,
    safetyConcerns: [],
    ...over,
  };
}

function session(m: Merchant) {
  return sessions.create(m.id, `anon-${Math.random().toString(36).slice(2)}`, "PROMISE_AI");
}

beforeEach(() => {
  resetDemoData();
  script.intent = null;
  script.rankingInput = [];
});

describe("#16 unparseable deadline is never silently dropped", () => {
  it("asks a clarification while the budget allows, then shows offers explicitly marked as not deadline-checked", async () => {
    const m = florist();
    const sid = session(m);
    script.intent = intent({ deadlineText: "к полуночи", deadlineLocalTime: "24:00" });

    const t1 = await handleBuyerMessage(m, sid, null, "Букет к полуночи");
    expect(t1.kind).toBe("CLARIFICATION");
    expect(t1.reply).toMatch(/^❓ Не получилось понять срок «к полуночи»/);
    expect(t1.derived.warnings).toContain("Не удалось разобрать срок — уточните время");

    const t2 = await handleBuyerMessage(m, sid, t1.conversationId, "ну к полуночи же");
    expect(t2.kind).toBe("CLARIFICATION");

    // Clarification budget (2) is spent: offers are shown but say the deadline was not checked.
    const t3 = await handleBuyerMessage(m, sid, t1.conversationId, "к полуночи!");
    expect(t3.kind).toBe("OFFERS");
    expect(t3.reply).toMatch(/^⚠ Срок «к полуночи» не распознан/);
    expect(t3.offers.length).toBeGreaterThan(0);
    for (const o of t3.offers) {
      expect(o.deadlineIso).toBeNull();
      expect(o.tradeoffs[0]).toBe("Срок не проверен: время доставки не распознано");
    }
  });

  it("a valid deadline is unaffected", async () => {
    const m = florist();
    script.intent = intent();
    const t = await handleBuyerMessage(m, session(m), null, "Букет к 19:00 завтра");
    expect(t.kind).toBe("OFFERS");
    expect(t.offers.every((o) => o.deadlineIso !== null && !o.tradeoffs.some((x) => x.startsWith("Срок не проверен")))).toBe(true);
  });
});

describe("#17 quantity above the per-order limit", () => {
  it("tells the buyer the limit instead of silently using 1", async () => {
    const m = florist();
    const sid = session(m);
    script.intent = intent({ quantity: 30 });
    const t1 = await handleBuyerMessage(m, sid, null, "30 букетов к 19:00 завтра");
    expect(t1.kind).toBe("CLARIFICATION");
    expect(t1.offers).toEqual([]);
    expect(t1.reply).toContain(`не больше ${MAX_QUANTITY_PER_ORDER} шт., а вы просили 30`);
    expect(t1.derived.quantity).toBe(30);

    await handleBuyerMessage(m, sid, t1.conversationId, "30");
    // Out of clarification rounds: still no offers for a different quantity.
    const t3 = await handleBuyerMessage(m, sid, t1.conversationId, "30!");
    expect(t3.kind).toBe("NO_MATCH");
    expect(t3.offers).toEqual([]);
    expect(t3.reply).toContain(`до ${MAX_QUANTITY_PER_ORDER} шт.`);
  });

  it("after the buyer names a valid quantity, offers use it", async () => {
    const m = florist();
    script.intent = intent({ quantity: 2 });
    const t = await handleBuyerMessage(m, session(m), null, "2 букета");
    expect(t.kind).toBe("OFFERS");
    expect(t.offers.every((o) => o.quantity === 2 && o.totalMinor === o.priceMinor * 2 + o.delivery.priceMinor)).toBe(true);
  });
});

describe("#27 without a category the ranking sees every category", () => {
  it("a crowded first category does not push the others out of the shortlist", async () => {
    const m = florist();
    for (let i = 0; i < 10; i++) {
      catalog.upsert(m.id, {
        sku: `cheap-bouquet-${i}`,
        name: `Букет №${i}`,
        description: "Простой букет",
        category: "Букеты",
        priceMinor: 50_000 + i,
        currency: "RUB",
        stock: 5,
        attributes: { prepMinutes: 10 },
        active: true,
      });
    }
    script.intent = intent({ category: null });
    const t = await handleBuyerMessage(m, session(m), null, "Что-нибудь к 19:00 завтра");
    expect(t.kind).toBe("OFFERS");
    const cats = new Set(script.rankingInput.map((sku) => catalog.getBySku(m.id, sku)?.category));
    expect(cats.has("Букеты")).toBe(true);
    expect(cats.has("Композиции")).toBe(true);
    expect(script.rankingInput).toHaveLength(8);
  });
});

describe("#3 end to end: «соя» from the model removes soy items", () => {
  it("soy item is rejected, not offered", async () => {
    const m = florist();
    catalog.upsert(m.id, {
      sku: "soy-candle-box",
      name: "Композиция со свечой",
      description: "Свеча из соевого воска и розы",
      category: "Композиции",
      priceMinor: 300_000,
      currency: "RUB",
      stock: 3,
      attributes: { prepMinutes: 10 },
      active: true,
    });
    script.intent = intent({ category: "Композиции", forbiddenAttributes: ["соя"] });
    const t = await handleBuyerMessage(m, session(m), null, "Композицию без сои к 19:00 завтра");
    expect(t.offers.map((o) => o.sku)).not.toContain("soy-candle-box");
    expect(t.rejected).toContainEqual({ sku: "soy-candle-box", name: "Композиция со свечой", reason: "содержит то, что покупатель исключил" });
  });
});
