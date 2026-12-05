import type { AgentAction, AgentRun, DiscoveredTool, McpTrace, RefundRecord, TimelineEvent } from "@/lib/server/repo";
import type { tenantSummary } from "@/lib/server/views";
import type { Capabilities } from "@/lib/server/mcp/yookassa";
import type { PolicyCheck, PolicyDecision } from "@/lib/domain/policy";
import type { PaymentMode, PromiseStatus, SessionMode } from "@/lib/domain/types";
import { formatMoney } from "@/lib/client/format";

export type { AgentAction, AgentRun, DiscoveredTool, McpTrace, RefundRecord, TimelineEvent, Capabilities, PolicyCheck };

export type TenantSummary = ReturnType<typeof tenantSummary>;

export type PromiseRow = {
  id: string;
  code: string;
  mode: SessionMode;
  goal: string;
  status: PromiseStatus;
  paymentMode: PaymentMode;
  amountMinor: number;
  currency: string;
  deadlineAt: string | null;
  etaIso: string | null;
  items: string[];
  createdAt: string;
  updatedAt: string;
};

export type Overview = {
  tenant: TenantSummary;
  /** No MERCHANT_ACCESS_CODE in APP_MODE=demo: the console is open to every visitor and the UI must say so. */
  demoOpenAccess: boolean;
  counts: Record<string, number>;
  promises: PromiseRow[];
  awaiting: AgentAction[];
  openRefunds: RefundRecord[];
  recentEvents: TimelineEvent[];
  recentRuns: AgentRun[];
  recentTraces: McpTrace[];
};

export type McpStatusResponse = { capabilities: Capabilities; tools: DiscoveredTool[]; tenant: TenantSummary };

/** One payment as returned by MCP get_payments (loose object: extra provider fields are kept). */
export type ProviderPayment = {
  id: string;
  status: string;
  amount: { value: string; currency: string };
  description?: string | null;
  created_at?: string | null;
  paid?: unknown;
  [key: string]: unknown;
};
export type PaymentsListResponse = { items: ProviderPayment[]; next_cursor?: string | null };

export const CONNECTION_LABEL: Record<Capabilities["status"], string> = {
  NOT_CONFIGURED: "Не настроено",
  HEALTHY: "Подключено",
  ERROR: "Ошибка подключения",
  REAUTH_REQUIRED: "Нужна повторная авторизация",
  MISSING_TOOLS: "Не хватает инструментов",
};

export const DECISION_LABEL: Record<PolicyDecision, string> = {
  AUTO_APPROVE: "Разрешено автономно",
  REQUIRE_HUMAN: "Нужен сотрудник",
  REQUIRE_BUYER_CONSENT: "Нужно согласие покупателя",
  REJECT: "Запрещено политикой",
};

export const REFUND_STATE_LABEL: Record<RefundRecord["state"], string> = {
  REQUESTED: "Ждёт решения",
  APPROVED_SENDING: "Отправляется в ЮKassa",
  CREATED: "Создан в ЮKassa",
  SUCCEEDED: "Выполнен",
  CANCELED: "Отменён ЮKassa",
  REJECTED_BY_STAFF: "Отклонён сотрудником",
  FAILED: "Ошибка",
  OUTCOME_UNKNOWN: "Результат неизвестен — нужна сверка",
  MANUAL: "Выполнить вручную в ЛК ЮKassa",
};

export const ACTION_TYPE_LABEL: Record<string, string> = {
  recovery: "Восстановление доставки",
  refund: "Возврат",
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isCheck(v: unknown): v is PolicyCheck {
  return isRecord(v) && typeof v.name === "string" && typeof v.pass === "boolean";
}

export type ParsedVerdict = { decision: string; decisionLabel: string; summary: string; checks: PolicyCheck[] };

/** policyVerdict is stored as free-form JSON: narrow it safely before rendering. */
export function readVerdict(v: Record<string, unknown> | null): ParsedVerdict | null {
  if (!v) return null;
  const decision = typeof v.decision === "string" ? v.decision : "—";
  return {
    decision,
    decisionLabel: DECISION_LABEL[decision as PolicyDecision] ?? decision,
    summary: typeof v.summary === "string" ? v.summary : "",
    checks: Array.isArray(v.checks) ? v.checks.filter(isCheck) : [],
  };
}

/** Short human description of what an agent action proposes. */
export function proposalSummary(a: AgentAction): string {
  const p = a.proposal;
  if (a.actionType === "refund") {
    const amount = typeof p.amountMinor === "number" ? formatMoney(p.amountMinor) : "—";
    const reason = typeof p.reason === "string" && p.reason ? ` — «${p.reason}»` : "";
    return `Возврат ${amount}${reason}`;
  }
  if (a.actionType === "recovery") {
    const options = Array.isArray(p.options) ? p.options.filter(isRecord) : [];
    const selected = typeof p.selectedOptionId === "string" ? options.find((o) => o.id === p.selectedOptionId) : undefined;
    const base = `Вариантов восстановления: ${options.length}`;
    if (selected && typeof selected.label === "string") {
      const cost = typeof selected.extraCostMinor === "number" && selected.extraCostMinor > 0 ? ` (+${formatMoney(selected.extraCostMinor)})` : "";
      return `${base}; агент предлагает «${selected.label}»${cost}`;
    }
    return `${base}; ни один вариант не прошёл политику`;
  }
  return ACTION_TYPE_LABEL[a.actionType] ?? a.actionType;
}

export function formatProviderAmount(amount: { value: string; currency: string } | undefined): string {
  if (!amount) return "—";
  const n = Number(amount.value);
  if (!Number.isFinite(n)) return `${amount.value} ${amount.currency}`;
  const s = new Intl.NumberFormat("ru-RU", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n);
  return amount.currency === "RUB" ? `${s} ₽` : `${s} ${amount.currency}`;
}
