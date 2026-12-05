"use client";

import Link from "next/link";
import { ApiClientError, errorText } from "@/lib/client/api";
import { majorToMinor } from "@/lib/domain/money";
import { AUTONOMOUS_ACTIONS, type AutonomousAction } from "@/lib/domain/schemas";
import { ErrorBox, Notice } from "@/components/ui";
import type { tenantSummary } from "@/lib/server/views";
import type { CatalogItem, DiscoveredTool } from "@/lib/server/repo";
import type { Capabilities } from "@/lib/server/mcp/yookassa";

/* Response types of our own API (type-only imports from server modules are erased at build time). */
export type TenantSummary = ReturnType<typeof tenantSummary>;
export type CatalogListResponse = { items: CatalogItem[] };
export type McpStatusResponse = { capabilities: Capabilities; tools: DiscoveredTool[]; tenant: TenantSummary };
export type McpTokenResponse = { capabilities: Capabilities };

export type FieldIssue = { path: string; message: string };

export const ACTION_LABEL: Record<AutonomousAction, string> = {
  replace_delivery_provider: "Заменить службу доставки",
  upgrade_delivery_speed: "Ускорить доставку (за счёт магазина)",
  notify_customer: "Уведомить покупателя",
  substitute_item: "Заменить товар на аналог",
};

export const ALL_ACTIONS = AUTONOMOUS_ACTIONS;

export const APPROVER_LABEL: Record<"AGENT_WITHIN_POLICY" | "STAFF_ALWAYS", string> = {
  AGENT_WITHIN_POLICY: "Агент сам, в рамках политики и бюджета",
  STAFF_ALWAYS: "Всегда сотрудник магазина",
};

export const TIMEZONES = [
  "Europe/Kaliningrad",
  "Europe/Moscow",
  "Europe/Samara",
  "Asia/Yekaterinburg",
  "Asia/Omsk",
  "Asia/Novosibirsk",
  "Asia/Krasnoyarsk",
  "Asia/Irkutsk",
  "Asia/Yakutsk",
  "Asia/Vladivostok",
  "Asia/Magadan",
  "Asia/Kamchatka",
];

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("ru-RU", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Parses a rubles amount typed by a person ("350", "350,50") into minor units, or null if invalid. */
export function rubToMinor(s: string): number | null {
  const t = s.trim().replace(/\s/g, "").replace(",", ".");
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return null;
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0) return null;
  try {
    return majorToMinor(n);
  } catch {
    return null;
  }
}

export function minorToRubInput(minor: number): string {
  return minor % 100 === 0 ? String(minor / 100) : (minor / 100).toFixed(2);
}

/** Parses a non-negative integer, or null. */
export function parseIntStrict(s: string): number | null {
  const t = s.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return Number.isSafeInteger(n) ? n : null;
}

/** True when the API answered "not logged in as staff" (401/403). */
export function isAuthError(e: unknown): boolean {
  return e instanceof ApiClientError && (e.status === 401 || e.status === 403);
}

/** Details of a VALIDATION_ERROR from the API as a list of {path, message}. */
export function apiIssues(e: unknown): FieldIssue[] {
  if (!(e instanceof ApiClientError) || !Array.isArray(e.details)) return [];
  return (e.details as unknown[])
    .filter((d): d is { path?: unknown; message?: unknown } => typeof d === "object" && d !== null)
    .map((d) => ({ path: typeof d.path === "string" ? d.path : "", message: typeof d.message === "string" ? d.message : String(d.message) }));
}

export function StaffLoginNotice() {
  return (
    <Notice tone="warn">
      Этот раздел доступен только сотрудникам магазина. Войдите на странице{" "}
      <Link href="/merchant" className="font-semibold underline">
        Mission Control (/merchant)
      </Link>{" "}
      и вернитесь сюда.
    </Notice>
  );
}

/** Shows an API error: staff-login notice for 401/403, otherwise the message plus field-level details. */
export function ApiErrorView({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  if (!error) return null;
  if (isAuthError(error)) return <StaffLoginNotice />;
  const issues = apiIssues(error);
  if (issues.length === 0) return <ErrorBox error={errorText(error)} onRetry={onRetry} />;
  return (
    <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">
      <div className="font-medium">{error instanceof ApiClientError ? error.message : "Ошибка"}</div>
      <IssueList issues={issues} />
      {onRetry && (
        <button onClick={onRetry} className="mt-1 text-xs font-semibold underline">
          Повторить
        </button>
      )}
    </div>
  );
}

export function IssueList({ issues }: { issues: FieldIssue[] }) {
  if (issues.length === 0) return null;
  return (
    <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs">
      {issues.map((i, idx) => (
        <li key={idx}>
          {i.path && <code className="mr-1 rounded bg-rose-100 px-1">{i.path}</code>}
          {i.message}
        </li>
      ))}
    </ul>
  );
}
