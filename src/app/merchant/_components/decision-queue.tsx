"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { api, errorText } from "@/lib/client/api";
import { formatDateTime, formatMoney, formatTime } from "@/lib/client/format";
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
type ResolveResponse = { refund: RefundRecord; outcome: "ADOPTED" | "NOT_FOUND" | "AMBIGUOUS" | "CONFIRMED_NOT_CREATED" };
type Resolution = { type: "reconcile" } | { type: "confirm_not_created" } | { type: "adopt"; externalRefundId: string };

const RESOLVE_OUTCOME_TEXT: Record<ResolveResponse["outcome"], string> = {
  ADOPTED: "возврат найден и сопоставлен",
  NOT_FOUND: "в get_refunds подходящий возврат не найден — проверьте ЛК ЮKassa",
  AMBIGUOUS: "найдено несколько подходящих возвратов — укажите ID возврата вручную",
  CONFIRMED_NOT_CREATED: "запрос закрыт как не созданный, сумма снова доступна",
};

/** Same as STALE_SENDING_MS in refund-service: before this, resolving an APPROVED_SENDING refund returns 409 STILL_SENDING. */
const STALE_SENDING_MS = 10 * 60 * 1000;

/** Current time, refreshed every `intervalMs` (so rows unlock without a page reload). */
function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
  return now;
}

/**
 * `canReadRefunds`: false only when a successful tools/list confirmed get_refunds is missing — then the reconcile
 * button is hidden. Leave it undefined when unknown: the server checks and explains.
 */
export function RefundsPanel({
  refunds,
  promisesById,
  canCreateRefund,
  canReadRefunds,
  tz,
  onChanged,
}: {
  refunds: RefundRecord[];
  promisesById: Map<string, PromiseRow>;
  canCreateRefund: boolean;
  canReadRefunds?: boolean;
  tz: string;
  onChanged: () => Promise<unknown>;
}) {
  const now = useNow(10_000);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [adoptIds, setAdoptIds] = useState<Record<string, string>>({});

  async function resolve(r: RefundRecord, resolution: Resolution) {
    const amount = formatMoney(r.amountMinor);
    if (resolution.type === "confirm_not_created") {
      const text = `Закрыть возврат ${amount} как НЕ созданный в ЮKassa?\n\nСначала проверьте личный кабинет ЮKassa. Сумма снова станет доступна для возврата.`;
      if (!window.confirm(text)) return;
    }
    setBusy(r.id + resolution.type);
    setError(null);
    setResult(null);
    try {
      const res = await api<ResolveResponse>(`/api/merchant/refunds/${encodeURIComponent(r.id)}/resolve`, { body: resolution });
      const st = res.refund.state;
      setResult(`Возврат ${amount}: ${RESOLVE_OUTCOME_TEXT[res.outcome]} (${REFUND_STATE_LABEL[st] ?? st})`);
      if (resolution.type === "adopt") setAdoptIds((m) => ({ ...m, [r.id]: "" }));
      await onChanged();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  async function decide(r: RefundRecord, decision: "approve" | "reject") {
    const amount = formatMoney(r.amountMinor);
    const text =
      decision === "approve"
        ? canCreateRefund
          ? `Одобрить возврат ${amount}?\n\nБудет вызван РЕАЛЬНЫЙ инструмент MCP ЮKassa create_refund — деньги вернутся покупателю. Отменить это действие нельзя.`
          : `Одобрить возврат ${amount}?\n\ncreate_refund сейчас недоступен. Если MCP подключён, но инструмента нет в tools/list, возврат будет помечен для ручного выполнения в личном кабинете ЮKassa. Если MCP не отвечает, сервер откажет — повторите позже.`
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
              const resolvableAt = Date.parse(r.updatedAt) + STALE_SENDING_MS;
              const stillSending = r.state === "APPROVED_SENDING" && now < resolvableAt;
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
                  ) : stillSending ? (
                    <div className="max-w-xs shrink-0 text-xs text-slate-600 sm:text-right">
                      Отправляется в ЮKassa. Если ответ не придёт, сверка станет доступна после {formatTime(new Date(resolvableAt).toISOString(), tz)}.
                    </div>
                  ) : (
                    <div className="flex shrink-0 flex-col gap-2 sm:items-end">
                      <div className="flex flex-wrap gap-2">
                        {canReadRefunds !== false && (
                          <Button variant="primary" loading={busy === r.id + "reconcile"} disabled={busy !== null} onClick={() => resolve(r, { type: "reconcile" })}>
                            Сверить через get_refunds
                          </Button>
                        )}
                        <Button variant="secondary" loading={busy === r.id + "confirm_not_created"} disabled={busy !== null} onClick={() => resolve(r, { type: "confirm_not_created" })}>
                          {r.state === "MANUAL" ? "Возврат не выполнялся" : "Возврат не создан"}
                        </Button>
                      </div>
                      {canReadRefunds === false && <div className="text-xs text-slate-600">get_refunds нет в MCP — найдите возврат в ЛК ЮKassa и сопоставьте его по ID.</div>}
                      <form
                        className="flex gap-2"
                        onSubmit={(e) => {
                          e.preventDefault();
                          const externalRefundId = (adoptIds[r.id] ?? "").trim();
                          if (externalRefundId.length >= 8) void resolve(r, { type: "adopt", externalRefundId });
                        }}
                      >
                        <input
                          className="input w-48 font-mono text-xs"
                          placeholder="ID возврата из ЛК ЮKassa"
                          aria-label="ID возврата в ЮKassa"
                          value={adoptIds[r.id] ?? ""}
                          onChange={(e) => setAdoptIds((m) => ({ ...m, [r.id]: e.target.value }))}
                        />
                        <Button type="submit" variant="secondary" loading={busy === r.id + "adopt"} disabled={busy !== null || (adoptIds[r.id] ?? "").trim().length < 8}>
                          Сопоставить
                        </Button>
                      </form>
                    </div>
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
