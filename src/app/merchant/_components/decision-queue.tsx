"use client";

import Link from "next/link";
import { useState } from "react";
import { api, errorText } from "@/lib/client/api";
import { formatDateTime, formatMoney } from "@/lib/client/format";
import { Button, Card, Empty, ErrorBox, Notice, SourceBadge, cx } from "@/components/ui";
import { ACTION_TYPE_LABEL, REFUND_STATE_LABEL, proposalSummary, readVerdict, type AgentAction, type PromiseRow, type RefundRecord } from "./types";

/** Agent actions with status AWAITING_HUMAN: staff decide on the per-Promise page. */
export function AwaitingQueue({ actions, promisesById, tz }: { actions: AgentAction[]; promisesById: Map<string, PromiseRow>; tz: string }) {
  return (
    <Card
      title={
        <span className="flex items-center gap-2">
          Требует решения
          {actions.length > 0 && <span className="rounded-full bg-violet-600 px-2 py-0.5 text-xs font-bold text-white">{actions.length}</span>}
        </span>
      }
    >
      {actions.length === 0 ? (
        <Empty>Агент ничего не эскалировал — всё в рамках политики магазина.</Empty>
      ) : (
        <ul className="space-y-3">
          {actions.map((a) => {
            const verdict = readVerdict(a.policyVerdict);
            const p = promisesById.get(a.promiseId);
            return (
              <li key={a.id} className="rounded-lg border border-violet-200 bg-violet-50/60 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold text-slate-900">{ACTION_TYPE_LABEL[a.actionType] ?? a.actionType}</span>
                    {p && <span className="font-mono text-xs text-slate-500">{p.code}</span>}
                    {verdict && <SourceBadge source="LIVE_APP">Policy Engine: {verdict.decisionLabel}</SourceBadge>}
                    {!verdict && <SourceBadge source="ERROR">Нет допустимого варианта</SourceBadge>}
                  </div>
                  <span className="text-xs text-slate-500">{formatDateTime(a.createdAt, tz)}</span>
                </div>
                {p && <div className="mt-1 text-sm text-slate-700">{p.goal}</div>}
                <div className="mt-1 text-sm text-slate-800">{proposalSummary(a)}</div>
                {verdict?.summary && <div className="mt-1 text-xs text-slate-600">{verdict.summary}</div>}
                {verdict && verdict.checks.length > 0 && (
                  <ul className="mt-2 space-y-0.5 text-xs">
                    {verdict.checks.map((c, i) => (
                      <li key={i} className={cx("flex gap-1.5", c.pass ? "text-emerald-800" : "text-rose-800")}>
                        <span aria-hidden>{c.pass ? "✓" : "✕"}</span>
                        <span>
                          <span className="font-medium">{c.name}</span>: {c.detail}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
                <div className="mt-2">
                  <Link href={`/promise/${a.promiseId}`} className="inline-flex rounded-lg bg-violet-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-violet-700">
                    Принять решение →
                  </Link>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

type DecideResponse = { refund: RefundRecord };

export function RefundsPanel({ refunds, promisesById, canCreateRefund, tz, onChanged }: { refunds: RefundRecord[]; promisesById: Map<string, PromiseRow>; canCreateRefund: boolean; tz: string; onChanged: () => Promise<unknown> }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);

  async function decide(r: RefundRecord, decision: "approve" | "reject") {
    const amount = formatMoney(r.amountMinor);
    const text =
      decision === "approve"
        ? canCreateRefund
          ? `Одобрить возврат ${amount}?\n\nБудет вызван РЕАЛЬНЫЙ инструмент MCP ЮKassa create_refund — деньги вернутся покупателю. Отменить это действие нельзя.`
          : `Одобрить возврат ${amount}?\n\ncreate_refund не обнаружен в MCP — возврат будет помечен для ручного выполнения в личном кабинете ЮKassa.`
        : `Отклонить запрос на возврат ${amount}?`;
    if (!window.confirm(text)) return;
    setBusy(r.id + decision);
    setError(null);
    setResult(null);
    try {
      const res = await api<DecideResponse>(`/api/merchant/refunds/${encodeURIComponent(r.id)}/decide`, { body: { decision } });
      const st = res.refund.state;
      setResult(`Возврат ${amount}: ${REFUND_STATE_LABEL[st] ?? st}${res.refund.error ? ` — ${res.refund.error}` : ""}`);
      await onChanged();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card title="Открытые возвраты" actions={<SourceBadge source={canCreateRefund ? "LIVE_MCP" : "HUMAN"}>{canCreateRefund ? "create_refund через MCP" : "create_refund недоступен"}</SourceBadge>}>
      <div className="space-y-2">
        {result && <Notice tone="ok">{result}</Notice>}
        <ErrorBox error={error} />
        {refunds.length === 0 ? (
          <Empty>Запросов на возврат нет.</Empty>
        ) : (
          <ul className="divide-y divide-slate-100">
            {refunds.map((r) => {
              const p = promisesById.get(r.promiseId);
              const decidable = r.state === "REQUESTED";
              return (
                <li key={r.id} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-slate-900">{formatMoney(r.amountMinor)}</span>
                      <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs text-slate-700">{REFUND_STATE_LABEL[r.state] ?? r.state}</span>
                      <Link href={`/promise/${r.promiseId}`} className="font-mono text-xs text-indigo-700 hover:underline">
                        {p?.code ?? "Promise"} →
                      </Link>
                    </div>
                    <div className="mt-0.5 text-sm text-slate-700">{r.reason || "Причина не указана"}</div>
                    <div className="text-xs text-slate-500">
                      Запросил: {r.requestedBy} · {formatDateTime(r.createdAt, tz)}
                    </div>
                    {r.error && <div className="mt-0.5 text-xs text-rose-700">{r.error}</div>}
                  </div>
                  {decidable ? (
                    <div className="flex shrink-0 gap-2">
                      <Button variant="danger" loading={busy === r.id + "approve"} disabled={busy !== null} onClick={() => decide(r, "approve")}>
                        Одобрить
                      </Button>
                      <Button variant="secondary" loading={busy === r.id + "reject"} disabled={busy !== null} onClick={() => decide(r, "reject")}>
                        Отклонить
                      </Button>
                    </div>
                  ) : (
                    <Link href={`/promise/${r.promiseId}`} className="shrink-0 text-sm font-medium text-indigo-700 hover:underline">
                      Сверить на странице Promise →
                    </Link>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Card>
  );
}
