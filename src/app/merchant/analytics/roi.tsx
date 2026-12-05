"use client";

import { useState } from "react";
import { api } from "@/lib/client/api";
import type { RoiInput, RoiResult } from "@/lib/domain/analytics";
import { Button, Card, Kpi, Notice, SourceBadge, cx } from "@/components/ui";
import { ApiErrorView, IssueList, type FieldIssue } from "../setup/shared";

type RoiResponse = { result: RoiResult; label: string };
type Inputs = Record<keyof RoiInput, string>;

const FIELDS: { key: keyof RoiInput; label: string; unit: string; min: number; max?: number; hint?: string }[] = [
  { key: "orders", label: "Заказов в месяц", unit: "шт", min: 0 },
  { key: "savedMinutesPerOrder", label: "Сэкономлено минут поддержки на заказ", unit: "мин", min: 0, hint: "уточнения, статусы, «где мой заказ»" },
  { key: "hourlySupportCost", label: "Стоимость часа поддержки", unit: "₽/ч", min: 0 },
  { key: "sessions", label: "Сессий покупателей в месяц", unit: "шт", min: 0 },
  { key: "conversionLiftPct", label: "Прирост конверсии", unit: "п.п.", min: -100, max: 100 },
  { key: "aov", label: "Средний чек (AOV)", unit: "₽", min: 0 },
  { key: "grossMarginPct", label: "Валовая маржа", unit: "%", min: 0, max: 100 },
  { key: "totalCost", label: "Полная стоимость PROMISE.OS в месяц", unit: "₽", min: 0, hint: "подписка, LLM, поддержка интеграции" },
];

const DEFAULTS: Omit<Inputs, "conversionLiftPct"> = {
  orders: "1000",
  savedMinutesPerOrder: "3",
  hourlySupportCost: "400",
  sessions: "20000",
  aov: "2500",
  grossMarginPct: "30",
  totalCost: "50000",
};

function rub(x: number): string {
  return `${x.toLocaleString("ru-RU", { maximumFractionDigits: 2 })} ₽`;
}
function n(x: number): string {
  return x.toLocaleString("ru-RU", { maximumFractionDigits: 2 });
}

function parse(inputs: Inputs): { value: RoiInput | null; issues: FieldIssue[] } {
  const issues: FieldIssue[] = [];
  const out = {} as RoiInput;
  for (const f of FIELDS) {
    const raw = inputs[f.key].trim().replace(/\s/g, "").replace(",", ".");
    const v = Number(raw);
    if (raw === "" || !Number.isFinite(v)) {
      issues.push({ path: f.key, message: `${f.label}: нужно число` });
      continue;
    }
    if (v < f.min || (f.max !== undefined && v > f.max)) {
      issues.push({ path: f.key, message: `${f.label}: от ${f.min}${f.max !== undefined ? ` до ${f.max}` : ""}` });
      continue;
    }
    out[f.key] = v;
  }
  return issues.length ? { value: null, issues } : { value: out, issues };
}

/** ROI calculator: inputs → POST /api/analytics/roi (same formulas as the server, shown explicitly). */
export function RoiCalculator({ measuredLiftPp, sampleNote, smallSample }: { measuredLiftPp: number | null; sampleNote: string | null; smallSample: boolean }) {
  const [base, setBase] = useState(DEFAULTS);
  // null = the person has not typed a lift yet: use the measured difference (or 0) as the prefill.
  const [liftInput, setLiftInput] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [issues, setIssues] = useState<FieldIssue[]>([]);
  const [res, setRes] = useState<{ input: RoiInput; response: RoiResponse } | null>(null);

  const liftValue = liftInput ?? String(measuredLiftPp ?? 0);
  const inputs: Inputs = { ...base, conversionLiftPct: liftValue };
  const parsed = parse(inputs);
  const stale = res !== null && parsed.value !== null && JSON.stringify(parsed.value) !== JSON.stringify(res.input);

  async function calculate() {
    setIssues(parsed.issues);
    if (!parsed.value) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api<RoiResponse>("/api/analytics/roi", { body: parsed.value });
      setRes({ input: parsed.value, response: r });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  const liftSource =
    liftInput !== null
      ? "введено вручную — это допущение"
      : measuredLiftPp !== null
        ? `подставлено из измеренной разницы доли оплат (PROMISE.OS − обычный магазин) по ${sampleNote ?? "TEST DATA"}${smallSample ? "; выборка мала — это не доказательство эффекта" : ""}`
        : "измеренной разницы нет — подставлен 0; любое другое значение будет допущением";

  return (
    <Card
      title={
        <span className="flex flex-wrap items-center gap-2">
          Калькулятор ROI <SourceBadge source="MODELLED">MODELLED ESTIMATE</SourceBadge>
        </span>
      }
    >
      <p className="mb-4 text-sm text-slate-600">
        Модельная оценка, а не измеренный результат. Все поля, кроме прироста конверсии, — допущения магазина; подставьте свои цифры.
      </p>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {FIELDS.map((f) => (
          <div key={f.key}>
            <label className="label" htmlFor={`roi-${f.key}`}>
              {f.label}, {f.unit}
            </label>
            <input
              id={`roi-${f.key}`}
              className="input"
              inputMode="decimal"
              value={inputs[f.key]}
              onChange={(e) => (f.key === "conversionLiftPct" ? setLiftInput(e.target.value) : setBase((b) => ({ ...b, [f.key]: e.target.value })))}
            />
            {f.key === "conversionLiftPct" ? (
              <div className={cx("mt-1 text-xs", liftInput === null && measuredLiftPp !== null ? "text-indigo-700" : "text-amber-700")}>{liftSource}</div>
            ) : (
              f.hint && <div className="mt-1 text-xs text-slate-500">{f.hint}</div>
            )}
          </div>
        ))}
      </div>
      <div className="mt-4 flex flex-wrap gap-2">
        <Button onClick={() => void calculate()} loading={busy}>
          Рассчитать
        </Button>
        <Button
          variant="ghost"
          onClick={() => {
            setBase(DEFAULTS);
            setLiftInput(null);
            setIssues([]);
          }}
          disabled={busy}
        >
          Сбросить к значениям по умолчанию
        </Button>
      </div>
      {issues.length > 0 && (
        <div role="alert" className="mt-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">
          <IssueList issues={issues} />
        </div>
      )}
      <div className="mt-3">
        <ApiErrorView error={error} />
      </div>

      <div className="mt-4 rounded-lg bg-slate-50 p-3 text-sm">
        <div className="mb-2 font-medium text-slate-800">Формулы</div>
        <ul className="space-y-1 font-mono text-xs text-slate-700">
          <li>Экономия поддержки = заказы × мин_на_заказ × ставка_₽/ч ÷ 60</li>
          <li>Доп. маржа = сессии × (прирост_конверсии ÷ 100) × AOV × (маржа ÷ 100)</li>
          <li>Чистая выгода = экономия поддержки + доп. маржа − полная стоимость</li>
          <li>ROI = чистая выгода ÷ полная стоимость × 100%</li>
        </ul>
      </div>

      {res && (
        <div className={cx("mt-4 space-y-3", stale && "opacity-60")}>
          <div className="flex flex-wrap items-center gap-2">
            <SourceBadge source="MODELLED">{res.response.label}</SourceBadge>
            {stale && <span className="text-xs text-amber-700">Входные данные изменились — нажмите «Рассчитать» ещё раз.</span>}
          </div>
          <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
            <Kpi label="Экономия поддержки / мес" value={rub(res.response.result.supportSavings)} />
            <Kpi label="Доп. маржа / мес" value={rub(res.response.result.incrementalMargin)} />
            <Kpi
              label="Чистая выгода / мес"
              value={<span className={res.response.result.netBenefit < 0 ? "text-rose-700" : "text-emerald-700"}>{rub(res.response.result.netBenefit)}</span>}
            />
            <Kpi label="ROI" value={res.response.result.roiPct === null ? "—" : `${n(res.response.result.roiPct)}%`} hint={res.response.result.roiPct === null ? "стоимость = 0, ROI не определён" : undefined} />
          </div>
          <ul className="space-y-1 rounded-lg border border-slate-200 p-3 font-mono text-xs text-slate-700">
            <li>
              {n(res.input.orders)} × {n(res.input.savedMinutesPerOrder)} × {n(res.input.hourlySupportCost)} ÷ 60 = {rub(res.response.result.supportSavings)}
            </li>
            <li>
              {n(res.input.sessions)} × ({n(res.input.conversionLiftPct)} ÷ 100) × {n(res.input.aov)} × ({n(res.input.grossMarginPct)} ÷ 100) = {rub(res.response.result.incrementalMargin)}
            </li>
            <li>
              {rub(res.response.result.supportSavings)} + {rub(res.response.result.incrementalMargin)} − {rub(res.input.totalCost)} = {rub(res.response.result.netBenefit)}
            </li>
            <li>
              {res.response.result.roiPct === null
                ? "ROI: полная стоимость 0 — деление невозможно"
                : `${rub(res.response.result.netBenefit)} ÷ ${rub(res.input.totalCost)} × 100% = ${n(res.response.result.roiPct)}%`}
            </li>
          </ul>
          <Notice tone="warn">
            MODELLED ESTIMATE: результат зависит от допущений выше. Прирост конверсии из демо-прогонов (TEST DATA) не является доказательством эффекта для реального магазина.
          </Notice>
        </div>
      )}
    </Card>
  );
}
