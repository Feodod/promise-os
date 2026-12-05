import "server-only";
import { z } from "zod";
import { env } from "../env";
import { integrations, mcpTraces, type DiscoveredTool, type McpIntegration } from "../repo";
import { decryptSecret, redact } from "../security";
import { callTool, discoverTools, McpCallError, type McpConnectionConfig } from "./client";

/**
 * YooKassa MCP adapter. Only tools from this allowlist can ever be called, and only if
 * the latest tools/list for the tenant actually contains them.
 */
export const ALLOWED_TOOLS = [
  "create_payment",
  "get_payment",
  // List tools: the live hackathon server names them get_payments / get_refunds;
  // older docs call them get_payments_list / get_refunds_list. We use whichever tools/list reports.
  "get_payments",
  "get_payments_list",
  "get_refund",
  "get_refunds",
  "get_refunds_list",
  "create_refund",
  "get_receipts",
  // Invoices (sales recovery): a hosted invoice page the buyer pays; get_invoice shows payment_details once paid.
  "create_invoice",
  "get_invoice",
] as const;
export type AllowedTool = (typeof ALLOWED_TOOLS)[number];
const MUTATING: AllowedTool[] = ["create_payment", "create_refund", "create_invoice"];

const DISCOVERY_TTL_MS = 10 * 60 * 1000;

/* ------------------------------------------------------------------ */
/* Response schemas (fields per YooKassa MCP docs; unknown fields kept) */
/* ------------------------------------------------------------------ */

const AmountSchema = z.looseObject({
  value: z.union([z.string(), z.number()]).transform((v) => (typeof v === "number" ? v.toFixed(2) : v)),
  currency: z.string(),
});

export const PaymentObjectSchema = z
  .looseObject({
    id: z.string().min(1),
    status: z.string().min(1),
    amount: AmountSchema,
    confirmation_url: z.string().nullish(),
    confirmation: z.looseObject({ confirmation_url: z.string().nullish() }).nullish(),
    description: z.string().nullish(),
    payment_method: z.unknown().optional(),
    payment_method_id: z.string().nullish(),
    created_at: z.string().nullish(),
  })
  .transform((p) => ({ ...p, confirmation_url: p.confirmation_url ?? p.confirmation?.confirmation_url ?? null }));
export type PaymentObject = z.output<typeof PaymentObjectSchema>;

export const PaymentsListSchema = z.looseObject({
  items: z.array(PaymentObjectSchema),
  next_cursor: z.string().nullish(),
});

export const RefundObjectSchema = z.looseObject({
  id: z.string().min(1),
  payment_id: z.string().min(1),
  status: z.string().min(1),
  amount: AmountSchema,
  created_at: z.string().nullish(),
  description: z.string().nullish(),
});
export type RefundObject = z.output<typeof RefundObjectSchema>;

export const RefundsListSchema = z.looseObject({
  items: z.array(RefundObjectSchema),
  next_cursor: z.string().nullish(),
});

export const ReceiptsListSchema = z.looseObject({
  items: z.array(
    z.looseObject({
      id: z.string(),
      type: z.string(),
      status: z.string(),
      payment_id: z.string().nullish(),
      refund_id: z.string().nullish(),
      fiscal_document_number: z.string().nullish(),
      registered_at: z.string().nullish(),
    }),
  ),
  next_cursor: z.string().nullish(),
});

/** Invoice ids are exactly 39 characters per the live tools/list outputSchema (create_invoice / get_invoice). */
export const INVOICE_ID_LENGTH = 39;

export const InvoiceObjectSchema = z.looseObject({
  id: z.string().length(INVOICE_ID_LENGTH),
  status: z.string().min(1),
  amount: AmountSchema,
  description: z.string().nullish(),
  expires_at: z.string().nullish(),
  url: z.string().nullish(),
  // Present only once the invoice has been paid (per the live schema): the YooKassa payment behind it.
  payment_details: z.looseObject({ id: z.string().min(1), status: z.string().min(1) }).nullish(),
  created_at: z.string().nullish(),
});
export type InvoiceObject = z.output<typeof InvoiceObjectSchema>;

/** One line of the invoice cart (what the payer sees on the invoice page). Fields as in the live create_invoice schema. */
export type InvoiceCartItem = {
  description: string;
  /** Full price per unit. */
  price: { value: string; currency: string };
  /** Final per-unit price after a discount; omitted when the buyer pays the full price. */
  discount_price?: { value: string; currency: string };
  quantity: number;
};

/* ------------------------------------------------------------------ */
/* Receipt payload (hackathon MCP: required when receipt mode is on)    */
/* ------------------------------------------------------------------ */

export type ReceiptPayload = {
  customer: { email?: string; phone?: string };
  items: {
    description: string;
    amount: { value: string; currency: string };
    vat_code: number;
    quantity: number;
    measure: "piece";
    payment_subject: string;
    payment_mode: string;
  }[];
  internet: true;
  tax_system_code: number;
};

/* ------------------------------------------------------------------ */
/* Tenant connection                                                   */
/* ------------------------------------------------------------------ */

export type ResolvedConnection =
  | { ok: true; config: McpConnectionConfig; integration: McpIntegration }
  | { ok: false; reason: "NO_INTEGRATION" | "NO_TOKEN" | "DECRYPT_FAILED"; message: string };

export function resolveConnection(merchantId: string): ResolvedConnection {
  const integration = integrations.getMcp(merchantId);
  if (!integration || !integration.secretRef) {
    return { ok: false, reason: "NO_INTEGRATION", message: "MCP ЮKassa не подключён для этого магазина: DEMO / NO LIVE PAYMENT" };
  }
  let token: string | undefined;
  if (integration.secretRef.startsWith("env:")) {
    const name = integration.secretRef.slice(4);
    token = name === "YOOKASSA_MCP_TOKEN" ? env().YOOKASSA_MCP_TOKEN : undefined;
  } else if (integration.secretRef.startsWith("enc:")) {
    try {
      token = decryptSecret(integration.secretRef);
    } catch {
      return { ok: false, reason: "DECRYPT_FAILED", message: "Не удалось расшифровать токен магазина (проверьте ENCRYPTION_KEY)" };
    }
  }
  if (!token) {
    return { ok: false, reason: "NO_TOKEN", message: "Токен MCP не задан (YOOKASSA_MCP_TOKEN в .env): NOT CONFIGURED" };
  }
  const gatewayId = integration.gatewayId ?? (integration.secretRef === "env:YOOKASSA_MCP_TOKEN" ? env().YOOKASSA_GATEWAY_ID ?? null : null);
  return {
    ok: true,
    integration,
    config: { url: env().YOOKASSA_MCP_URL, token, gatewayId, timeoutMs: env().MCP_CALL_TIMEOUT_MS },
  };
}

export type Capabilities = {
  configured: boolean;
  status: McpIntegration["connectionStatus"];
  liveCheckout: boolean;
  canCheckStatus: boolean;
  canListPayments: boolean;
  canReadRefunds: boolean;
  canCreateRefund: boolean;
  canReadReceipts: boolean;
  /** create_invoice is in tools/list (sales recovery: re-issue an invoice). */
  canCreateInvoice: boolean;
  /** get_invoice is in tools/list (sales recovery: track invoice payment). */
  canReadInvoice: boolean;
  tools: string[];
  lastCheckedAt: string | null;
  lastError: string | null;
  message: string | null;
};

export function capabilitiesFromIntegration(integration: McpIntegration | null, configured: boolean, message: string | null): Capabilities {
  const names = new Set((integration?.tools ?? []).map((t) => t.name));
  const healthy = integration?.connectionStatus === "HEALTHY" || integration?.connectionStatus === "MISSING_TOOLS";
  return {
    configured,
    status: integration?.connectionStatus ?? "NOT_CONFIGURED",
    liveCheckout: configured && healthy && names.has("create_payment") && names.has("get_payment"),
    canCheckStatus: configured && names.has("get_payment"),
    canListPayments: configured && (names.has("get_payments") || names.has("get_payments_list")),
    canReadRefunds: configured && (names.has("get_refunds") || names.has("get_refunds_list")),
    canCreateRefund: configured && names.has("create_refund"),
    canReadReceipts: configured && names.has("get_receipts"),
    canCreateInvoice: configured && names.has("create_invoice"),
    canReadInvoice: configured && names.has("get_invoice"),
    tools: [...names],
    lastCheckedAt: integration?.lastCheckedAt ?? null,
    lastError: integration?.lastError ?? null,
    message,
  };
}

/** Run tools/list (cached for 10 minutes unless forced) and persist a safe snapshot. */
export async function ensureDiscovery(merchantId: string, opts: { force?: boolean } = {}): Promise<Capabilities> {
  const conn = resolveConnection(merchantId);
  if (!conn.ok) {
    return capabilitiesFromIntegration(integrations.getMcp(merchantId), false, conn.message);
  }
  const fresh =
    conn.integration.tools &&
    conn.integration.lastCheckedAt &&
    Date.now() - Date.parse(conn.integration.lastCheckedAt) < DISCOVERY_TTL_MS &&
    conn.integration.connectionStatus !== "ERROR";
  if (fresh && !opts.force) return capabilitiesFromIntegration(conn.integration, true, null);

  const started = Date.now();
  try {
    const tools = await discoverTools(conn.config);
    const names = new Set(tools.map((t) => t.name));
    const status = names.has("create_payment") && names.has("get_payment") ? "HEALTHY" : "MISSING_TOOLS";
    integrations.recordDiscovery(merchantId, status, tools, status === "MISSING_TOOLS" ? "tools/list не содержит create_payment/get_payment" : null);
    mcpTraces.add({
      merchantId,
      promiseId: null,
      operation: "tools/list",
      tool: null,
      args: null,
      result: { tools: tools.map((t) => t.name) },
      ok: true,
      error: null,
      durationMs: Date.now() - started,
    });
  } catch (e) {
    const err = e instanceof McpCallError ? e : new McpCallError("NOT_SENT", String(e));
    integrations.recordDiscovery(merchantId, err.kind === "AUTH" ? "REAUTH_REQUIRED" : "ERROR", null, err.message);
    mcpTraces.add({ merchantId, promiseId: null, operation: "tools/list", tool: null, args: null, result: null, ok: false, error: err.message, durationMs: Date.now() - started });
  }
  return capabilitiesFromIntegration(integrations.getMcp(merchantId), true, null);
}

export function toolSchema(merchantId: string, tool: AllowedTool): DiscoveredTool | null {
  return integrations.getMcp(merchantId)?.tools?.find((t) => t.name === tool) ?? null;
}

/** Mask buyer contacts inside traces (they are needed for receipts, not for debugging). */
function maskPii(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value ?? null, (k, v) => {
      if ((k === "email" || k === "phone") && typeof v === "string") return v.length > 4 ? `${v.slice(0, 2)}***${v.slice(-2)}` : "***";
      return v;
    }),
  );
}

/**
 * The only way the app executes an MCP tool. Enforces the allowlist and the discovered tool set,
 * and records a redacted trace (no token, masked PII).
 */
export async function invokeTool(
  merchantId: string,
  promiseId: string | null,
  tool: AllowedTool,
  args: Record<string, unknown>,
): Promise<unknown> {
  if (!ALLOWED_TOOLS.includes(tool)) throw new McpCallError("NOT_SENT", `Инструмент ${tool} не в allowlist`);
  const conn = resolveConnection(merchantId);
  if (!conn.ok) throw new McpCallError("NOT_SENT", conn.message);
  const caps = await ensureDiscovery(merchantId);
  if (!caps.tools.includes(tool)) {
    throw new McpCallError("NOT_SENT", `Инструмент ${tool} не найден в tools/list этого подключения — вызов не выполняется`);
  }
  const started = Date.now();
  try {
    const result = await callTool(conn.config, tool, args, MUTATING.includes(tool));
    mcpTraces.add({
      merchantId,
      promiseId,
      operation: "tools/call",
      tool,
      args: redact(maskPii(args), [conn.config.token]),
      result: redact(maskPii(result), [conn.config.token]),
      ok: true,
      error: null,
      durationMs: Date.now() - started,
    });
    return result;
  } catch (e) {
    const err = e instanceof McpCallError ? e : new McpCallError(MUTATING.includes(tool) ? "OUTCOME_UNKNOWN" : "NOT_SENT", String(e));
    if (err.kind === "AUTH") integrations.recordDiscovery(merchantId, "REAUTH_REQUIRED", conn.integration.tools, err.message);
    mcpTraces.add({
      merchantId,
      promiseId,
      operation: "tools/call",
      tool,
      args: redact(maskPii(args), [conn.config.token]),
      result: redact(maskPii(err.providerPayload ?? null), [conn.config.token]),
      ok: false,
      error: `${err.kind}: ${redact(err.message, [conn.config.token])}`,
      durationMs: Date.now() - started,
    });
    throw err;
  }
}

/* ------------------------------------------------------------------ */
/* Typed helpers                                                       */
/* ------------------------------------------------------------------ */

export async function mcpCreatePayment(
  merchantId: string,
  promiseId: string,
  input: { amountValue: string; currency: string; description: string; receipt: ReceiptPayload | null },
): Promise<PaymentObject> {
  // Fields exactly as documented: amount{value,currency}, description (≤128), optional receipt (hackathon server).
  // No return_url and no idempotency key — they are not part of the published schema.
  const args: Record<string, unknown> = {
    amount: { value: input.amountValue, currency: input.currency },
    description: input.description.slice(0, 128),
  };
  if (input.receipt) args.receipt = input.receipt;
  const raw = await invokeTool(merchantId, promiseId, "create_payment", args);
  const parsed = PaymentObjectSchema.safeParse(raw);
  if (!parsed.success) {
    // The server answered, but not with a payment object we can trust: treat as unknown and reconcile.
    throw new McpCallError("OUTCOME_UNKNOWN", "Ответ create_payment не соответствует схеме платежа", raw);
  }
  return parsed.data;
}

export async function mcpGetPayment(merchantId: string, promiseId: string | null, paymentId: string): Promise<PaymentObject> {
  const raw = await invokeTool(merchantId, promiseId, "get_payment", { id: paymentId });
  const parsed = PaymentObjectSchema.safeParse(raw);
  if (!parsed.success) throw new McpCallError("TOOL_ERROR", "Ответ get_payment не соответствует схеме", raw);
  return parsed.data;
}

/** Pick the list tool name the connected server actually exposes. */
async function listToolName(merchantId: string, current: AllowedTool, legacy: AllowedTool): Promise<AllowedTool> {
  const caps = await ensureDiscovery(merchantId);
  return caps.tools.includes(current) ? current : legacy;
}

function listArgs(filters: Record<string, string | number | undefined>): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(filters)) if (v !== undefined && v !== "") args[k] = v;
  if (args.limit !== undefined) args.limit = Math.min(100, Math.max(1, Number(args.limit)));
  return args;
}

export async function mcpListPayments(
  merchantId: string,
  filters: { created_at_gte?: string; created_at_lte?: string; status?: string; payment_method?: string; limit?: number; cursor?: string },
) {
  const tool = await listToolName(merchantId, "get_payments", "get_payments_list");
  const raw = await invokeTool(merchantId, null, tool, listArgs(filters));
  const parsed = PaymentsListSchema.safeParse(raw);
  if (!parsed.success) throw new McpCallError("TOOL_ERROR", `Ответ ${tool} не соответствует схеме`, raw);
  return parsed.data;
}

export async function mcpListRefunds(merchantId: string, promiseId: string | null, filters: { payment_id?: string; limit?: number; cursor?: string }) {
  const tool = await listToolName(merchantId, "get_refunds", "get_refunds_list");
  const raw = await invokeTool(merchantId, promiseId, tool, listArgs(filters));
  const parsed = RefundsListSchema.safeParse(raw);
  if (!parsed.success) throw new McpCallError("TOOL_ERROR", `Ответ ${tool} не соответствует схеме`, raw);
  return parsed.data;
}

export async function mcpCreateRefund(
  merchantId: string,
  promiseId: string,
  input: { paymentId: string; amountValue: string; currency: string; description: string; receipt: ReceiptPayload | null },
): Promise<RefundObject> {
  const args: Record<string, unknown> = {
    payment_id: input.paymentId,
    amount: { value: input.amountValue, currency: input.currency },
    description: input.description.slice(0, 250),
  };
  if (input.receipt) args.receipt = input.receipt;
  const raw = await invokeTool(merchantId, promiseId, "create_refund", args);
  const parsed = RefundObjectSchema.safeParse(raw);
  if (!parsed.success) throw new McpCallError("OUTCOME_UNKNOWN", "Ответ create_refund не соответствует схеме возврата", raw);
  return parsed.data;
}

export async function mcpGetReceipts(merchantId: string, promiseId: string | null, filters: { payment_id?: string; refund_id?: string }) {
  const raw = await invokeTool(merchantId, promiseId, "get_receipts", { ...filters, limit: 20 });
  const parsed = ReceiptsListSchema.safeParse(raw);
  if (!parsed.success) throw new McpCallError("TOOL_ERROR", "Ответ get_receipts не соответствует схеме", raw);
  return parsed.data;
}

/**
 * create_invoice with exactly the fields of the live schema: amount, cart, expires_at (required), description (≤128),
 * optional receipt. The caller computes every amount from the order terms; nothing here invents or adjusts values.
 * A response that is not a valid invoice object is OUTCOME_UNKNOWN (the invoice may exist): never retry blindly.
 */
export async function mcpCreateInvoice(
  merchantId: string,
  promiseId: string | null,
  input: {
    amountValue: string;
    currency: string;
    description: string;
    cart: InvoiceCartItem[];
    expiresAt: string;
    receipt: ReceiptPayload | null;
  },
): Promise<InvoiceObject> {
  const args: Record<string, unknown> = {
    amount: { value: input.amountValue, currency: input.currency },
    cart: input.cart.map((c) => ({
      description: c.description.slice(0, 128),
      price: { value: c.price.value, currency: c.price.currency },
      ...(c.discount_price ? { discount_price: { value: c.discount_price.value, currency: c.discount_price.currency } } : {}),
      quantity: c.quantity,
    })),
    description: input.description.slice(0, 128),
    expires_at: input.expiresAt,
  };
  if (input.receipt) args.receipt = input.receipt;
  const raw = await invokeTool(merchantId, promiseId, "create_invoice", args);
  const parsed = InvoiceObjectSchema.safeParse(raw);
  if (!parsed.success) {
    throw new McpCallError("OUTCOME_UNKNOWN", "Ответ create_invoice не соответствует схеме счёта", raw);
  }
  return parsed.data;
}

export async function mcpGetInvoice(merchantId: string, promiseId: string | null, invoiceId: string): Promise<InvoiceObject> {
  if (invoiceId.length !== INVOICE_ID_LENGTH) {
    throw new McpCallError("NOT_SENT", `Идентификатор счёта должен содержать ${INVOICE_ID_LENGTH} символов — запрос get_invoice не отправлен`);
  }
  const raw = await invokeTool(merchantId, promiseId, "get_invoice", { id: invoiceId });
  const parsed = InvoiceObjectSchema.safeParse(raw);
  if (!parsed.success) throw new McpCallError("TOOL_ERROR", "Ответ get_invoice не соответствует схеме счёта", raw);
  if (parsed.data.id !== invoiceId) throw new McpCallError("TOOL_ERROR", `get_invoice вернул другой счёт (${parsed.data.id})`, raw);
  return parsed.data;
}
