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
] as const;
export type FakeToolName = (typeof ALL_FAKE_TOOLS)[number];

/**
 * - hang:               never answers (client times out); nothing is created.
 * - hang_after_create:  creates the payment on the "YooKassa side" (hidden from get_payments
 *                       until revealHidden()) and never answers — the classic lost-response case.
 * - is_error:           answers with isError: true (provider rejected the request).
 * - wrong_amount:       answers with an amount 1.00 higher than requested / stored.
 * - garbage:            answers with non-JSON prose.
 * - echo_token:         includes the bearer token and an Authorization header in the payload.
 * - canceled_on_create: create_payment immediately returns a payment in status "canceled".
 */
export type FailureMode = "hang" | "hang_after_create" | "is_error" | "wrong_amount" | "garbage" | "echo_token" | "canceled_on_create";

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
  readonly calls: RecordedCall[] = [];
  readonly connections: McpConnectionConfig[] = [];
  listToolsCount = 0;
  enabledTools: Set<FakeToolName>;
  responseStyle: ResponseStyle = "text";
  private failures = new Map<FakeToolName, FailureMode[]>();
  private seq = 0;

  constructor(opts: { tools?: readonly FakeToolName[] } = {}) {
    this.enabledTools = new Set(opts.tools ?? ALL_FAKE_TOOLS);
  }

  /* ---------------- test controls ---------------- */

  reset(opts: { tools?: readonly FakeToolName[] } = {}) {
    this.payments.clear();
    this.refunds.clear();
    this.calls.length = 0;
    this.connections.length = 0;
    this.listToolsCount = 0;
    this.failures.clear();
    this.enabledTools = new Set(opts.tools ?? ALL_FAKE_TOOLS);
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
