import crypto from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { McpConnectionConfig, TransportFactory } from "@/lib/server/mcp/client";

/**
 * In-memory stand-in for the YooKassa MCP server (hackathon flavour). It speaks real MCP
 * (initialize, tools/list, tools/call) over InMemoryTransport, keeps payments/refunds in memory,
 * counts calls and can be told to misbehave on the next call of a given tool.
 */

export const ALL_FAKE_TOOLS = [
  "create_payment",
  "get_payment",
  "get_payments",
  "get_refunds",
  "create_refund",
  "get_refund",
  "get_receipts",
  "create_invoice",
  "get_invoice",
] as const;
export type FakeToolName = (typeof ALL_FAKE_TOOLS)[number];

/**
 * Tools enabled when no list is given: everything except the invoice tools (older tests assert the exact tools/list).
 * Sales-recovery tests opt in with installFake({ tools: ALL_FAKE_TOOLS }); reset() then keeps that set by default.
 */
export const DEFAULT_FAKE_TOOLS: readonly FakeToolName[] = ALL_FAKE_TOOLS.filter((t) => t !== "create_invoice" && t !== "get_invoice");

/**
 * - hang:               never answers (client times out); nothing is created.
 * - hang_after_create:  creates the payment on the "YooKassa side" (hidden from get_payments
 *                       until revealHidden()) and never answers — the classic lost-response case.
 * - is_error:           answers with isError: true (provider rejected the request).
 * - wrong_amount:       answers with an amount 1.00 higher than requested / stored.
 * - garbage:            answers with non-JSON prose.
 * - echo_token:         includes the bearer token and an Authorization header in the payload.
 * - canceled_on_create: create_payment immediately returns a payment in status "canceled".
 * - internal_error:     isError without a "rejected before execution" marker (for create_* → OUTCOME_UNKNOWN);
 *                       create_invoice still creates the invoice first, like an upstream timeout would.
 * - bad_schema:         create_invoice / get_invoice answer with an object that is not a valid invoice (id too short).
 *
 * create_invoice / get_invoice support: hang, hang_after_create, is_error, internal_error, wrong_amount, garbage,
 * echo_token, bad_schema.
 */
export type FailureMode =
  | "hang"
  | "hang_after_create"
  | "is_error"
  | "wrong_amount"
  | "garbage"
  | "echo_token"
  | "canceled_on_create"
  | "internal_error"
  | "bad_schema";

export type FakePayment = {
  id: string;
  status: string;
  paid: boolean;
  amount: { value: string; currency: string };
  description: string | null;
  confirmation: { type: "redirect"; confirmation_url: string };
  created_at: string;
  test: true;
  receipt?: unknown;
  hiddenFromList?: boolean;
};

export type FakeRefund = {
  id: string;
  payment_id: string;
  status: string;
  amount: { value: string; currency: string };
  description: string | null;
  created_at: string;
};

export type FakeInvoice = {
  /** 39 characters, like the live schema: "in-" + UUID. */
  id: string;
  status: "pending" | "succeeded" | "canceled";
  amount: { value: string; currency: string };
  description: string | null;
  cart: unknown[];
  expires_at: string;
  url: string;
  payment_details?: { id: string; status: string };
  created_at: string;
  receipt?: unknown;
  test: true;
};

export type RecordedCall = { tool: FakeToolName; args: Record<string, unknown> };

export type ResponseStyle = "text" | "structured";

function toMinor(value: string): number {
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(value);
  if (!m) throw new Error(`bad amount ${value}`);
  return Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
}
function toValue(minor: number): string {
  return `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, "0")}`;
}

export class FakeYooKassaMcp {
  readonly payments = new Map<string, FakePayment>();
  readonly refunds = new Map<string, FakeRefund>();
  readonly invoices = new Map<string, FakeInvoice>();
  readonly calls: RecordedCall[] = [];
  readonly connections: McpConnectionConfig[] = [];
  listToolsCount = 0;
  enabledTools: Set<FakeToolName>;
  responseStyle: ResponseStyle = "text";
  private failures = new Map<FakeToolName, FailureMode[]>();
  private seq = 0;
  /** Tool set restored by reset() without an explicit list: the constructor's list, else DEFAULT_FAKE_TOOLS. */
  private readonly defaultTools: readonly FakeToolName[];

  constructor(opts: { tools?: readonly FakeToolName[] } = {}) {
    this.defaultTools = opts.tools ?? DEFAULT_FAKE_TOOLS;
    this.enabledTools = new Set(this.defaultTools);
  }

  /* ---------------- test controls ---------------- */

  reset(opts: { tools?: readonly FakeToolName[] } = {}) {
    this.payments.clear();
    this.refunds.clear();
    this.invoices.clear();
    this.calls.length = 0;
    this.connections.length = 0;
    this.listToolsCount = 0;
    this.failures.clear();
    this.enabledTools = new Set(opts.tools ?? this.defaultTools);
    this.responseStyle = "text";
  }

  failNext(tool: FakeToolName, mode: FailureMode) {
    const q = this.failures.get(tool) ?? [];
    q.push(mode);
    this.failures.set(tool, q);
  }

  count(tool: FakeToolName): number {
    return this.calls.filter((c) => c.tool === tool).length;
  }

  callsOf(tool: FakeToolName): RecordedCall[] {
    return this.calls.filter((c) => c.tool === tool);
  }

  setPaymentStatus(id: string, status: "pending" | "waiting_for_capture" | "succeeded" | "canceled") {
    const p = this.payments.get(id);
    if (!p) throw new Error(`fake: no payment ${id}`);
    p.status = status;
    p.paid = status === "succeeded" || status === "waiting_for_capture";
  }

  /** Simulate a payment created outside of the app (e.g. for ambiguity in reconciliation). */
  injectPayment(p: Partial<FakePayment> & { amount: { value: string; currency: string }; description: string }): FakePayment {
    const payment: FakePayment = {
      id: this.nextId("pay"),
      status: "pending",
      paid: false,
      confirmation: { type: "redirect", confirmation_url: "https://yoomoney.test/checkout/injected" },
      created_at: new Date().toISOString(),
      test: true,
      ...p,
    };
    this.payments.set(payment.id, payment);
    return payment;
  }

  injectRefund(r: Omit<FakeRefund, "id" | "created_at">): FakeRefund {
    const refund: FakeRefund = { id: this.nextId("rf"), created_at: new Date().toISOString(), ...r };
    this.refunds.set(refund.id, refund);
    return refund;
  }

  /**
   * The buyer pays the invoice on the YooKassa page: a payment (succeeded by default) for the invoice amount is
   * created and linked through payment_details; the invoice becomes succeeded when the payment did.
   */
  payInvoice(id: string, opts: { paymentStatus?: "succeeded" | "pending" | "waiting_for_capture" | "canceled"; amountValue?: string } = {}): FakePayment {
    const inv = this.invoices.get(id);
    if (!inv) throw new Error(`fake: no invoice ${id}`);
    if (inv.status !== "pending") throw new Error(`fake: invoice ${id} is ${inv.status}, cannot be paid`);
    const status = opts.paymentStatus ?? "succeeded";
    const payment = this.injectPayment({
      status,
      paid: status === "succeeded" || status === "waiting_for_capture",
      amount: { value: opts.amountValue ?? inv.amount.value, currency: inv.amount.currency },
      description: inv.description ?? "",
    });
    inv.payment_details = { id: payment.id, status };
    if (status === "succeeded") inv.status = "succeeded";
    return payment;
  }

  setInvoiceStatus(id: string, status: FakeInvoice["status"]) {
    const inv = this.invoices.get(id);
    if (!inv) throw new Error(`fake: no invoice ${id}`);
    inv.status = status;
  }

  /** An invoice that exists on the "YooKassa side" without a create_invoice call from the app (e.g. for adopt tests). */
  injectInvoice(p: Partial<FakeInvoice> & { amount: { value: string; currency: string } }): FakeInvoice {
    const id = this.nextInvoiceId();
    const invoice: FakeInvoice = {
      id,
      status: "pending",
      description: null,
      cart: [],
      expires_at: new Date(Date.now() + 24 * 3600_000).toISOString(),
      url: `https://yookassa.test/invoices/${id}`,
      created_at: new Date().toISOString(),
      test: true,
      ...p,
    };
    this.invoices.set(invoice.id, invoice);
    return invoice;
  }

  revealHidden() {
    for (const p of this.payments.values()) p.hiddenFromList = false;
  }

  /** Transport factory for setTransportFactoryForTests: one fresh McpServer per MCP session. */
  factory(): TransportFactory {
    return (cfg) => {
      this.connections.push(cfg);
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const server = this.buildServer(cfg);
      void server.connect(serverTransport);
      return clientTransport;
    };
  }

  /* ---------------- internals ---------------- */

  private nextId(prefix: string) {
    this.seq += 1;
    return `${prefix}_${String(this.seq).padStart(4, "0")}_${crypto.randomBytes(3).toString("hex")}`;
  }

  private nextInvoiceId() {
    return `in-${crypto.randomUUID()}`;
  }

  private takeFailure(tool: FakeToolName): FailureMode | null {
    const q = this.failures.get(tool);
    if (!q || q.length === 0) return null;
    return q.shift() ?? null;
  }

  private ok(payload: unknown): CallToolResult {
    const text = JSON.stringify(payload);
    if (this.responseStyle === "structured") {
      return { content: [{ type: "text", text }], structuredContent: payload as Record<string, unknown> };
    }
    return { content: [{ type: "text", text }] };
  }

  private error(code: string, description: string): CallToolResult {
    return { isError: true, content: [{ type: "text", text: JSON.stringify({ type: "error", code, description }) }] };
  }

  private hang(signal: AbortSignal): Promise<CallToolResult> {
    return new Promise((resolve) => {
      const done = () => resolve(this.error("timeout", "fake hang released"));
      if (signal.aborted) return done();
      signal.addEventListener("abort", done, { once: true });
      setTimeout(done, 10_000).unref();
    });
  }

  private publicPayment(p: FakePayment) {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { hiddenFromList: _h, ...rest } = p;
    return rest;
  }

  /**
   * As the live get_invoice / create_invoice output schema: no created_at at all, and expires_at "only for invoices
   * in status pending" (.data/invoice_tools.json). The fake keeps both internally for its own bookkeeping.
   */
  private publicInvoice(inv: FakeInvoice) {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { cart: _c, receipt: _r, created_at: _t, expires_at, ...rest } = inv;
    return inv.status === "pending" ? { ...rest, expires_at } : rest;
  }

  private buildServer(cfg: McpConnectionConfig): McpServer {
    const server = new McpServer({ name: "fake-yookassa-mcp", version: "0.0.1" });
    const Args = z.looseObject({});
    const register = (name: FakeToolName, description: string, handler: (args: Record<string, unknown>, signal: AbortSignal) => Promise<CallToolResult> | CallToolResult) => {
      if (!this.enabledTools.has(name)) return;
      server.registerTool(name, { description, inputSchema: Args }, async (args: Record<string, unknown>, extra: { signal: AbortSignal }) => {
        this.calls.push({ tool: name, args: JSON.parse(JSON.stringify(args)) });
        return handler(args, extra.signal);
      });
    };

    register("create_payment", "Создать платёж", async (args, signal) => {
      const failure = this.takeFailure("create_payment");
      const amount = args.amount as { value?: unknown; currency?: unknown } | undefined;
      if (failure === "hang") return this.hang(signal);
      if (failure === "is_error") return this.error("invalid_request", "Receipt is required");
      if (failure === "garbage") return { content: [{ type: "text", text: "Платёж, наверное, создан. Проверьте позже." }] };
      if (!amount || typeof amount.value !== "string" || typeof amount.currency !== "string") {
        return this.error("invalid_request", "amount.value/amount.currency required");
      }
      const id = this.nextId("pay");
      const payment: FakePayment = {
        id,
        status: "pending",
        paid: false,
        amount: { value: amount.value, currency: amount.currency },
        description: typeof args.description === "string" ? args.description : null,
        confirmation: { type: "redirect", confirmation_url: `https://yoomoney.test/checkout/${id}` },
        created_at: new Date().toISOString(),
        test: true,
        ...(args.receipt ? { receipt: args.receipt } : {}),
      };
      if (failure === "canceled_on_create") payment.status = "canceled";
      this.payments.set(id, payment);
      if (failure === "hang_after_create") {
        payment.hiddenFromList = true;
        return this.hang(signal);
      }
      const out: Record<string, unknown> = { ...this.publicPayment(payment) };
      if (failure === "wrong_amount") out.amount = { value: toValue(toMinor(amount.value) + 100), currency: amount.currency };
      if (failure === "echo_token") {
        out.metadata = { debug: `Authorization: Bearer ${cfg.token}`, raw_token: cfg.token };
      }
      return this.ok(out);
    });

    register("get_payment", "Получить платёж", async (args, signal) => {
      const failure = this.takeFailure("get_payment");
      if (failure === "hang") return this.hang(signal);
      if (failure === "is_error") return this.error("internal", "temporary failure");
      const id = String(args.id ?? args.payment_id ?? "");
      const p = this.payments.get(id);
      if (!p) return this.error("not_found", `payment ${id} not found`);
      const out: Record<string, unknown> = { ...this.publicPayment(p) };
      if (failure === "wrong_amount") out.amount = { value: toValue(toMinor(p.amount.value) + 100), currency: p.amount.currency };
      return this.ok(out);
    });

    register("get_payments", "Список платежей", async (args, signal) => {
      const failure = this.takeFailure("get_payments");
      if (failure === "hang") return this.hang(signal);
      if (failure === "is_error") return this.error("internal", "temporary failure");
      const gte = typeof args.created_at_gte === "string" ? Date.parse(args.created_at_gte) : -Infinity;
      const lte = typeof args.created_at_lte === "string" ? Date.parse(args.created_at_lte) : Infinity;
      const items = [...this.payments.values()]
        .filter((p) => !p.hiddenFromList)
        .filter((p) => Date.parse(p.created_at) >= gte && Date.parse(p.created_at) <= lte)
        .filter((p) => (typeof args.status === "string" ? p.status === args.status : true))
        .map((p) => this.publicPayment(p));
      return this.ok({ type: "list", items, next_cursor: null });
    });

    register("create_refund", "Создать возврат", async (args, signal) => {
      const failure = this.takeFailure("create_refund");
      if (failure === "hang") return this.hang(signal);
      if (failure === "is_error") return this.error("invalid_request", "refund rejected");
      const paymentId = String(args.payment_id ?? "");
      const p = this.payments.get(paymentId);
      const amount = args.amount as { value?: unknown; currency?: unknown } | undefined;
      if (!p) return this.error("not_found", "payment not found");
      if (!amount || typeof amount.value !== "string" || typeof amount.currency !== "string") return this.error("invalid_request", "amount required");
      const already = [...this.refunds.values()].filter((r) => r.payment_id === paymentId && r.status !== "canceled").reduce((s, r) => s + toMinor(r.amount.value), 0);
      if (already + toMinor(amount.value) > toMinor(p.amount.value)) return this.error("invalid_request", "refund exceeds payment");
      const refund: FakeRefund = {
        id: this.nextId("rf"),
        payment_id: paymentId,
        status: "succeeded",
        amount: { value: amount.value, currency: amount.currency },
        description: typeof args.description === "string" ? args.description : null,
        created_at: new Date().toISOString(),
      };
      this.refunds.set(refund.id, refund);
      return this.ok(refund);
    });

    register("get_refund", "Получить возврат", async (args) => {
      const r = this.refunds.get(String(args.id ?? args.refund_id ?? ""));
      return r ? this.ok(r) : this.error("not_found", "refund not found");
    });

    register("get_refunds", "Список возвратов", async (args) => {
      const failure = this.takeFailure("get_refunds");
      if (failure === "is_error") return this.error("internal", "temporary failure");
      const items = [...this.refunds.values()].filter((r) => (typeof args.payment_id === "string" ? r.payment_id === args.payment_id : true));
      return this.ok({ type: "list", items, next_cursor: null });
    });

    register("create_invoice", "Создаёт счет на оплату через ЮKassa", async (args, signal) => {
      const failure = this.takeFailure("create_invoice");
      if (failure === "hang") return this.hang(signal);
      if (failure === "is_error") return this.error("invalid_request", "Invoice rejected");
      if (failure === "garbage") return { content: [{ type: "text", text: "Счёт, наверное, создан. Проверьте позже." }] };
      const invalid = validateInvoiceArgs(args);
      if (invalid) return this.error("invalid_request", invalid);
      const amount = args.amount as { value: string; currency: string };
      const id = this.nextInvoiceId();
      const invoice: FakeInvoice = {
        id,
        status: "pending",
        amount: { value: amount.value, currency: amount.currency },
        description: typeof args.description === "string" ? args.description : null,
        cart: JSON.parse(JSON.stringify(args.cart)) as unknown[],
        expires_at: String(args.expires_at),
        url: `https://yookassa.test/invoices/${id}`,
        created_at: new Date().toISOString(),
        test: true,
        ...(args.receipt ? { receipt: args.receipt } : {}),
      };
      this.invoices.set(id, invoice);
      if (failure === "hang_after_create") return this.hang(signal);
      if (failure === "internal_error") return this.error("internal_server_error", "upstream timeout");
      const out: Record<string, unknown> = { ...this.publicInvoice(invoice) };
      if (failure === "wrong_amount") out.amount = { value: toValue(toMinor(amount.value) + 100), currency: amount.currency };
      if (failure === "bad_schema") out.id = "inv_short";
      if (failure === "echo_token") out.metadata = { debug: `Authorization: Bearer ${cfg.token}`, raw_token: cfg.token };
      return this.ok(out);
    });

    register("get_invoice", "Возвращает счет", async (args, signal) => {
      const failure = this.takeFailure("get_invoice");
      if (failure === "hang") return this.hang(signal);
      if (failure === "is_error" || failure === "internal_error") return this.error("internal", "temporary failure");
      if (failure === "garbage") return { content: [{ type: "text", text: "Счёт где-то есть." }] };
      const id = String(args.id ?? "");
      if (id.length !== 39) return this.error("invalid_request", "id must be 39 characters");
      const inv = this.invoices.get(id);
      if (!inv) return this.error("not_found", `invoice ${id} not found`);
      const out: Record<string, unknown> = { ...this.publicInvoice(inv) };
      if (failure === "wrong_amount") out.amount = { value: toValue(toMinor(inv.amount.value) + 100), currency: inv.amount.currency };
      if (failure === "bad_schema") out.id = "inv_short";
      return this.ok(out);
    });

    register("get_receipts", "Список чеков", async () => this.ok({ type: "list", items: [], next_cursor: null }));

    // Count discovery calls: wrap the tools/list request handler installed by McpServer.
    const lowLevel = server.server as unknown as {
      _requestHandlers: Map<string, (req: unknown, extra: unknown) => Promise<unknown>>;
    };
    const handlers = lowLevel._requestHandlers;
    const listHandler = handlers?.get("tools/list");
    if (listHandler) {
      handlers.set("tools/list", async (req, extra) => {
        this.listToolsCount += 1;
        return listHandler(req, extra);
      });
    }
    return server;
  }
}

/* ---------------- create_invoice validation (fields per the live tools/list schema) ---------------- */

function isMoney(v: unknown): v is { value: string; currency: string } {
  if (!v || typeof v !== "object") return false;
  const m = v as { value?: unknown; currency?: unknown };
  return typeof m.value === "string" && /^\d+(\.\d{1,2})?$/.test(m.value) && typeof m.currency === "string" && m.currency.length > 0;
}

/**
 * Required: amount, cart, expires_at (future date-time); description ≤128; cart lines {description 1..128, price,
 * quantity > 0, discount_price?}; receipt (if sent): customer email|phone, internet, items, tax_system_code.
 * Like YooKassa, the money must add up: Σ cart (discount_price ?? price) × quantity and Σ receipt amount × quantity
 * both equal amount. Returns an error text or null.
 */
export function validateInvoiceArgs(args: Record<string, unknown>): string | null {
  if (!isMoney(args.amount)) return "amount.value/amount.currency required";
  const amountMinor = toMinor(args.amount.value);
  if (amountMinor <= 0) return "amount must be positive";
  if (args.description !== undefined && (typeof args.description !== "string" || args.description.length > 128)) return "description must be ≤128 chars";
  if (typeof args.expires_at !== "string" || Number.isNaN(Date.parse(args.expires_at))) return "expires_at (date-time) required";
  if (Date.parse(args.expires_at) <= Date.now()) return "expires_at must be in the future";
  if (!Array.isArray(args.cart) || args.cart.length === 0) return "cart required";
  let cartMinor = 0;
  for (const raw of args.cart) {
    const line = raw as { description?: unknown; price?: unknown; discount_price?: unknown; quantity?: unknown };
    if (typeof line.description !== "string" || line.description.length < 1 || line.description.length > 128) return "cart.description must be 1..128 chars";
    if (!isMoney(line.price)) return "cart.price required";
    if (line.discount_price !== undefined && !isMoney(line.discount_price)) return "cart.discount_price invalid";
    if (typeof line.quantity !== "number" || !(line.quantity > 0)) return "cart.quantity must be > 0";
    if (line.price.currency !== args.amount.currency) return "cart currency mismatch";
    const unit = line.discount_price ? toMinor(line.discount_price.value) : toMinor(line.price.value);
    if (line.discount_price && unit > toMinor(line.price.value)) return "cart.discount_price above price";
    cartMinor += Math.round(unit * line.quantity);
  }
  if (cartMinor !== amountMinor) return `cart total ${toValue(cartMinor)} does not match amount ${args.amount.value}`;
  if (args.receipt !== undefined) {
    const r = args.receipt as { customer?: { email?: unknown; phone?: unknown }; internet?: unknown; items?: unknown; tax_system_code?: unknown };
    if (!r || typeof r !== "object") return "receipt must be an object";
    if (!r.customer || (typeof r.customer.email !== "string" && typeof r.customer.phone !== "string")) return "receipt.customer.email or phone required";
    if (typeof r.internet !== "boolean") return "receipt.internet required";
    if (typeof r.tax_system_code !== "number" || r.tax_system_code < 1 || r.tax_system_code > 6) return "receipt.tax_system_code required";
    if (!Array.isArray(r.items) || r.items.length === 0 || r.items.length > 100) return "receipt.items required";
    let receiptMinor = 0;
    for (const raw of r.items) {
      const it = raw as Record<string, unknown>;
      if (!isMoney(it.amount)) return "receipt.items.amount required";
      if (typeof it.description !== "string" || it.description.length < 1 || it.description.length > 128) return "receipt.items.description required";
      if (!Number.isInteger(it.quantity) || (it.quantity as number) <= 0) return "receipt.items.quantity must be a positive integer";
      if (typeof it.vat_code !== "number" || it.vat_code < 1 || it.vat_code > 12) return "receipt.items.vat_code required";
      for (const k of ["measure", "payment_mode", "payment_subject"]) if (typeof it[k] !== "string") return `receipt.items.${k} required`;
      receiptMinor += toMinor(it.amount.value) * (it.quantity as number);
    }
    if (receiptMinor !== amountMinor) return `receipt total ${toValue(receiptMinor)} does not match amount ${args.amount.value}`;
  }
  return null;
}
