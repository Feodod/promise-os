"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { ApiClientError, api, errorText } from "@/lib/client/api";
import { formatDateTime } from "@/lib/client/format";
import { Button, Card, Empty, ErrorBox, Kpi, Loading, Notice, SourceBadge, cx } from "@/components/ui";
import { LoginForm } from "../../_components/login-form";
import { JsonDetails } from "../../_components/json-details";
import { REASON_LABEL } from "../model";
import { METRICS, bestIndex, formatMetric, readEvalReport, topConfusions, type Confusion, type EvalReport, type EvalRow } from "./eval-model";

const RUN_COMMAND = "npm run eval:recovery -- --engine llm --base-url http://127.0.0.1:11434/v1 --model qwen3.5:9b-q8_0";

export function EvalClient() {
  const [report, setReport] = useState<EvalReport | null>(null);
  const [auth, setAuth] = useState<"checking" | "login" | "ok">("checking");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const fetchReport = useCallback(
    (): Promise<void> =>
      api<unknown>("/api/merchant/recovery/eval").then(
        (res) => {
          setReport(readEvalReport(res));
          setAuth("ok");
          setError(null);
        },
        (e: unknown) => {
          if (e instanceof ApiClientError && (e.status === 401 || e.status === 403)) {
            setAuth("login");
            return;
          }
          setError(errorText(e));
        },
      ),
    [],
  );

  useEffect(() => {
    void fetchReport();
  }, [fetchReport]);

  async function load() {
    setLoading(true);
    try {
      await fetchReport();
    } finally {
      setLoading(false);
    }
  }

  if (auth === "login") return <LoginForm onLoggedIn={() => load()} />;
  if (!report) return error ? <ErrorBox error={`Не удалось загрузить отчёт: ${error}`} onRetry={() => void load()} /> : <Loading label="Загрузка отчёта…" />;

  const back = (
    <Link href="/merchant/recovery" className="inline-flex items-center rounded-lg px-3 py-2 text-sm font-medium text-indigo-700 hover:bg-indigo-50">
      ← К заказам
    </Link>
  );

  if (!report.available) {
    return (
      <div className="space-y-4">
        <ErrorBox error={error} onRetry={() => void load()} />
        <Card title="Отчёт ещё не построен" actions={back}>
          <div className="space-y-3 text-sm text-slate-700">
            <p>Файл .data/eval-recovery.json не найден{report.reason ? `: ${report.reason}` : "."} Цифры не показываются, пока прогон не выполнен — мы их не придумываем.</p>
            <p>Запустите прогон на размеченном наборе (TEST DATA) из корня проекта:</p>
            <pre className="overflow-x-auto rounded-lg bg-slate-900 p-3 font-mono text-xs text-slate-100">{RUN_COMMAND}</pre>
            <Button variant="secondary" loading={loading} onClick={() => void load()}>
              Проверить снова
            </Button>
          </div>
        </Card>
      </div>
    );
  }

  const ran = report.rows.filter((r) => r.ran);
  const notRun = report.rows.filter((r) => !r.ran);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
          <SourceBadge source="TEST">{report.dataLabel}</SourceBadge>
          <span>N = {report.n ?? "—"}</span>
          {report.generatedAt && <span>· прогон {formatDateTime(report.generatedAt)}</span>}
          {report.datasetNote && <span>· {report.datasetNote}</span>}
        </div>
        <div className="flex gap-2">
          {back}
          <Button variant="secondary" loading={loading} onClick={() => void load()}>
            Обновить
          </Button>
        </div>
      </div>
      <ErrorBox error={error} onRetry={() => void load()} />

      {report.n !== null && report.n < 40 && <Notice tone="warn">Маленькая выборка (N = {report.n}): разница в пару процентов — в пределах шума.</Notice>}

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Kpi label="Размер набора" value={report.n ?? "—"} hint={report.dataLabel} />
        <Kpi label="Движков прогнано" value={ran.length} />
        <Kpi label="Не запускались" value={notRun.length} hint={notRun.length ? notRun.map((r) => r.engine).join(", ") : undefined} />
        <Kpi label="Метрик в таблице" value={METRICS.filter((m) => report.rows.some((r) => r.values[m.id] !== null)).length} />
      </div>

      <MetricsTable rows={report.rows} />

      {ran.some((r) => r.confusion) && (
        <div className="grid gap-6 xl:grid-cols-2">
          {ran
            .filter((r) => r.confusion)
            .map((r) => (
              <ConfusionCard key={r.key} row={r} confusion={r.confusion!} />
            ))}
        </div>
      )}

      <Card title="Методика">
        {report.methodology.length === 0 ? (
          <Empty>Описание методики в отчёте отсутствует — см. docs/EVAL_RECOVERY.md.</Empty>
        ) : (
          <ul className="list-disc space-y-1 pl-5 text-sm text-slate-700">
            {report.methodology.map((m, i) => (
              <li key={i}>{m}</li>
            ))}
          </ul>
        )}
        <div className="mt-3">
          <JsonDetails label="Полный JSON отчёта" value={report.raw} />
        </div>
      </Card>
    </div>
  );
}

function MetricsTable({ rows }: { rows: EvalRow[] }) {
  if (rows.length === 0) return <Empty>В отчёте нет ни одного прогона.</Empty>;
  const metrics = METRICS.filter((m) => rows.some((r) => r.values[m.id] !== null));
  return (
    <Card title="Метрики по движкам">
      <div className="-mx-4 overflow-x-auto px-4">
        <table className="w-full min-w-[640px] text-left text-sm">
          <thead className="border-b border-slate-200 text-xs text-slate-500">
            <tr>
              <th className="py-2 pr-3 font-medium">Метрика</th>
              {rows.map((r) => (
                <th key={r.key} className="py-2 pr-3 align-bottom font-medium">
                  <div className="flex flex-col gap-1">
                    <span className="text-slate-900">{r.label}</span>
                    <span className="font-mono text-[11px] font-normal">{r.model}</span>
                    {r.ran ? (
                      <SourceBadge source={r.engine === "mock" ? "SIMULATED" : "LLM"}>{r.engine === "mock" ? "MOCK" : `${r.engine.toUpperCase()} · прогнан`}</SourceBadge>
                    ) : (
                      <SourceBadge source="ERROR">{r.status === "ERROR" ? "ОШИБКА" : "NOT RUN"}</SourceBadge>
                    )}
                  </div>
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {rows.some((r) => !r.ran) && (
              <tr>
                <td className="py-2 pr-3 text-slate-600">Статус</td>
                {rows.map((r) => (
                  <td key={r.key} className={cx("py-2 pr-3 text-xs", r.ran ? "text-emerald-700" : "text-rose-700")}>
                    {r.ran ? "выполнен" : r.note ?? "не запускался"}
                  </td>
                ))}
              </tr>
            )}
            {metrics.map((m) => {
              const best = bestIndex(rows, m);
              return (
                <tr key={m.id}>
                  <td className="py-2 pr-3 text-slate-700">
                    {m.label}
                    {m.hint && <div className="text-[11px] text-slate-400">{m.hint}</div>}
                  </td>
                  {rows.map((r, i) => (
                    <td key={r.key} className={cx("whitespace-nowrap py-2 pr-3 tabular-nums", i === best ? "font-semibold text-emerald-700" : r.ran ? "text-slate-900" : "text-slate-400")}>
                      {r.ran ? formatMetric(r.values[m.id], m.format) : "—"}
                    </td>
                  ))}
                </tr>
              );
            })}
            {rows.some((r) => r.costBasis) && (
              <tr>
                <td className="py-2 pr-3 text-slate-700">Основа расчёта стоимости</td>
                {rows.map((r) => (
                  <td key={r.key} className="max-w-xs py-2 pr-3 text-[11px] text-slate-600">
                    {r.costBasis ?? "—"}
                  </td>
                ))}
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-[11px] text-slate-500">Зелёным — лучшее значение среди реально прогнанных моделей (MOCK и строки NOT RUN не сравниваются; при равенстве ничего не выделено).</p>
    </Card>
  );
}

function ConfusionCard({ row, confusion }: { row: EvalRow; confusion: Confusion }) {
  const max = Math.max(1, ...confusion.matrix.flat());
  const top = topConfusions(confusion);
  const name = (k: string) => REASON_LABEL[k] ?? k;
  return (
    <Card title={`Путаница причин · ${row.label}`}>
      <div className="-mx-4 overflow-x-auto px-4">
        <table className="text-center text-[11px]">
          <thead>
            <tr>
              <th className="p-1 text-left font-medium text-slate-500">истина ↓ / ответ →</th>
              {confusion.labels.map((l) => (
                <th key={l} className="max-w-[4.5rem] p-1 font-medium text-slate-500" title={l}>
                  {name(l)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {confusion.matrix.map((r, gi) => (
              <tr key={confusion.labels[gi]}>
                <th className="whitespace-nowrap p-1 text-left font-medium text-slate-600">{name(confusion.labels[gi])}</th>
                {r.map((x, pi) => (
                  <td
                    key={pi}
                    className={cx("h-7 w-12 rounded tabular-nums", x === 0 ? "text-slate-300" : gi === pi ? "font-semibold text-emerald-900" : "font-semibold text-rose-900")}
                    style={x > 0 ? { backgroundColor: gi === pi ? `rgba(16,185,129,${0.12 + (0.5 * x) / max})` : `rgba(244,63,94,${0.1 + (0.45 * x) / max})` } : undefined}
                  >
                    {x}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {top.length > 0 ? (
        <div className="mt-2 text-xs text-slate-600">
          Чаще всего путает: {top.map((t) => `${name(t.gold)} → ${name(t.predicted)} (${t.count})`).join("; ")}
        </div>
      ) : (
        <div className="mt-2 text-xs text-emerald-700">Ошибок в причинах нет.</div>
      )}
    </Card>
  );
}
