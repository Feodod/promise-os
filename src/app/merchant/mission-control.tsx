"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiClientError, api, errorText } from "@/lib/client/api";
import { formatTime } from "@/lib/client/format";
import { PROMISE_STATUSES, PROMISE_STATUS_LABEL } from "@/lib/domain/types";
import { Button, ErrorBox, Kpi, Loading, Notice, SourceBadge, StatusBadge } from "@/components/ui";
import { LoginForm } from "./_components/login-form";
import { AwaitingQueue, RefundsPanel } from "./_components/decision-queue";
import { PromisesTable } from "./_components/promises-table";
import { AgentRunsList, McpTracesList, TimelineFeed } from "./_components/activity";
import { IntegrationStatus, McpPanel } from "./_components/mcp-panel";
import { PaymentsList } from "./_components/payments-list";
import { DemoControls } from "./_components/demo-controls";
import type { Overview, PromiseRow } from "./_components/types";

const REFRESH_MS = 10_000;
type Auth = "checking" | "login" | "ok";
type LoadResult = { kind: "ok"; data: Overview } | { kind: "auth" } | { kind: "error"; message: string };

async function fetchOverview(): Promise<LoadResult> {
  try {
    return { kind: "ok", data: await api<Overview>("/api/merchant/overview") };
  } catch (e) {
    if (e instanceof ApiClientError && (e.status === 401 || e.status === 403)) return { kind: "auth" };
    return { kind: "error", message: errorText(e) };
  }
}

export function MissionControl() {
  const [auth, setAuth] = useState<Auth>("checking");
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [demoOpen, setDemoOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const seq = useRef(0);

  /** Fetch the overview. Resolves to true when the caller has staff access. Stale responses are dropped. */
  const load = useCallback((): Promise<boolean> => {
    const my = ++seq.current;
    return fetchOverview().then((r) => {
      if (my !== seq.current) return r.kind === "ok";
      if (r.kind === "ok") {
        setData(r.data);
        setDemoOpen(r.data.demoOpenAccess);
        setAuth("ok");
        setError(null);
        setUpdatedAt(new Date().toISOString());
        return true;
      }
      if (r.kind === "auth") {
        setAuth("login");
        setDemoOpen(false);
        setData(null);
        setError(null);
        return false;
      }
      setError(r.message);
      return false;
    });
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Auto-refresh every 10 s while the tab is visible; refresh immediately when it becomes visible again.
  useEffect(() => {
    if (auth !== "ok") return;
    const tick = () => {
      if (document.visibilityState === "visible") void load();
    };
    const id = window.setInterval(tick, REFRESH_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [auth, load]);

  async function refresh() {
    setRefreshing(true);
    try {
      await load();
    } finally {
      setRefreshing(false);
    }
  }

  async function onLoggedIn(demoOpenAccess: boolean) {
    setDemoOpen(demoOpenAccess);
    await load();
  }

  async function logout() {
    setLoggingOut(true);
    try {
      await api<{ ok: boolean }>("/api/merchant/logout", { body: {} });
      setData(null);
      setAuth("checking");
      // Without an access code (demo mode) the console stays open even after logout; load() shows the notice.
      await load();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoggingOut(false);
    }
  }

  const promisesById = useMemo(() => new Map<string, PromiseRow>((data?.promises ?? []).map((p) => [p.id, p])), [data]);

  if (auth === "login") return <LoginForm onLoggedIn={onLoggedIn} />;

  if (!data) {
    return error ? (
      <div className="py-8">
        <ErrorBox error={`Не удалось загрузить Mission Control: ${error}`} onRetry={refresh} />
      </div>
    ) : (
      <Loading label="Загрузка Mission Control…" />
    );
  }

  const { tenant, counts } = data;
  const tz = tenant.timezone;
  const total = Object.values(counts).reduce((s, n) => s + n, 0);
  const c = (k: string) => counts[k] ?? 0;
  const inFlight = c("PAYMENT_PENDING") + c("PAID") + c("FULFILLMENT_MONITORING");
  const statusChips = PROMISE_STATUSES.filter((s) => c(s) > 0);
  // get_refunds absence is known only after a successful tools/list; otherwise leave it undefined (the server explains).
  const toolsListed = tenant.mcp.configured && (tenant.mcp.status === "HEALTHY" || tenant.mcp.status === "MISSING_TOOLS");

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="text-xs font-semibold uppercase tracking-wider text-indigo-600">Mission Control</div>
          <h1 className="text-2xl font-bold text-slate-900">{tenant.name}</h1>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-500">
            {tenant.isSeed && <SourceBadge source="DEMO">Демо-магазин</SourceBadge>}
            <span>
              {tenant.timezone} · {tenant.currency}
            </span>
            <span>· обновлено {formatTime(updatedAt, tz)} (авто каждые 10 с)</span>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link href="/merchant/setup" className="inline-flex items-center rounded-lg px-3 py-2 text-sm font-medium text-indigo-700 hover:bg-indigo-50">
            Подключение
          </Link>
          <Link href="/merchant/analytics" className="inline-flex items-center rounded-lg px-3 py-2 text-sm font-medium text-indigo-700 hover:bg-indigo-50">
            Аналитика
          </Link>
          <Button variant="secondary" loading={refreshing} onClick={refresh}>
            Обновить
          </Button>
          <Button variant="ghost" loading={loggingOut} onClick={logout}>
            Выйти
          </Button>
        </div>
      </div>

      {demoOpen && <Notice tone="warn">Демо-режим: код доступа не настроен — консоль сотрудника открыта для всех. Задайте MERCHANT_ACCESS_CODE в .env перед реальным использованием.</Notice>}
      {error && <ErrorBox error={`Не удалось обновить данные: ${error}`} onRetry={refresh} />}

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Kpi label="Всего обещаний" value={total} />
        <Kpi label="В работе" value={inFlight} hint="оплата / исполнение" />
        <Kpi label="Под угрозой" value={c("AT_RISK") + c("RECOVERY_PROPOSED")} />
        <Kpi label="Ждут сотрудника" value={<span className={c("AWAITING_HUMAN") > 0 ? "text-violet-700" : undefined}>{c("AWAITING_HUMAN")}</span>} hint={`${data.awaiting.length} в очереди агента`} />
        <Kpi label="Исполнено" value={c("FULFILLED")} />
        <Kpi label="Возвраты открыты" value={data.openRefunds.length} />
      </div>
      {statusChips.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
          <span>По статусам:</span>
          {statusChips.map((s) => (
            <span key={s} className="inline-flex items-center gap-1" title={PROMISE_STATUS_LABEL[s]}>
              <StatusBadge status={s} />
              <span className="font-semibold">{c(s)}</span>
            </span>
          ))}
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <AwaitingQueue actions={data.awaiting} promisesById={promisesById} tz={tz} />
          <RefundsPanel refunds={data.openRefunds} promisesById={promisesById} canCreateRefund={tenant.mcp.canCreateRefund} canReadRefunds={toolsListed ? tenant.mcp.canReadRefunds : undefined} tz={tz} onChanged={load} />
        </div>
        <div className="space-y-6">
          <IntegrationStatus tenant={tenant} />
          <DemoControls onChanged={load} />
        </div>
      </div>

      <PromisesTable promises={data.promises} tz={tz} />

      <McpPanel tenant={tenant} onChanged={load} />

      <PaymentsList tz={tz} />

      <div className="grid gap-6 lg:grid-cols-2">
        <TimelineFeed events={data.recentEvents} promisesById={promisesById} tz={tz} />
        <div className="space-y-6">
          <AgentRunsList runs={data.recentRuns} tz={tz} />
          <McpTracesList traces={data.recentTraces} tz={tz} />
        </div>
      </div>
    </div>
  );
}
