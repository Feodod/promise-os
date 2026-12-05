import { expect } from "vitest";
import { FakeYooKassaMcp, type FakeToolName } from "./fake-yookassa-mcp";
import { setTransportFactoryForTests } from "@/lib/server/mcp/client";
import { resetDemoData } from "@/lib/server/seed";
import { merchants, promises, sessions, type Merchant, type PromiseRecord } from "@/lib/server/repo";
import { handleBuyerMessage } from "@/lib/server/agent/assistant";
import { approvePromise, createPromiseFromOffer } from "@/lib/server/promise-service";
import { startPayment, refreshPayment } from "@/lib/server/payment-service";

export const BUYER_EMAIL = "buyer.private@example.com";
export const CONTACT = { email: BUYER_EMAIL, address: "Москва, ул. Тестовая, д. 1, кв. 2" };

/** Deadline tomorrow 19:00 Moscow: always in the future and far beyond the 90-minute lead time. */
export const FLORIST_MESSAGE = "Нужен букет до 5000 ₽ к 19:00 завтра, мама любит розы";

export function installFake(opts: { tools?: readonly FakeToolName[] } = {}): FakeYooKassaMcp {
  const fake = new FakeYooKassaMcp(opts);
  setTransportFactoryForTests(fake.factory());
  return fake;
}

/** Fresh seed data (also clears discovery cache in merchant_integrations). */
export function resetWorld(fake?: FakeYooKassaMcp, opts: { tools?: readonly FakeToolName[] } = {}) {
  resetDemoData();
  fake?.reset(opts);
}

export function merchant(id: "florist-demo" | "bakery-demo" = "florist-demo"): Merchant {
  const m = merchants.get(id);
  if (!m) throw new Error(`merchant ${id} not seeded`);
  return m;
}

export function newSession(m: Merchant, mode: "PROMISE_AI" | "BASELINE" = "PROMISE_AI"): string {
  return sessions.create(m.id, `anon-${Math.random().toString(36).slice(2)}`, mode);
}

/** Buyer message → offers → Promise for `sku` (READY_FOR_APPROVAL). */
export async function promiseFromChat(m: Merchant, message = FLORIST_MESSAGE, sku = "bouquet-classic") {
  const sessionId = newSession(m);
  const turn = await handleBuyerMessage(m, sessionId, null, message);
  expect(turn.kind).toBe("OFFERS");
  expect(turn.offers.map((o) => o.sku)).toContain(sku);
  const promise = createPromiseFromOffer(m, sessionId, turn.conversationId, sku);
  return { sessionId, turn, promise };
}

export async function approvedPromise(m: Merchant, sku = "bouquet-classic"): Promise<PromiseRecord> {
  const { promise } = await promiseFromChat(m, FLORIST_MESSAGE, sku);
  return approvePromise(m, promise, { termsVersion: promise.termsVersion, termsHash: promise.termsHash, contact: CONTACT });
}

/** Approved → create_payment → provider marks succeeded → get_payment → PAID → FULFILLMENT_MONITORING. */
export async function paidPromise(m: Merchant, fake: FakeYooKassaMcp, sku = "bouquet-classic"): Promise<PromiseRecord> {
  const approved = await approvedPromise(m, sku);
  const started = await startPayment(m, approved.id);
  expect(started.payment.externalPaymentId).toBeTruthy();
  fake.setPaymentStatus(started.payment.externalPaymentId!, "succeeded");
  const refreshed = await refreshPayment(m, approved.id, { force: true });
  expect(refreshed.promise.status).toBe("FULFILLMENT_MONITORING");
  return promises.get(m.id, approved.id)!;
}
