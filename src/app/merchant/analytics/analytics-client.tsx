"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/client/api";
import { formatDateTime } from "@/lib/client/format";
import type { MetricSummary, ModeSummary, SessionMetrics } from "@/lib/domain/analytics";
import type { SessionMode } from "@/lib/domain/types";
import { Button, Card, Empty, Loading, Notice, cx } from "@/components/ui";
import { ApiErrorView } from "../setup/shared";
import { RoiCalculator } from "./roi";

export type ComparisonResponse = { sessions: SessionMetrics[]; modes: ModeSummary[]; dataLabel: string; methodology: string[] };

export const MODE_LABEL: Record<SessionMode, string> = { BASELINE: "Обычный магазин", PROMISE_AI: "PROMISE.OS" };
const MIN_N = 5;

export function formatSec(s: number | null): string {
  if (s === null) return "—";
  if (s < 60) return `${s.toLocaleString("ru-RU", { maximumFractionDigits: 1 })} с`;
  const total = Math.round(s);
  const m = Math.floor(total / 60);
  const rest = total % 60;
  return `${m} мин ${rest} с`;
}

function formatNum(x: number | null, digits = 1): string {
  return x === null ? "—" : x.toLocaleString("ru-RU", { maximumFractionDigits: digits });
}

function formatPct(x: number | null): string {
  return x === null ? "—" : `${formatNum(x)}%`;
}

/** Measured conversion difference (paid rate, percentage points) PROMISE.OS − baseline, or null if not measurable. */
export function measuredLift(modes: ModeSummary[]): number | null {
  const b = modes.find((m) => m.mode === "BASELINE");
  const a = modes.find((m) => m.mode === "PROMISE_AI");
  if (!a || !b || a.paidRate === null || b.paidRate === null) return null;
  return Math.max(-100, Math.min(100, Math.round((a.paidRate - b.paidRate) * 10) / 10));
}

type Row = {
  label: string;
  hint?: string;
  /** Value used for the bar, and how to print it. */
  value: (m: ModeSummary) => number | null;
  render: (m: ModeSummary) => string;
  lowerIsBetter?: boolean;
};

function summaryText(s: MetricSummary, fmt: (x: number | null) => string): string {
  if (s.n === 0) return "нет данных (n=0)";
  return `медиана ${fmt(s.median)} · среднее ${fmt(s.mean)} · n=${s.n}`;
}

const ROWS: Row[] = [
  { label: "Сессий (N)", value: (m) => m.sessions, render: (m) => String(m.sessions) },
  {
    label: "Время до первого предложения",
    hint: "медиана",
    value: (m) => m.timeToOfferSec.median,
    render: (m) => summaryText(m.timeToOfferSec, formatSec),
    lowerIsBetter: true,
  },
  {
    label: "Время до создания платежа",
    hint: "медиана, только сессии, дошедшие до платежа",
    value: (m) => m.timeToPaymentCreatedSec.median,
    render: (m) => summaryText(m.timeToPaymentCreatedSec, formatSec),
    lowerIsBetter: true,
  },
  {
    label: "Время до оплаты",
    hint: "медиана, до get_payment = succeeded",
    value: (m) => m.timeToPaidSec.median,
    render: (m) => summaryText(m.timeToPaidSec, formatSec),
    lowerIsBetter: true,
  },
  {
    label: "Действий до платежа",
    hint: "медиана",
    value: (m) => m.actionsToPayment.median,
    render: (m) => summaryText(m.actionsToPayment, (x) => formatNum(x)),
    lowerIsBetter: true,
  },
  {
    label: "Уточняющих вопросов",
    hint: "медиана на сессию",
    value: (m) => m.clarifications.median,
    render: (m) => summaryText(m.clarifications, (x) => formatNum(x)),
    lowerIsBetter: true,
  },
  { label: "Доля сессий с созданным платежом", value: (m) => m.paymentCreatedRate, render: (m) => formatPct(m.paymentCreatedRate) },
  { label: "Доля оплаченных сессий", value: (m) => m.paidRate, render: (m) => formatPct(m.paidRate) },
  { label: "Вмешательств сотрудника", hint: "всего", value: (m) => m.staffInterventions, render: (m) => String(m.staffInterventions), lowerIsBetter: true },
];

export function AnalyticsClient() {
  const [data, setData] = useState<ComparisonResponse | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [showSessions, setShowSessions] = useState(false);

  const fetchComparison = useCallback(
    () =>
      api<ComparisonResponse>("/api/analytics/comparison")
        .then(
          (d) => {
            setData(d);
            setError(null);
          },
          (e: unknown) => setError(e),
        )
        .finally(() => setLoading(false)),
    [],
  );

  useEffect(() => {
    void fetchComparison();
  }, [fetchComparison]);

  const load = () => {
    setLoading(true);
    setError(null);
    void fetchComparison();
  };

  const baseline = data?.modes.find((m) => m.mode === "BASELINE") ?? null;
  const ai = data?.modes.find((m) => m.mode === "PROMISE_AI") ?? null;
  const smallSample = data ? data.modes.some((m) => m.sessions < MIN_N) : false;
  const lift = data ? measuredLift(data.modes) : null;

  return (
    <div className="space-y-6">
      <Card
        title="Обычный магазин vs PROMISE.OS"
        actions={
          <div className="flex items-center gap-2">
            {data && (
              <span className="rounded-lg bg-slate-800 px-3 py-1.5 text-sm font-bold tracking-wide text-white">
                {data.dataLabel} · N={data.sessions.length}
              </span>
            )}
            <Button variant="secondary" onClick={() => void load()} loading={loading}>
              Обновить
            </Button>
          </div>
        }
      >
        {loading && !data ? (
          <Loading />
        ) : error ? (
          <ApiErrorView error={error} onRetry={() => void load()} />
        ) : !data || data.sessions.length === 0 ? (
          <Empty>
            Пока нет измеренных сессий. Пройдите покупку в{" "}
            <Link href="/shop" className="font-medium text-indigo-700 underline">
              обычном магазине
            </Link>{" "}
            и через{" "}
            <Link href="/assistant" className="font-medium text-indigo-700 underline">
              AI-ассистента
            </Link>{" "}
            — события запишутся автоматически.
          </Empty>
        ) : (
          <div className="space-y-4">
            {smallSample && (
              <Notice tone="warn">
                <b>Выборка мала — это не доказательство эффекта.</b> В каждом режиме нужно хотя бы {MIN_N} сессий (сейчас: {MODE_LABEL.BASELINE} — {baseline?.sessions ?? 0},{" "}
                {MODE_LABEL.PROMISE_AI} — {ai?.sessions ?? 0}). Цифры ниже — описание демо-прогонов, а не статистический вывод.
              </Notice>
            )}
            <ComparisonTable baseline={baseline} ai={ai} />
          </div>
        )}
      </Card>

      {data && data.methodology.length > 0 && (
        <Card title="Методика измерения">
          <ul className="list-disc space-y-1 pl-5 text-sm text-slate-700">
            {data.methodology.map((m, i) => (
              <li key={i}>{m}</li>
            ))}
          </ul>
        </Card>
      )}

      {data && data.sessions.length > 0 && (
        <Card
          title={`Сессии (${data.sessions.length})`}
          actions={
            <Button variant="ghost" onClick={() => setShowSessions((s) => !s)} aria-expanded={showSessions}>
              {showSessions ? "Свернуть" : "Показать по сессиям"}
            </Button>
          }
        >
          {showSessions ? <SessionsTable sessions={data.sessions} /> : <p className="text-sm text-slate-500">Сырые метрики каждой сессии — для проверки агрегатов вручную.</p>}
        </Card>
      )}

      <RoiCalculator measuredLiftPp={lift} sampleNote={data ? `${data.dataLabel}, N=${data.sessions.length}` : null} smallSample={smallSample} />
    </div>
  );
}

function ComparisonTable({ baseline, ai }: { baseline: ModeSummary | null; ai: ModeSummary | null }) {
  const modes: [SessionMode, ModeSummary | null][] = [
    ["BASELINE", baseline],
    ["PROMISE_AI", ai],
  ];
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] text-left text-sm">
        <thead>
          <tr className="text-xs text-slate-500">
            <th className="w-1/4 py-2 pr-3">Метрика</th>
            <th className="py-2 pr-3">
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-sm bg-slate-400" /> {MODE_LABEL.BASELINE} <code className="text-[10px]">BASELINE</code>
              </span>
            </th>
            <th className="py-2">
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-sm bg-indigo-500" /> {MODE_LABEL.PROMISE_AI} <code className="text-[10px]">PROMISE_AI</code>
              </span>
            </th>
          </tr>
        </thead>
        <tbody>
          {ROWS.map((row) => {
            const vals = modes.map(([, m]) => (m ? row.value(m) : null));
            const max = Math.max(0, ...vals.filter((v): v is number => v !== null));
            const both = vals[0] !== null && vals[1] !== null;
            const better = both && vals[0] !== vals[1] && row.label !== "Сессий (N)" ? ((row.lowerIsBetter ? vals[1]! < vals[0]! : vals[1]! > vals[0]!) ? 1 : 0) : null;
            return (
              <tr key={row.label} className="border-t border-slate-100 align-top">
                <td className="py-2 pr-3">
                  <div className="font-medium text-slate-800">{row.label}</div>
                  {row.hint && <div className="text-xs text-slate-500">{row.hint}</div>}
                  {row.lowerIsBetter && <div className="text-[10px] text-slate-400">меньше — лучше</div>}
                </td>
                {modes.map(([mode, m], idx) => {
                  const v = vals[idx];
                  return (
                    <td key={mode} className={cx("py-2", idx === 0 && "pr-3")}>
                      <div className={cx("text-slate-800", better === idx && "font-semibold")}>{m ? row.render(m) : "—"}</div>
                      <div className="mt-1 h-2 rounded-full bg-slate-100">
                        <div
                          className={cx("h-full rounded-full", mode === "BASELINE" ? "bg-slate-400" : "bg-indigo-500")}
                          style={{ width: v !== null && max > 0 ? `${Math.max(2, (v / max) * 100)}%` : "0%" }}
                        />
                      </div>
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="mt-2 text-xs text-slate-500">Полосы — относительная длина внутри строки (медиана или доля). Жирным выделен режим с лучшим значением; это описание выборки, не тест значимости.</p>
    </div>
  );
}

function SessionsTable({ sessions }: { sessions: SessionMetrics[] }) {
  const sorted = [...sessions].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[860px] text-left text-xs">
        <thead className="text-slate-500">
          <tr>
            <th className="py-1 pr-2">Сессия</th>
            <th className="py-1 pr-2">Режим</th>
            <th className="py-1 pr-2">Начало</th>
            <th className="py-1 pr-2 text-right">До предложения</th>
            <th className="py-1 pr-2 text-right">До платежа</th>
            <th className="py-1 pr-2 text-right">До оплаты</th>
            <th className="py-1 pr-2 text-right">Действий до платежа / всего</th>
            <th className="py-1 pr-2 text-right">Уточнений</th>
            <th className="py-1 pr-2">Платёж</th>
            <th className="py-1 pr-2">Оплачено</th>
            <th className="py-1 text-right">Сотрудник</th>
          </tr>
        </thead>
        <tbody>
          {sorted.map((s) => (
            <tr key={s.sessionId} className="border-t border-slate-100">
              <td className="py-1 pr-2 font-mono" title={s.sessionId}>
                {s.sessionId.slice(0, 10)}
              </td>
              <td className="py-1 pr-2">
                <span className={cx("rounded px-1.5 py-0.5 font-medium", s.mode === "PROMISE_AI" ? "bg-indigo-100 text-indigo-800" : "bg-slate-200 text-slate-700")}>{MODE_LABEL[s.mode]}</span>
              </td>
              <td className="py-1 pr-2 whitespace-nowrap">{formatDateTime(s.startedAt)}</td>
              <td className="py-1 pr-2 text-right">{formatSec(s.timeToOfferSec)}</td>
              <td className="py-1 pr-2 text-right">{formatSec(s.timeToPaymentCreatedSec)}</td>
              <td className="py-1 pr-2 text-right">{formatSec(s.timeToPaidSec)}</td>
              <td className="py-1 pr-2 text-right">
                {s.actionsToPayment} / {s.totalActions}
              </td>
              <td className="py-1 pr-2 text-right">{s.clarifications}</td>
              <td className="py-1 pr-2">{s.reachedPayment ? "да" : "нет"}</td>
              <td className="py-1 pr-2">{s.paid ? "да" : "нет"}</td>
              <td className="py-1 text-right">{s.staffInterventions}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
