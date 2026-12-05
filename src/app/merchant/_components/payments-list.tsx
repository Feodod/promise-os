"use client";

import { useState } from "react";
import { ApiClientError, api, errorText } from "@/lib/client/api";
import { formatDateTime } from "@/lib/client/format";
import { Button, Card, Empty, ErrorBox, Notice, SourceBadge, cx } from "@/components/ui";
import { formatProviderAmount, type PaymentsListResponse } from "./types";

const PAGE_SIZE = 20;

function providerStatusStyle(status: string): string {
  if (status === "succeeded") return "bg-emerald-100 text-emerald-800";
  if (status === "pending" || status === "waiting_for_capture") return "bg-amber-100 text-amber-800";
  if (status === "canceled") return "bg-slate-200 text-slate-700";
  return "bg-slate-100 text-slate-700";
}

/** Staff view of the connected YooKassa shop via MCP get_payments_list, with cursor paging. */
export function PaymentsList({ tz }: { tz: string }) {
  const [data, setData] = useState<PaymentsListResponse | null>(null);
  /** Cursors used to reach the current page; empty = first page. */
  const [stack, setStack] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState<string | null>(null);

  async function load(next: string[]) {
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ limit: String(PAGE_SIZE) });
      const cursor = next[next.length - 1];
      if (cursor) qs.set("cursor", cursor);
      const res = await api<PaymentsListResponse>(`/api/payments/list?${qs.toString()}`);
      setData(res);
      setStack(next);
      setUnavailable(null);
    } catch (e) {
      if (e instanceof ApiClientError && e.code === "TOOL_UNAVAILABLE") {
        setUnavailable(e.message);
        setData(null);
      } else {
        setError(errorText(e));
      }
    } finally {
      setLoading(false);
    }
  }

  const nextCursor = data?.next_cursor ?? null;
  const page = stack.length + 1;

  return (
    <Card
      title={
        <span className="flex flex-wrap items-center gap-2">
          Платежи в ЮKassa (get_payments_list) <SourceBadge source="LIVE_MCP" />
        </span>
      }
      actions={
        <Button variant="secondary" loading={loading && !data} disabled={loading} onClick={() => load([])}>
          {data ? "Обновить" : "Загрузить платежи"}
        </Button>
      }
    >
      <div className="space-y-3">
        {unavailable && <Notice tone="warn">Инструмент недоступен: {unavailable}</Notice>}
        <ErrorBox error={error} onRetry={() => load(stack)} />
        {!data && !unavailable && !error && <Empty>{loading ? "Запрос к MCP ЮKassa…" : "Нажмите «Загрузить платежи», чтобы получить живой список платежей магазина через MCP."}</Empty>}
        {data && (
          <>
            {data.items.length === 0 ? (
              <Empty>На этой странице платежей нет.</Empty>
            ) : (
              <div className={cx("-mx-4 overflow-x-auto px-4", loading && "opacity-60")}>
                <table className="w-full min-w-[720px] text-left text-sm">
                  <thead className="border-b border-slate-200 text-xs uppercase tracking-wide text-slate-500">
                    <tr>
                      <th className="py-2 pr-3 font-medium">ID платежа</th>
                      <th className="py-2 pr-3 font-medium">Статус</th>
                      <th className="py-2 pr-3 text-right font-medium">Сумма</th>
                      <th className="py-2 pr-3 font-medium">Описание</th>
                      <th className="py-2 pr-3 font-medium">Создан</th>
                      <th className="py-2 font-medium">Оплачен</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {data.items.map((p) => (
                      <tr key={p.id} className="align-top">
                        <td className="py-2 pr-3 font-mono text-xs text-slate-800">{p.id}</td>
                        <td className="py-2 pr-3">
                          <span className={cx("rounded-full px-2 py-0.5 text-xs font-medium", providerStatusStyle(p.status))}>{p.status}</span>
                        </td>
                        <td className="whitespace-nowrap py-2 pr-3 text-right font-medium">{formatProviderAmount(p.amount)}</td>
                        <td className="max-w-xs py-2 pr-3 text-xs text-slate-700">{p.description || "—"}</td>
                        <td className="whitespace-nowrap py-2 pr-3 text-xs text-slate-700">{formatDateTime(p.created_at ?? null, tz)}</td>
                        <td className="py-2 text-xs">{typeof p.paid === "boolean" ? (p.paid ? <span className="font-medium text-emerald-700">да</span> : <span className="text-slate-500">нет</span>) : "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-slate-500">Страница {page}</span>
              <div className="flex gap-2">
                <Button variant="secondary" disabled={loading || stack.length === 0} onClick={() => load(stack.slice(0, -1))}>
                  ← Назад
                </Button>
                <Button variant="secondary" disabled={loading || !nextCursor} onClick={() => nextCursor && load([...stack, nextCursor])}>
                  Далее →
                </Button>
              </div>
            </div>
          </>
        )}
      </div>
    </Card>
  );
}
