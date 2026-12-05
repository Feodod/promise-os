"use client";

import { useState, type FormEvent, type ReactNode } from "react";
import { ApiClientError, api, errorText } from "@/lib/client/api";
import { formatDateTime } from "@/lib/client/format";
import { Button, Card, Empty, ErrorBox, Notice, SourceBadge, cx } from "@/components/ui";
import { JsonDetails } from "./json-details";
import { CONNECTION_LABEL, type Capabilities, type DiscoveredTool, type McpStatusResponse, type TenantSummary } from "./types";

const STATUS_STYLE: Record<Capabilities["status"], string> = {
  HEALTHY: "bg-emerald-100 text-emerald-800",
  MISSING_TOOLS: "bg-amber-100 text-amber-800",
  NOT_CONFIGURED: "bg-slate-100 text-slate-700",
  ERROR: "bg-rose-100 text-rose-800",
  REAUTH_REQUIRED: "bg-rose-100 text-rose-800",
};

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 py-1.5 sm:flex-row sm:gap-3">
      <dt className="w-40 shrink-0 text-xs text-slate-500">{label}</dt>
      <dd className="min-w-0 break-all text-sm text-slate-900">{children}</dd>
    </div>
  );
}

function Flag({ on, children }: { on: boolean; children: ReactNode }) {
  return <span className={cx("rounded px-1.5 py-0.5 text-[11px] font-medium", on ? "bg-emerald-100 text-emerald-800" : "bg-slate-100 text-slate-500 line-through")}>{children}</span>;
}

function CapabilityFlags({ caps }: { caps: Capabilities }) {
  return (
    <div className="flex flex-wrap gap-1">
      <Flag on={caps.liveCheckout}>оплата (create_payment + get_payment)</Flag>
      <Flag on={caps.canCheckStatus}>get_payment</Flag>
      <Flag on={caps.canListPayments}>get_payments</Flag>
      <Flag on={caps.canReadRefunds}>get_refunds</Flag>
      <Flag on={caps.canCreateRefund}>create_refund</Flag>
      <Flag on={caps.canReadReceipts}>get_receipts</Flag>
      <Flag on={caps.canCreateInvoice}>create_invoice</Flag>
      <Flag on={caps.canReadInvoice}>get_invoice</Flag>
    </div>
  );
}

/** Compact integration status from the overview (no network call to MCP). */
export function IntegrationStatus({ tenant }: { tenant: TenantSummary }) {
  const mcp = tenant.mcp;
  const tz = tenant.timezone;
  return (
    <Card title="Интеграции">
      <dl className="divide-y divide-slate-100">
        <Row label="MCP ЮKassa">
          <span className={cx("rounded-full px-2 py-0.5 text-xs font-medium", STATUS_STYLE[mcp.status])}>{CONNECTION_LABEL[mcp.status] ?? mcp.status}</span>{" "}
          {mcp.liveCheckout ? <SourceBadge source="LIVE_MCP">Оплата: LIVE MCP</SourceBadge> : <SourceBadge source="DEMO">Без живой оплаты</SourceBadge>}
        </Row>
        <Row label="URL сервера">{mcp.url ? <span className="font-mono text-xs">{mcp.url}</span> : "—"}</Row>
        <Row label="Токен">{mcp.tokenMasked ? <span className="font-mono text-xs">{mcp.tokenMasked}</span> : <span className="text-slate-500">не задан</span>}</Row>
        <Row label="Источник секрета">{mcp.secretSource ?? "—"}</Row>
        {mcp.gatewayId && <Row label="Gateway ID">{mcp.gatewayId}</Row>}
        <Row label="Проверено">{formatDateTime(mcp.lastCheckedAt, tz)}</Row>
        <Row label="Инструменты">
          {mcp.tools.length > 0 ? <span className="font-mono text-xs">{mcp.tools.join(", ")}</span> : <span className="text-slate-500">не обнаружены</span>}
        </Row>
        <Row label="Возможности">
          <CapabilityFlags caps={mcp} />
        </Row>
        <Row label="LLM">
          <SourceBadge source={tenant.llm.status === "LIVE" ? "LLM" : tenant.llm.status === "MOCK" ? "SIMULATED" : "ERROR"}>{tenant.llm.status}</SourceBadge> <span className="text-xs">{tenant.llm.label}</span>
        </Row>
      </dl>
      {(mcp.lastError || mcp.message) && (
        <div className="mt-2 space-y-1">
          {mcp.message && <Notice tone="warn">{mcp.message}</Notice>}
          {mcp.lastError && <ErrorBox error={`Последняя ошибка MCP: ${mcp.lastError}`} />}
        </div>
      )}
    </Card>
  );
}

function ToolItem({ tool }: { tool: DiscoveredTool }) {
  return (
    <li className="rounded-lg border border-slate-100 p-2">
      <div className="font-mono text-sm font-semibold text-slate-900">{tool.name}</div>
      {tool.description && <p className="mt-0.5 whitespace-pre-line text-xs text-slate-600">{tool.description}</p>}
      <div className="mt-1">
        <JsonDetails label="inputSchema" value={tool.inputSchema} />
      </div>
    </li>
  );
}

/** tools/list check + per-shop MCP token management. */
export function McpPanel({ tenant, onChanged }: { tenant: TenantSummary; onChanged: () => Promise<unknown> }) {
  const [checking, setChecking] = useState(false);
  const [status, setStatus] = useState<McpStatusResponse | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);

  const [token, setToken] = useState("");
  const [gatewayId, setGatewayId] = useState("");
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [tokenNotice, setTokenNotice] = useState<string | null>(null);

  async function check() {
    setChecking(true);
    setCheckError(null);
    try {
      const res = await api<McpStatusResponse>("/api/merchant/mcp-status?refresh=1");
      setStatus(res);
      await onChanged();
    } catch (e) {
      setCheckError(errorText(e));
    } finally {
      setChecking(false);
    }
  }

  async function saveToken(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setTokenError(null);
    setTokenNotice(null);
    try {
      const res = await api<{ capabilities: Capabilities }>("/api/merchant/mcp-token", { body: { token: token.trim(), gatewayId: gatewayId.trim() || undefined } });
      setToken("");
      const c = res.capabilities;
      setTokenNotice(`Токен сохранён в зашифрованном виде. Статус MCP: ${CONNECTION_LABEL[c.status] ?? c.status}${c.lastError ? ` — ${c.lastError}` : ""}. Обнаружено инструментов: ${c.tools.length}.`);
      setStatus(null);
      await onChanged();
    } catch (err) {
      if (err instanceof ApiClientError && err.code === "NO_ENCRYPTION_KEY") {
        setTokenError("На сервере не задан ENCRYPTION_KEY — токены магазинов хранить нельзя. Добавьте ENCRYPTION_KEY в серверный .env и перезапустите приложение.");
      } else {
        setTokenError(errorText(err));
      }
    } finally {
      setSaving(false);
    }
  }

  async function removeToken() {
    const text =
      tenant.mcp.secretSource === "server .env"
        ? "Отключить магазин от токена MCP из серверного .env? Живая оплата через MCP для этого магазина станет недоступна, пока не будет задан новый токен."
        : "Удалить сохранённый токен MCP этого магазина? Живая оплата через MCP станет недоступна, пока не будет задан новый токен.";
    if (!window.confirm(text)) return;
    setRemoving(true);
    setTokenError(null);
    setTokenNotice(null);
    try {
      await api<{ ok: boolean }>("/api/merchant/mcp-token", { method: "DELETE" });
      setTokenNotice("Токен магазина удалён.");
      setStatus(null);
      await onChanged();
    } catch (err) {
      setTokenError(errorText(err));
    } finally {
      setRemoving(false);
    }
  }

  const tokenTooShort = token.trim().length < 10;
  const hasSecret = tenant.mcp.secretSource !== null;

  return (
    <Card
      title="MCP ЮKassa: инструменты и токен"
      actions={
        <Button variant="secondary" loading={checking} onClick={check}>
          Проверить MCP (tools/list)
        </Button>
      }
    >
      <div className="grid gap-6 lg:grid-cols-5">
        <div className="space-y-3 lg:col-span-3">
          <ErrorBox error={checkError} onRetry={check} />
          {!status && !checkError && !checking && <Empty>Нажмите «Проверить MCP», чтобы выполнить живой tools/list и увидеть инструменты со схемами.</Empty>}
          {checking && !status && <div className="text-sm text-slate-500">Выполняется tools/list…</div>}
          {status && (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <SourceBadge source="LIVE_MCP">tools/list</SourceBadge>
                <span className={cx("rounded-full px-2 py-0.5 text-xs font-medium", STATUS_STYLE[status.capabilities.status])}>{CONNECTION_LABEL[status.capabilities.status] ?? status.capabilities.status}</span>
                <span className="text-xs text-slate-500">проверено {formatDateTime(status.capabilities.lastCheckedAt, tenant.timezone)}</span>
              </div>
              <CapabilityFlags caps={status.capabilities} />
              {status.capabilities.message && <Notice tone="warn">{status.capabilities.message}</Notice>}
              {status.capabilities.lastError && <ErrorBox error={status.capabilities.lastError} />}
              {status.tools.length === 0 ? (
                <Empty>Сервер не вернул ни одного инструмента.</Empty>
              ) : (
                <ul className="max-h-[32rem] space-y-2 overflow-y-auto pr-1">
                  {status.tools.map((t) => (
                    <ToolItem key={t.name} tool={t} />
                  ))}
                </ul>
              )}
            </>
          )}
        </div>

        <div className="lg:col-span-2">
          <form onSubmit={saveToken} className="space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-3" autoComplete="off">
            <div className="text-sm font-semibold text-slate-900">Токен MCP этого магазина</div>
            <p className="text-xs text-slate-600">Хранится на сервере в зашифрованном виде (AES-256-GCM) и никогда не возвращается в браузер. Текущий: {tenant.mcp.tokenMasked ? <span className="font-mono">{tenant.mcp.tokenMasked}</span> : "не задан"} {tenant.mcp.secretSource && `(${tenant.mcp.secretSource})`}</p>
            <div>
              <label htmlFor="mcp-token" className="label">
                Новый токен
              </label>
              <input id="mcp-token" type="password" autoComplete="new-password" spellCheck={false} className="input font-mono" value={token} onChange={(e) => setToken(e.target.value)} maxLength={4096} disabled={saving} placeholder="••••••••" />
            </div>
            <div>
              <label htmlFor="mcp-gateway" className="label">
                Gateway ID (необязательно)
              </label>
              <input id="mcp-gateway" type="text" className="input" value={gatewayId} onChange={(e) => setGatewayId(e.target.value)} maxLength={64} disabled={saving} />
            </div>
            <ErrorBox error={tokenError} />
            {tokenNotice && <Notice tone="ok">{tokenNotice}</Notice>}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" loading={saving} disabled={tokenTooShort || removing}>
                Сохранить и проверить
              </Button>
              <Button type="button" variant="danger" loading={removing} disabled={saving || !hasSecret} onClick={removeToken} title={hasSecret ? undefined : "У магазина не задан токен MCP"}>
                {tenant.mcp.secretSource === "server .env" ? "Отключить токен" : "Удалить токен"}
              </Button>
            </div>
            {token.length > 0 && tokenTooShort && <div className="text-xs text-slate-500">Токен должен содержать не менее 10 символов.</div>}
          </form>
        </div>
      </div>
    </Card>
  );
}
