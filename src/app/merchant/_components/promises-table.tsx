"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { formatDateTime, formatMoney } from "@/lib/client/format";
import { PROMISE_STATUSES, PROMISE_STATUS_LABEL, type PromiseStatus } from "@/lib/domain/types";
import { Card, Empty, Notice, SourceBadge, StatusBadge, cx } from "@/components/ui";
import type { PromiseRow } from "./types";

const ATTENTION: PromiseStatus[] = ["AWAITING_HUMAN", "AT_RISK", "RECOVERY_PROPOSED"];
type Filter = "ALL" | "ATTENTION" | PromiseStatus;

export function PromisesTable({ promises, tz }: { promises: PromiseRow[]; tz: string }) {
  const [filter, setFilter] = useState<Filter>("ALL");

  const rows = useMemo(() => {
    if (filter === "ALL") return promises;
    if (filter === "ATTENTION") return promises.filter((p) => ATTENTION.includes(p.status));
    return promises.filter((p) => p.status === filter);
  }, [promises, filter]);

  const awaitingHuman = promises.filter((p) => p.status === "AWAITING_HUMAN").length;

  return (
    <Card
      title={`Обещания (${promises.length})`}
      actions={
        <div className="flex items-center gap-2">
          <label htmlFor="promise-filter" className="text-xs text-slate-500">
            Фильтр
          </label>
          <select id="promise-filter" value={filter} onChange={(e) => setFilter(e.target.value as Filter)} className="rounded-md border border-slate-300 bg-white px-2 py-1 text-sm">
            <option value="ALL">Все</option>
            <option value="ATTENTION">Требуют внимания</option>
            {PROMISE_STATUSES.map((s) => (
              <option key={s} value={s}>
                {PROMISE_STATUS_LABEL[s]}
              </option>
            ))}
          </select>
        </div>
      }
    >
      {awaitingHuman > 0 && (
        <div className="mb-3">
          <Notice tone="warn">
            {awaitingHuman} обещ. ждут решения сотрудника (эскалация Policy Engine или ручная сверка оплаты) — они выделены фиолетовым. Решение принимается на странице Promise.
          </Notice>
        </div>
      )}
      {rows.length === 0 ? (
        <Empty>{promises.length === 0 ? "Пока нет ни одного обещания. Откройте AI-ассистента и оформите заказ." : "Нет обещаний с таким статусом."}</Empty>
      ) : (
        <div className="-mx-4 overflow-x-auto px-4">
          <table className="w-full min-w-[760px] text-left text-sm">
            <thead className="border-b border-slate-200 text-xs uppercase tracking-wide text-slate-500">
              <tr>
                <th className="py-2 pr-3 font-medium">Код</th>
                <th className="py-2 pr-3 font-medium">Цель и товары</th>
                <th className="py-2 pr-3 text-right font-medium">Сумма</th>
                <th className="py-2 pr-3 font-medium">Статус</th>
                <th className="py-2 pr-3 font-medium">Оплата</th>
                <th className="py-2 pr-3 font-medium">Дедлайн</th>
                <th className="py-2 font-medium">ETA (прогноз)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.map((p) => {
                const late = p.deadlineAt && p.etaIso && Date.parse(p.etaIso) > Date.parse(p.deadlineAt);
                return (
                  <tr key={p.id} className={cx("align-top", p.status === "AWAITING_HUMAN" ? "bg-violet-50" : "hover:bg-slate-50")}>
                    <td className="py-2 pr-3">
                      <Link href={`/promise/${p.id}`} className="font-mono text-xs font-semibold text-indigo-700 hover:underline">
                        {p.code}
                      </Link>
                      <div className="mt-0.5">
                        <SourceBadge source={p.mode === "PROMISE_AI" ? "LLM" : "LIVE_APP"}>{p.mode === "PROMISE_AI" ? "AI" : "Обычный"}</SourceBadge>
                      </div>
                    </td>
                    <td className="max-w-xs py-2 pr-3">
                      <Link href={`/promise/${p.id}`} className="font-medium text-slate-900 hover:underline">
                        {p.goal || "Без цели"}
                      </Link>
                      <div className="truncate text-xs text-slate-500" title={p.items.join(", ")}>
                        {p.items.join(", ") || "—"}
                      </div>
                    </td>
                    <td className="whitespace-nowrap py-2 pr-3 text-right font-medium">{formatMoney(p.amountMinor, p.currency)}</td>
                    <td className="py-2 pr-3">
                      <StatusBadge status={p.status} />
                    </td>
                    <td className="py-2 pr-3">
                      <SourceBadge source={p.paymentMode === "LIVE_MCP" ? "LIVE_MCP" : "DEMO"}>{p.paymentMode === "LIVE_MCP" ? "LIVE MCP" : "Демо без оплаты"}</SourceBadge>
                    </td>
                    <td className="whitespace-nowrap py-2 pr-3 text-xs text-slate-700">{formatDateTime(p.deadlineAt, tz)}</td>
                    <td className={cx("whitespace-nowrap py-2 text-xs", late ? "font-semibold text-rose-700" : "text-slate-700")}>
                      {formatDateTime(p.etaIso, tz)}
                      {late && <div className="text-[10px] uppercase">позже дедлайна</div>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
