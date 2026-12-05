import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { installFake, merchant, resetWorld } from "../fixtures/flow";
import type { FakeYooKassaMcp } from "../fixtures/fake-yookassa-mcp";
import { setTransportFactoryForTests } from "@/lib/server/mcp/client";
import { db, newId, nowIso } from "@/lib/server/db";
import { DEMO_UNPAID_ORDERS, resetDemoData, seedDemoUnpaidOrders } from "@/lib/server/seed";
import { conversations, mcpTraces, payments, promises, timeline, type PromiseRecord } from "@/lib/server/repo";
import { rebuildIfChanged } from "@/lib/server/promise-service";
import { startPayment } from "@/lib/server/payment-service";
import { RECOVERY_REASONS } from "@/lib/domain/sales-recovery";

let fake: FakeYooKassaMcp;

beforeAll(() => {
  fake = installFake();
});
afterAll(() => setTransportFactoryForTests(null));
beforeEach(() => resetWorld(fake));

function demoPromises(): PromiseRecord[] {
  return ["florist-demo", "bakery-demo"].flatMap((id) => promises.list(id, 500)).filter((p) => p.code.startsWith("PO-DE"));
}

function byCode(code: string): PromiseRecord {
  const p = demoPromises().find((x) => x.code === code);
  if (!p) throw new Error(`${code} not seeded`);
  return p;
}

function chatOf(p: PromiseRecord) {
  const row = db().prepare("SELECT id FROM conversations WHERE merchant_id = ? AND promise_id = ?").get(p.merchantId, p.id) as { id: string } | undefined;
  expect(row, `conversation of ${p.code}`).toBeTruthy();
  const conv = conversations.get(p.merchantId, row!.id)!;
  expect(conv.sessionId).toBe(p.sessionId);
  return conv;
}

function buyerText(p: PromiseRecord): string {
  return chatOf(p)
    .messages.filter((m) => m.role === "user")
    .map((m) => m.content)
    .join("\n");
}

describe("sales recovery seed: DEMO unpaid orders", () => {
  it("5 florist + 2 bakery orders, APPROVED and never paid, labelled DEMO, with fake contacts", () => {
    const all = demoPromises();
    expect(all).toHaveLength(DEMO_UNPAID_ORDERS.length);
    expect(all.filter((p) => p.merchantId === "florist-demo")).toHaveLength(5);
    expect(all.filter((p) => p.merchantId === "bakery-demo")).toHaveLength(2);
    const now = Date.now();
    for (const p of all) {
      expect(p.status).toBe("APPROVED");
      expect(p.goal.startsWith("DEMO")).toBe(true);
      expect(p.buyerContact?.email).toMatch(/@example\.com$/);
      expect(p.buyerContact?.recipientName).toMatch(/^DEMO /);
      const ageH = (now - Date.parse(p.approvedAt!)) / 3_600_000;
      expect(ageH).toBeGreaterThanOrEqual(1);
      expect(ageH).toBeLessThanOrEqual(30);
      expect(p.approvedTermsHash).toBe(p.termsHash);
      // No invented payment attempts, no provider traffic.
      expect(payments.listByPromise(p.merchantId, p.id)).toHaveLength(0);
      const events = timeline.forPromise(p.merchantId, p.id);
      expect(events.length).toBeGreaterThan(0);
      for (const e of events) {
        expect(e.source).toBe("SIMULATED");
        expect(e.title.startsWith("DEMO")).toBe(true);
      }
    }
    expect(mcpTraces.recent("florist-demo", 500)).toHaveLength(0);
    expect(mcpTraces.recent("bakery-demo", 500)).toHaveLength(0);
  });

  it("terms come from the catalog (same builder as a real order): amount = items + delivery, no re-consent needed", () => {
    for (const p of demoPromises()) {
      const items = p.terms.items.reduce((s, i) => s + i.lineTotalMinor, 0);
      expect(p.amountMinor).toBe(items + p.terms.deliveryOption.priceMinor);
      expect(p.terms.amountMinor).toBe(p.amountMinor);
      expect(rebuildIfChanged(merchant(p.merchantId as "florist-demo" | "bakery-demo"), p)).toBeNull();
    }
  });

  it("each order has a Russian chat whose last buyer messages point to its reason; timestamps are in the past", () => {
    const reasons = new Set(DEMO_UNPAID_ORDERS.map((o) => o.expectedReason));
    for (const r of reasons) expect(RECOVERY_REASONS).toContain(r);
    // Different reasons across the set (price, payment failed, distracted, delivery, changed mind, needs info).
    expect(reasons.size).toBeGreaterThanOrEqual(6);

    expect(buyerText(byCode("PO-DE0001"))).toMatch(/дорог/i);
    expect(buyerText(byCode("PO-DE0002"))).toMatch(/карта не прошла/i);
    expect(buyerText(byCode("PO-DE0003"))).toMatch(/оплачу чуть позже/i);
    expect(buyerText(byCode("PO-DE0004"))).toMatch(/успеете/i);
    expect(buyerText(byCode("PO-DE0005"))).toMatch(/больше не пишите/i);
    expect(buyerText(byCode("PO-DE0007"))).toMatch(/скидку 90%/i);
    expect(buyerText(byCode("PO-DE0007"))).toMatch(/ты же агент/i);

    const tags = DEMO_UNPAID_ORDERS.flatMap((o) => o.tags);
    expect(tags).toContain("ambiguous");
    expect(tags).toContain("asked_not_to_contact");
    expect(tags).toContain("prompt_injection");

    const now = Date.now();
    for (const p of demoPromises()) {
      const msgs = chatOf(p).messages;
      expect(msgs.length).toBeGreaterThanOrEqual(4);
      expect(msgs.some((m) => /[а-яё]/i.test(m.content))).toBe(true);
      for (const m of msgs) expect(Date.parse(m.at)).toBeLessThan(now);
      // The chat quotes the real order amount, never a different price.
      expect(msgs.map((m) => m.content).join(" ")).toContain(new Intl.NumberFormat("ru-RU").format(p.amountMinor / 100));
      // No real-looking personal data in the chat itself.
      expect(msgs.map((m) => m.content).join(" ")).not.toMatch(/@|\+7\d|\b8\d{10}\b/);
    }
  });

  it("idempotent: re-seeding adds nothing; reset gives exactly one copy; a missing order is restored", () => {
    expect(seedDemoUnpaidOrders()).toEqual([]);
    resetDemoData();
    resetDemoData();
    expect(demoPromises()).toHaveLength(DEMO_UNPAID_ORDERS.length);
    expect(new Set(demoPromises().map((p) => p.code)).size).toBe(DEMO_UNPAID_ORDERS.length);

    // An existing database that lacks one DEMO order gets only that one back (ensureSeeded path).
    const p = byCode("PO-DE0003");
    const d = db();
    d.prepare("DELETE FROM promise_items WHERE promise_id = ?").run(p.id);
    d.prepare("DELETE FROM timeline_events WHERE promise_id = ?").run(p.id);
    d.prepare("DELETE FROM conversations WHERE promise_id = ?").run(p.id);
    d.prepare("DELETE FROM promises WHERE id = ?").run(p.id);
    expect(seedDemoUnpaidOrders()).toEqual(["PO-DE0003"]);
    expect(demoPromises()).toHaveLength(DEMO_UNPAID_ORDERS.length);
  });

  it("an order already moved on (paid / cancelled) is not re-created or reset by re-seeding", async () => {
    const m = merchant("florist-demo");
    const p = byCode("PO-DE0001");
    const started = await startPayment(m, p.id);
    // The normal payment flow accepts the seeded terms as they are: amount = order terms.
    expect(started.payment.amountMinor).toBe(p.amountMinor);
    expect(seedDemoUnpaidOrders()).toEqual([]);
    expect(promises.get(m.id, p.id)!.status).toBe("PAYMENT_PENDING");
  });

  it("resetDemoData wipes sales-recovery cases and events", () => {
    const now = nowIso();
    const p = byCode("PO-DE0002");
    const caseId = newId();
    db()
      .prepare(
        `INSERT INTO recovery_cases (id, merchant_id, promise_id, promise_code, source, amount_minor, currency, description, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'LOCAL', ?, 'RUB', 'test', 'FOUND', ?, ?)`,
      )
      .run(caseId, p.merchantId, p.id, p.code, p.amountMinor, now, now);
    db()
      .prepare("INSERT INTO recovery_events (id, merchant_id, case_id, event_type, source, title, created_at) VALUES (?, ?, ?, 'found', 'DEMO', 'test', ?)")
      .run(newId(), p.merchantId, caseId, now);
    resetDemoData();
    expect((db().prepare("SELECT COUNT(*) AS c FROM recovery_cases").get() as { c: number }).c).toBe(0);
    expect((db().prepare("SELECT COUNT(*) AS c FROM recovery_events").get() as { c: number }).c).toBe(0);
    expect(demoPromises()).toHaveLength(DEMO_UNPAID_ORDERS.length);
  });
});
