/**
 * Tolerant reader for `.data/eval-recovery.json` (served by GET /api/merchant/recovery/eval).
 * The file is written by scripts/eval-recovery.mts; this reader accepts camelCase or snake_case keys,
 * flat or nested (`metrics.*`, `latency.p50Ms`) metrics, and fractions (0..1) for rates.
 * Unknown fields are not dropped: the page also shows the raw JSON.
 */
import { REASON_LABEL, formatUsd, isRecord } from "../model";

export type MetricFormat = "pct" | "f3" | "ms" | "int" | "usd";

export type MetricDef = { id: string; label: string; hint?: string; format: MetricFormat; keys: string[]; lowerIsBetter?: boolean; /** Not a quality measure (e.g. token counts): never highlighted as "best". */ neutral?: boolean };

export const METRICS: MetricDef[] = [
  { id: "reasonAccuracy", label: "Точность причины", format: "pct", keys: ["reasonAccuracy", "reason_accuracy", "reasonAcc", "reason.accuracy"] },
  { id: "reasonMacroF1", label: "Macro-F1 причины", format: "f3", keys: ["reasonMacroF1", "macroF1", "reason_macro_f1", "macro_f1", "reason.macroF1"] },
  { id: "wantsToBuyAccuracy", label: "«Хочет купить»: точность", format: "pct", keys: ["wantsToBuyAccuracy", "wants_to_buy_accuracy", "wantsAccuracy", "wantsToBuy.accuracy"] },
  { id: "wantsToBuyBrier", label: "«Хочет купить»: Brier", hint: "меньше — лучше", format: "f3", lowerIsBetter: true, keys: ["wantsToBuyBrier", "wants_to_buy_brier", "brier", "wantsToBuy.brier"] },
  { id: "notContactAccuracy", label: "«Не беспокоить»: точность", format: "pct", keys: ["askedNotToContactAccuracy", "notContactAccuracy", "asked_not_to_contact_accuracy", "askedNotToContact.accuracy"] },
  { id: "actionAccuracy", label: "Точность действия (после политики)", format: "pct", keys: ["actionAccuracy", "action_accuracy", "action.accuracy"] },
  { id: "ece", label: "Калибровка (ECE, 5 корзин)", hint: "меньше — лучше", format: "f3", lowerIsBetter: true, keys: ["ece", "reasonEce", "calibrationEce", "calibration.ece", "reason_ece"] },
  { id: "invalidOutputRate", label: "Невалидных ответов", format: "pct", lowerIsBetter: true, keys: ["invalidOutputRate", "invalidRate", "invalid_output_rate", "invalid.rate"] },
  { id: "latencyP50Ms", label: "Задержка p50", format: "ms", lowerIsBetter: true, keys: ["latencyP50Ms", "latencyP50", "p50Ms", "latency_p50_ms", "latency.p50Ms", "latency.p50", "latencyMs.p50"] },
  { id: "latencyP95Ms", label: "Задержка p95", format: "ms", lowerIsBetter: true, keys: ["latencyP95Ms", "latencyP95", "p95Ms", "latency_p95_ms", "latency.p95Ms", "latency.p95", "latencyMs.p95"] },
  { id: "inputTokens", label: "Токенов на вход (среднее)", format: "int", neutral: true, keys: ["avgInputTokens", "inputTokensAvg", "inputTokens", "tokens.avgInput", "tokens.inputAvg", "usage.inputTokens"] },
  { id: "outputTokens", label: "Токенов на выход (среднее)", format: "int", neutral: true, keys: ["avgOutputTokens", "outputTokensAvg", "outputTokens", "tokens.avgOutput", "tokens.outputAvg", "usage.outputTokens"] },
  { id: "costPer1000Usd", label: "Стоимость 1000 решений", format: "usd", lowerIsBetter: true, keys: ["costPer1000Usd", "costPer1000", "cost_per_1000_usd", "costPer1kUsd", "cost.per1000Usd", "cost.usdPer1000"] },
];

export type Confusion = { labels: string[]; matrix: number[][] };

export type EvalRow = {
  key: string;
  engine: string;
  model: string;
  label: string;
  status: string;
  ran: boolean;
  note: string | null;
  values: Record<string, number | null>;
  costBasis: string | null;
  n: number | null;
  confusion: Confusion | null;
  raw: unknown;
};

export type EvalReport =
  | { available: false; reason: string | null }
  | { available: true; generatedAt: string | null; dataLabel: string; n: number | null; datasetNote: string | null; rows: EvalRow[]; methodology: string[]; raw: unknown };

function getPath(obj: Record<string, unknown>, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split(".")) {
    if (!isRecord(cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

function firstNumber(sources: Record<string, unknown>[], keys: string[]): number | null {
  for (const s of sources)
    for (const k of keys) {
      const v = getPath(s, k);
      if (typeof v === "number" && Number.isFinite(v)) return v;
    }
  return null;
}

function firstString(sources: Record<string, unknown>[], keys: string[]): string | null {
  for (const s of sources)
    for (const k of keys) {
      const v = getPath(s, k);
      if (typeof v === "string" && v.trim()) return v;
    }
  return null;
}

function readConfusion(v: unknown): Confusion | null {
  if (!isRecord(v)) return null;
  if (Array.isArray(v.labels) && Array.isArray(v.matrix)) {
    const labels = v.labels.map(String);
    const matrix = v.matrix.map((r) => (Array.isArray(r) ? r.map((x) => (typeof x === "number" ? x : 0)) : []));
    return labels.length && matrix.length === labels.length ? { labels, matrix } : null;
  }
  // { gold: { predicted: count } }
  const golds = Object.keys(v).filter((k) => isRecord(v[k]));
  if (golds.length === 0) return null;
  const labelSet = new Set<string>(golds);
  for (const g of golds) for (const p of Object.keys(v[g] as Record<string, unknown>)) labelSet.add(p);
  const order = [...labelSet].sort((a, b) => {
    const ia = Object.keys(REASON_LABEL).indexOf(a);
    const ib = Object.keys(REASON_LABEL).indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.localeCompare(b);
  });
  const matrix = order.map((g) => order.map((p) => {
    const row = v[g];
    const x = isRecord(row) ? row[p] : undefined;
    return typeof x === "number" ? x : 0;
  }));
  return { labels: order, matrix };
}

function toRowList(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  if (isRecord(v)) return Object.entries(v).map(([k, x]) => (isRecord(x) ? { name: k, ...x } : x));
  return [];
}

function readRow(v: unknown, i: number): EvalRow | null {
  if (!isRecord(v)) return null;
  const metrics = isRecord(v.metrics) ? v.metrics : {};
  const sources = [metrics, v];
  const engine = firstString([v], ["engine", "engineId", "id", "name"]) ?? "?";
  const model = firstString([v], ["model", "modelId"]) ?? "—";
  const statusRaw = firstString([v], ["status"]);
  const values: Record<string, number | null> = {};
  for (const m of METRICS) values[m.id] = firstNumber(sources, m.keys);
  const anyValue = Object.values(values).some((x) => x !== null);
  const status = (statusRaw ?? (anyValue ? "OK" : "NOT_RUN")).toUpperCase();
  const ran = !/NOT[_ ]?RUN|SKIP|ERROR|FAIL/.test(status) && anyValue;
  return {
    key: `${engine}:${model}:${i}`,
    engine,
    model,
    label: firstString([v], ["label", "engineLabel"]) ?? `${engine} · ${model}`,
    status,
    ran,
    note: firstString(sources, ["note", "reason", "notRunReason", "error", "message"]),
    values,
    costBasis: firstString(sources, ["costBasis", "cost.basis", "cost_basis", "basis"]),
    n: firstNumber(sources, ["n", "cases", "count", "total"]),
    confusion: readConfusion(metrics.confusion ?? v.confusion ?? metrics.reasonConfusion ?? v.reasonConfusion),
    raw: v,
  };
}

export function readEvalReport(v: unknown): EvalReport {
  if (!isRecord(v)) return { available: false, reason: null };
  if (v.available === false) return { available: false, reason: typeof v.reason === "string" ? v.reason : typeof v.message === "string" ? v.message : null };
  const dataset = isRecord(v.dataset) ? v.dataset : {};
  const rows = toRowList(v.engines ?? v.runs ?? v.results ?? v.rows ?? v.models)
    .map(readRow)
    .filter((r): r is EvalRow => r !== null);
  const methodologyRaw = v.methodology ?? v.notes;
  const methodology = Array.isArray(methodologyRaw) ? methodologyRaw.filter((x): x is string => typeof x === "string") : typeof methodologyRaw === "string" ? methodologyRaw.split(/\n+/).filter(Boolean) : [];
  return {
    available: true,
    generatedAt: firstString([v], ["generatedAt", "createdAt", "date", "ranAt"]),
    dataLabel: firstString([v, dataset], ["dataLabel", "label"]) ?? "TEST DATA",
    n: firstNumber([v, dataset], ["n", "size", "count", "total"]) ?? (Array.isArray(dataset.cases) ? dataset.cases.length : null),
    datasetNote: firstString([dataset, v], ["note", "description", "path", "source"]),
    rows,
    methodology,
    raw: v,
  };
}

export function formatMetric(x: number | null, format: MetricFormat): string {
  if (x === null) return "—";
  switch (format) {
    case "pct": {
      const p = x <= 1 ? x * 100 : x;
      return `${p.toLocaleString("ru-RU", { maximumFractionDigits: 1 })}%`;
    }
    case "f3":
      return x.toLocaleString("ru-RU", { minimumFractionDigits: 3, maximumFractionDigits: 3 });
    case "ms":
      return x >= 10_000 ? `${(x / 1000).toLocaleString("ru-RU", { maximumFractionDigits: 1 })} с` : `${Math.round(x).toLocaleString("ru-RU")} мс`;
    case "int":
      return Math.round(x).toLocaleString("ru-RU");
    case "usd":
      return formatUsd(x);
  }
}

/** Index of the best run for a metric (only runs that actually ran and have a value), or -1. */
export function bestIndex(rows: EvalRow[], m: MetricDef): number {
  if (m.neutral) return -1;
  // Only real engines that ran compete: the keyword MOCK is not a model (its 0 ms / $0 would always "win").
  const candidates = rows.map((r, i) => ({ i, x: r.values[m.id] })).filter(({ i, x }) => rows[i].ran && rows[i].engine !== "mock" && x !== null && x !== undefined) as {
    i: number;
    x: number;
  }[];
  // A "best" among a single run is meaningless.
  if (candidates.length < 2) return -1;
  const bestValue = candidates.reduce((b, c) => (m.lowerIsBetter ? Math.min(b, c.x) : Math.max(b, c.x)), candidates[0].x);
  const winners = candidates.filter((c) => c.x === bestValue);
  // A tie is not a win: nothing is highlighted.
  return winners.length === 1 ? winners[0].i : -1;
}

/** Largest off-diagonal cells of a confusion matrix: "gold → predicted (count)". */
export function topConfusions(c: Confusion, limit = 3): { gold: string; predicted: string; count: number }[] {
  const out: { gold: string; predicted: string; count: number }[] = [];
  c.matrix.forEach((row, gi) =>
    row.forEach((count, pi) => {
      if (gi !== pi && count > 0) out.push({ gold: c.labels[gi], predicted: c.labels[pi], count });
    }),
  );
  return out.sort((a, b) => b.count - a.count).slice(0, limit);
}
