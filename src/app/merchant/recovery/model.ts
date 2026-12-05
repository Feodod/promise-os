/**
 * Client-side model of the Sales Recovery API (spec section F). Pure module: no React, no server imports,
 * so it is unit-tested directly. The server stores decision/plan/engine as free-form JSON, so everything
 * that comes from those blobs is narrowed defensively before rendering (same approach as readVerdict()).
 */

import { ACTION_LABELS, REASON_LABELS } from "@/lib/domain/sales-recovery";

/** Russian labels for the reason Choice options (single source: the domain module). */
export const REASON_LABEL: Record<string, string> = REASON_LABELS;

export type EngineStatus = "LIVE" | "NOT_CONFIGURED" | "MOCK";
export type EngineInfo = { id: string; model: string; label: string; status: EngineStatus | string };

export type RecoveryCapabilities = {
  canListPayments: boolean;
  canCreateInvoice: boolean;
  canReadInvoice: boolean;
  configured: boolean;
  status: string;
};

export type PolicyCheckView = { id: string; label: string; passed: boolean; detail: string };

export type PlanView = {
  action: string;
  discountPercent: number;
  newAmountMinor: number | null;
  requiresHuman: boolean;
  checks: PolicyCheckView[];
  summary: string;
};

export type ChoiceAnswerView = { kind: "choice"; choice: string; probabilities: Record<string, number>; confidence: number | null };
export type NoulAnswerView = { kind: "noul"; noul: number };
export type ScoreAnswerView = { kind: "score"; score: number; probabilities: Record<string, number>; confidence: number | null };
export type AnswerView = ChoiceAnswerView | NoulAnswerView | ScoreAnswerView;

export type DecisionView = {
  answers: Record<string, AnswerView>;
  engine: { id: string; model: string; label: string } | null;
  latencyMs: number | null;
  usage: { inputTokens: number | null; outputTokens: number | null };
  cost: { usd: number | null; basis: string } | null;
};

/** RecoveryCaseView as sent by the server (camelCased case row + parsed JSON + server-computed flags). */
export type RecoveryCaseView = {
  id: string;
  promiseId: string | null;
  promiseCode: string | null;
  source: "LOCAL" | "PROVIDER" | string;
  externalPaymentId: string | null;
  amountMinor: number;
  currency: string;
  description: string;
  state: string;
  reason: string | null;
  decision: unknown;
  plan: unknown;
  engine: unknown;
  invoiceId: string | null;
  invoiceUrl: string | null;
  invoiceStatus: string | null;
  invoiceAmountMinor: number | null;
  recoveredPaymentId: string | null;
  sentAt: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  canApprove: boolean;
  canAnalyze: boolean;
  canRefresh: boolean;
  canResolve: boolean;
  /** Optional extras: used when the server provides them. */
  canDismiss?: boolean;
  isDemo?: boolean;
  orderCreatedAt?: string | null;
  invoiceExpiresAt?: string | null;
  invoiceCount?: number;
  /** The case holds the order's invoice lock (checkout, cancel and a new invoice are blocked). */
  locked?: boolean;
  /** Server explanation why the invoice cannot be sent / the case is blocked (Russian). */
  blockedReason?: string | null;
};

export type RecoveryEventView = {
  id: string;
  caseId: string;
  eventType: string;
  source: string;
  title: string;
  metadata: Record<string, unknown> | null;
  createdAt: string;
};

export type RecoveryOverview = {
  engine: EngineInfo;
  capabilities: RecoveryCapabilities;
  policy: Record<string, unknown> | null;
  cases: RecoveryCaseView[];
};

export type ScanSummary = { created: number; existing: number; providerChecked: boolean; providerNote: string | null };

export type CaseDetail = { case: RecoveryCaseView; events: RecoveryEventView[]; statePreview: string | null };

export type ResolveBody = { type: "confirm_not_created" } | { type: "adopt"; invoiceId: string } | { type: "release_lock" };

export const STATE_LABEL: Record<string, string> = {
  FOUND: "Найден",
  ANALYZED: "Проанализирован",
  AWAITING_APPROVAL: "Ждёт одобрения счёта",
  WAITING: "Ждём (рано писать)",
  CLOSED_NO_CONTACT: "Не беспокоить",
  ESCALATED: "Передан менеджеру",
  INVOICE_CREATING: "Счёт создаётся",
  INVOICE_SENT: "Счёт выставлен",
  RECOVERED: "Продажа возвращена",
  INVOICE_EXPIRED: "Счёт истёк",
  OUTCOME_UNKNOWN: "Результат неизвестен — нужна сверка",
  INVOICE_FAILED: "Ошибка создания счёта",
  DISMISSED: "Закрыт сотрудником",
};

export const STATE_STYLE: Record<string, string> = {
  FOUND: "bg-slate-100 text-slate-700",
  ANALYZED: "bg-sky-100 text-sky-800",
  AWAITING_APPROVAL: "bg-violet-100 text-violet-800",
  WAITING: "bg-slate-100 text-slate-700",
  CLOSED_NO_CONTACT: "bg-slate-200 text-slate-600",
  ESCALATED: "bg-orange-100 text-orange-800",
  INVOICE_CREATING: "bg-amber-100 text-amber-800",
  INVOICE_SENT: "bg-amber-100 text-amber-800",
  RECOVERED: "bg-emerald-600 text-white",
  INVOICE_EXPIRED: "bg-slate-200 text-slate-600",
  OUTCOME_UNKNOWN: "bg-rose-100 text-rose-800",
  INVOICE_FAILED: "bg-rose-100 text-rose-800",
  DISMISSED: "bg-slate-200 text-slate-600",
};

export const ACTION_LABEL: Record<string, string> = ACTION_LABELS;

export const QUESTION_LABEL: Record<string, string> = {
  reason: "Почему покупка не завершена",
  wants_to_buy: "Покупатель всё ещё хочет купить",
  asked_not_to_contact: "Покупатель просил не беспокоить",
  urgency: "Срочность (1 — не срочно, 5 — очень срочно)",
};

export const QUESTION_KIND_LABEL: Record<AnswerView["kind"], string> = { choice: "Choice", noul: "Noul", score: "Score" };

export const SOURCE_LABEL: Record<string, string> = {
  LOCAL: "Заказ PROMISE.OS",
  PROVIDER: "Платёж ЮKassa",
};

/** States after which nothing more happens to a case. */
export const TERMINAL_STATES = new Set(["RECOVERED", "CLOSED_NO_CONTACT", "DISMISSED"]);
/** States in which an invoice call may be in flight or an invoice exists: dismissing would hide money in motion. */
const NO_DISMISS_STATES = new Set(["INVOICE_CREATING", "INVOICE_SENT", "OUTCOME_UNKNOWN"]);

/**
 * Whether «Не беспокоить» may be offered. Uses the server flag when present (preferred);
 * otherwise a conservative client rule: never while an invoice exists or its creation outcome is unknown.
 */
export function canDismiss(c: RecoveryCaseView): boolean {
  if (typeof c.canDismiss === "boolean") return c.canDismiss;
  return !TERMINAL_STATES.has(c.state) && !NO_DISMISS_STATES.has(c.state);
}

export function isDemoCase(c: RecoveryCaseView): boolean {
  if (typeof c.isDemo === "boolean") return c.isDemo;
  return /(^|[\s[(])DEMO([\s\]):—-]|$)/.test(c.description ?? "");
}

/* ------------------------------------------------------------------ narrowing helpers */

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function str(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function probs(v: unknown): Record<string, number> {
  if (!isRecord(v)) return {};
  const out: Record<string, number> = {};
  for (const [k, x] of Object.entries(v)) {
    const n = num(x);
    if (n !== null) out[k] = Math.max(0, Math.min(1, n));
  }
  return out;
}

function readAnswer(v: unknown): AnswerView | null {
  if (!isRecord(v)) return null;
  const kind = v.kind ?? v.type;
  if (kind === "choice" || (kind === undefined && typeof v.choice === "string")) {
    const choice = str(v.choice);
    if (choice === null) return null;
    return { kind: "choice", choice, probabilities: probs(v.probabilities), confidence: num(v.confidence) };
  }
  if (kind === "noul" || (kind === undefined && typeof v.noul === "number")) {
    const noul = num(v.noul);
    return noul === null ? null : { kind: "noul", noul: Math.max(0, Math.min(1, noul)) };
  }
  if (kind === "score" || (kind === undefined && typeof v.score === "number")) {
    const score = num(v.score);
    if (score === null) return null;
    return { kind: "score", score, probabilities: probs(v.probabilities), confidence: num(v.confidence) };
  }
  return null;
}

function readEngineMeta(v: unknown): { id: string; model: string; label: string } | null {
  if (!isRecord(v)) return null;
  const id = str(v.id);
  if (!id) return null;
  return { id, model: str(v.model) ?? "—", label: str(v.label) ?? id };
}

/**
 * Accepts either a full DecisionResult ({answers, engine, latencyMs, usage, cost}) or bare answers;
 * `engineBlob` (case.engine) fills in engine/latency/cost when they were stored separately.
 */
export function readDecision(decisionBlob: unknown, engineBlob?: unknown): DecisionView | null {
  if (!isRecord(decisionBlob)) return null;
  const rawAnswers = isRecord(decisionBlob.answers) ? decisionBlob.answers : decisionBlob;
  const answers: Record<string, AnswerView> = {};
  for (const [k, v] of Object.entries(rawAnswers)) {
    const a = readAnswer(v);
    if (a) answers[k] = a;
  }
  const eng = isRecord(engineBlob) ? engineBlob : {};
  const pick = (key: string): unknown => (decisionBlob[key] !== undefined ? decisionBlob[key] : eng[key]);
  const usage = isRecord(pick("usage")) ? (pick("usage") as Record<string, unknown>) : {};
  const costRaw = pick("cost");
  const engine = readEngineMeta(decisionBlob.engine) ?? readEngineMeta(isRecord(eng.engine) ? eng.engine : eng);
  return {
    answers,
    engine,
    latencyMs: num(pick("latencyMs")),
    usage: { inputTokens: num(usage.inputTokens), outputTokens: num(usage.outputTokens) },
    cost: isRecord(costRaw) ? { usd: num(costRaw.usd), basis: str(costRaw.basis) ?? "" } : null,
  };
}

export function readPlan(v: unknown): PlanView | null {
  if (!isRecord(v) || typeof v.action !== "string") return null;
  const checks = Array.isArray(v.checks)
    ? v.checks.filter(isRecord).map((c, i) => ({
        id: str(c.id) ?? String(i),
        label: str(c.label) ?? str(c.name) ?? str(c.id) ?? "Проверка",
        passed: c.passed === true || c.pass === true,
        detail: str(c.detail) ?? "",
      }))
    : [];
  return {
    action: v.action,
    discountPercent: num(v.discountPercent) ?? 0,
    newAmountMinor: num(v.newAmountMinor),
    requiresHuman: v.requiresHuman === true,
    checks,
    summary: str(v.summary) ?? "",
  };
}

export function readEvent(v: unknown): RecoveryEventView | null {
  if (!isRecord(v) || typeof v.id !== "string") return null;
  let metadata: Record<string, unknown> | null = isRecord(v.metadata) ? v.metadata : null;
  if (!metadata && typeof v.metadataJson === "string") {
    try {
      const parsed: unknown = JSON.parse(v.metadataJson);
      metadata = isRecord(parsed) ? parsed : null;
    } catch {
      metadata = null;
    }
  }
  return {
    id: v.id,
    caseId: str(v.caseId) ?? "",
    eventType: str(v.eventType) ?? "",
    source: str(v.source) ?? "LIVE_APP",
    title: str(v.title) ?? "",
    metadata,
    createdAt: str(v.createdAt) ?? "",
  };
}

export function readEvents(v: unknown): RecoveryEventView[] {
  return Array.isArray(v) ? v.map(readEvent).filter((e): e is RecoveryEventView => e !== null) : [];
}

/** Scan response: spec F says "scan result + cases"; accept the summary at the top level or under `result`/`scan`. */
export function readScan(v: unknown): ScanSummary | null {
  if (!isRecord(v)) return null;
  const r = isRecord(v.result) ? v.result : isRecord(v.scan) ? v.scan : v;
  const created = num(r.created);
  const existing = num(r.existing);
  if (created === null && existing === null) return null;
  return { created: created ?? 0, existing: existing ?? 0, providerChecked: r.providerChecked === true, providerNote: str(r.providerNote) };
}

/* ------------------------------------------------------------------ presentation helpers */

/** Probability entries sorted descending (ties keep the given order), for bar charts. */
export function sortedProbabilities(p: Record<string, number>): [string, number][] {
  return Object.entries(p).sort((a, b) => b[1] - a[1]);
}

export function pct(x: number | null | undefined, digits = 0): string {
  if (x === null || x === undefined || !Number.isFinite(x)) return "—";
  return `${(x * 100).toLocaleString("ru-RU", { maximumFractionDigits: digits })}%`;
}

/** "5 мин", "3 ч 10 мин", "2 д 4 ч" from minutes. */
export function formatAge(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes < 0) return "—";
  const m = Math.floor(minutes);
  if (m < 60) return `${m} мин`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h} ч ${m % 60} мин` : `${h} ч`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} д ${h % 24} ч` : `${d} д`;
}

export function ageMinutes(iso: string | null | undefined, now: number): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.max(0, (now - t) / 60_000) : null;
}

export function formatUsd(x: number | null): string {
  if (x === null) return "—";
  if (x === 0) return "$0";
  return x < 0.01 ? `$${x.toPrecision(2)}` : `$${x.toLocaleString("en-US", { maximumFractionDigits: 4 })}`;
}

/** Badge text + SourceBadge source key for the decision engine. */
export function engineBadge(e: EngineInfo | null | undefined): { source: string; text: string } {
  if (!e) return { source: "ERROR", text: "Движок решений: неизвестен" };
  if (e.id === "jev" && e.status !== "LIVE") return { source: "ERROR", text: "JEV — НЕ ПОДКЛЮЧЁН" };
  if (e.status === "MOCK" || e.id === "mock") return { source: "SIMULATED", text: `MOCK · ${e.model}` };
  if (e.status === "NOT_CONFIGURED") return { source: "ERROR", text: `${e.id.toUpperCase()} — НЕ НАСТРОЕН` };
  return { source: "LLM", text: `LIVE ${e.id === "jev" ? "JEV" : "LLM"} · ${e.model}` };
}

/** Human-readable labels for the policy fields (RecoveryPolicySchema). */
export function policyRows(p: Record<string, unknown> | null): { label: string; value: string }[] {
  if (!p) return [];
  const rows: { label: string; value: string }[] = [];
  const n = (k: string) => num(p[k]);
  if (typeof p.enabled === "boolean") rows.push({ label: "Модуль", value: p.enabled ? "включён" : "выключен" });
  if (n("minAgeMinutes") !== null) rows.push({ label: "Писать не раньше чем через", value: formatAge(n("minAgeMinutes")!) });
  if (n("maxAgeHours") !== null) rows.push({ label: "Не писать по заказам старше", value: `${n("maxAgeHours")} ч` });
  if (n("maxInvoicesPerOrder") !== null) rows.push({ label: "Повторных счетов на заказ, не более", value: String(n("maxInvoicesPerOrder")) });
  if (n("maxDiscountPercent") !== null) rows.push({ label: "Максимальная скидка", value: `${n("maxDiscountPercent")}%` });
  if (Array.isArray(p.discountOnlyForReasons))
    rows.push({ label: "Скидка только если причина", value: p.discountOnlyForReasons.map((r) => REASON_LABEL[String(r)] ?? String(r)).join(", ") || "—" });
  if (n("minWantsToBuy") !== null) rows.push({ label: "Порог «хочет купить»", value: pct(n("minWantsToBuy")) });
  if (n("minConfidence") !== null) rows.push({ label: "Минимальная уверенность модели", value: pct(n("minConfidence")) });
  if (n("invoiceTtlHours") !== null) rows.push({ label: "Срок жизни счёта", value: `${n("invoiceTtlHours")} ч` });
  if (typeof p.autoApprove === "boolean") rows.push({ label: "Счёт без сотрудника", value: p.autoApprove ? "да, если правила пройдены" : "нет — каждый счёт одобряет сотрудник" });
  return rows;
}
