import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PaymentPanel, RefundCard, StaffPanel, checkoutMode, staffPaymentOptions } from "@/app/promise/[id]/promise-client";
import type { PromiseView } from "@/lib/server/views";

type Attempt = PromiseView["payments"][number];

function attempt(over: Partial<Attempt>): Attempt {
  return {
    id: "pay_1",
    externalPaymentId: null,
    providerStatus: null,
    attemptState: "OUTCOME_UNKNOWN",
    confirmationUrl: null,
    amountMinor: 350_000,
    currency: "RUB",
    description: "PR-1",
    error: null,
    checkCount: 0,
    lastCheckedAt: null,
    createdAt: "2026-12-05T10:00:00.000Z",
    active: true,
    ...over,
  } as Attempt;
}

function caps(over: Partial<PromiseView["capabilities"]>): PromiseView["capabilities"] {
  return {
    configured: true,
    status: "HEALTHY",
    liveCheckout: true,
    canCheckStatus: true,
    canListPayments: true,
    canReadRefunds: true,
    canCreateRefund: true,
    canReadReceipts: false,
    canCreateInvoice: false,
    canReadInvoice: false,
    tools: ["create_payment", "get_payment"],
    lastCheckedAt: null,
    lastError: null,
    message: null,
    ...over,
  };
}

function view(over: { status?: string; payments?: Attempt[]; capabilities?: PromiseView["capabilities"]; refundable?: Partial<PromiseView["refundable"]>; refunds?: unknown[] } = {}): PromiseView {
  return {
    promise: { id: "p1", code: "PR-1", status: over.status ?? "AWAITING_HUMAN", amountMinor: 350_000, paymentMode: "LIVE_MCP" },
    merchant: { id: "m1", name: "Shop", timezone: "Europe/Moscow", rescueBudgetMinor: 50_000, receiptsEnabled: true, demoOrdersWithoutPayment: true },
    payments: over.payments ?? [],
    refunds: over.refunds ?? [],
    refundable: { paymentId: null, externalPaymentId: null, paidMinor: 0, refundedMinor: 0, availableMinor: 0, inProgress: false, ...over.refundable },
    capabilities: over.capabilities ?? caps({}),
    timeline: [],
    actions: [],
    agentRuns: [],
    mcpTraces: [],
    asStaff: true,
  } as unknown as PromiseView;
}

const noop = () => undefined;
const staff = (v: PromiseView, error: string | null = null) =>
  renderToStaticMarkup(createElement(StaffPanel, { view: v, busy: null, hasPendingAction: false, error, onDelay: noop, onDelivered: noop, onResolve: noop, onCheckPayment: noop }));

describe("staffPaymentOptions (mirrors staffResolvePayment guards)", () => {
  it("offers «Платёж не создан» only for OUTCOME_UNKNOWN without any provider payment", () => {
    expect(staffPaymentOptions("PAYMENT_PENDING", attempt({}))?.confirmNotCreated).toBe(true);
    expect(staffPaymentOptions("PAYMENT_PENDING", attempt({ externalPaymentId: "2f000000-000f-5000-8000-000000000001" }))?.confirmNotCreated).toBe(false);
    expect(staffPaymentOptions("PAYMENT_PENDING", attempt({ providerStatus: "pending" }))?.confirmNotCreated).toBe(false);
  });

  it("MANUAL_REVIEW (several provider payments found) offers only adopt", () => {
    const o = staffPaymentOptions("AWAITING_HUMAN", attempt({ attemptState: "MANUAL_REVIEW", error: "Найдено 2 платежей" }));
    expect(o).toMatchObject({ confirmNotCreated: false, adopt: true, cancelMismatch: false });
  });

  it("MISMATCH offers cancel_mismatch only, never «не создан» or adopt", () => {
    const o = staffPaymentOptions("AWAITING_HUMAN", attempt({ attemptState: "MISMATCH", externalPaymentId: "ext-1-xxxx", providerStatus: "pending" }));
    expect(o).toMatchObject({ confirmNotCreated: false, adopt: false, cancelMismatch: true });
  });

  it("CREATING offers a status check (the server recovers a stale attempt), nothing that unlocks create_payment", () => {
    expect(staffPaymentOptions("PAYMENT_PENDING", attempt({ attemptState: "CREATING" }))).toMatchObject({ checkCreating: true, confirmNotCreated: false, adopt: false, cancelMismatch: false });
  });

  it("no decision block once the Promise no longer waits for a payment decision (e.g. CANCELLED after cancel_mismatch)", () => {
    expect(staffPaymentOptions("CANCELLED", attempt({ attemptState: "MISMATCH" }))).toBeNull();
    expect(staffPaymentOptions("APPROVED", attempt({}))).toBeNull();
    expect(staffPaymentOptions("PAYMENT_PENDING", attempt({ attemptState: "PENDING" }))).toBeNull();
    expect(staffPaymentOptions("PAYMENT_PENDING", null)).toBeNull();
  });
});

describe("StaffPanel render", () => {
  it("MISMATCH: shows the payment id and the cancel button; no «Платёж не создан»", () => {
    const html = staff(view({ payments: [attempt({ attemptState: "MISMATCH", externalPaymentId: "2f-mismatch-id", providerStatus: "waiting_for_capture", error: "сумма 1 ₽ вместо 3 500 ₽" })] }));
    expect(html).toContain("2f-mismatch-id");
    expect(html).toContain("сумма 1 ₽ вместо 3 500 ₽");
    expect(html).toContain("Отменить обещание (платёж не совпадает с условиями)");
    expect(html).not.toContain(">Платёж не создан</button>");
    expect(html).not.toContain("Привязать платёж");
  });

  it("after cancel_mismatch (CANCELLED, attempt still locked) no dead resolve button is shown", () => {
    const html = staff(view({ status: "CANCELLED", payments: [attempt({ attemptState: "MISMATCH", externalPaymentId: "2f-mismatch-id" })] }));
    expect(html).not.toContain("Сверка платежа");
    expect(html).not.toContain("Отменить обещание");
  });

  it("MANUAL_REVIEW: adopt only", () => {
    const html = staff(view({ payments: [attempt({ attemptState: "MANUAL_REVIEW", error: "Найдено 2 платежей с кодом PR-1" })] }));
    expect(html).toContain("Привязать платёж");
    expect(html).not.toContain(">Платёж не создан</button>");
  });

  it("CREATING: shows a working check button", () => {
    const html = staff(view({ status: "PAYMENT_PENDING", payments: [attempt({ attemptState: "CREATING" })] }));
    expect(html).toContain("Проверить попытку оплаты");
    expect(html).not.toContain(">Платёж не создан</button>");
  });

  it("shows the 409 message of the last staff decision inside the panel", () => {
    const html = staff(view({ payments: [attempt({})] }), "В описании платежа X нет кода PR-1 — это не платёж этого Promise, сопоставление отклонено");
    expect(html).toContain("сопоставление отклонено");
    expect(html).toContain(">Платёж не создан</button>");
  });
});

describe("PaymentPanel when a token is configured but MCP discovery failed", () => {
  const render = (c: PromiseView["capabilities"]) =>
    renderToStaticMarkup(createElement(PaymentPanel, { view: view({ status: "APPROVED", capabilities: c }), busy: null, onPay: noop, onCheck: noop, onDemo: noop, onCancel: noop }));

  it("classifies capabilities", () => {
    expect(checkoutMode(caps({}))).toBe("live");
    expect(checkoutMode(caps({ liveCheckout: false, status: "ERROR" }))).toBe("mcp_unavailable");
    expect(checkoutMode(caps({ liveCheckout: false, status: "REAUTH_REQUIRED" }))).toBe("mcp_unavailable");
    expect(checkoutMode(caps({ liveCheckout: false, status: "NOT_CONFIGURED" }))).toBe("mcp_unavailable");
    expect(checkoutMode(caps({ liveCheckout: false, status: "MISSING_TOOLS" }))).toBe("no_mcp");
    expect(checkoutMode(caps({ configured: false, liveCheckout: false, status: "NOT_CONFIGURED" }))).toBe("no_mcp");
  });

  it("ERROR: honest notice and a retry button, no demo order (the server refuses it with 503)", () => {
    const html = render(caps({ liveCheckout: false, status: "ERROR", lastError: "fetch failed" }));
    expect(html).toContain("MCP ЮKassa временно недоступен");
    expect(html).toContain("fetch failed");
    expect(html).toContain("Повторить попытку оплаты");
    expect(html).not.toContain("демо-заказ без оплаты</button>");
    expect(html).not.toContain("Оформить демо-заказ");
  });

  it("MISSING_TOOLS keeps the demo path (the server allows it)", () => {
    const html = render(caps({ liveCheckout: false, status: "MISSING_TOOLS", lastError: "tools/list не содержит create_payment/get_payment" }));
    expect(html).toContain("Оформить демо-заказ без оплаты");
  });
});

describe("RefundCard", () => {
  const render = (v: PromiseView) => renderToStaticMarkup(createElement(RefundCard, { view: v, busy: null, onRequest: noop }));

  it("explains why the form is hidden while a refund holds the lock, and shows Russian state labels", () => {
    const html = render(
      view({
        status: "FULFILLED",
        refundable: { paymentId: "pay_1", paidMinor: 350_000, availableMinor: 0, inProgress: true },
        refunds: [{ id: "r1", state: "OUTCOME_UNKNOWN", amountMinor: 100_000, reason: "брак", externalRefundId: null, error: null }],
      }),
    );
    expect(html).toContain("Предыдущий возврат ещё обрабатывается");
    expect(html).toContain("Результат неизвестен — нужна сверка");
    expect(html).not.toContain("Запросить возврат");
  });
});
