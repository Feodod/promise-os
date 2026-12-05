/**
 * Eval runner for the Sales Recovery decision model (spec section H).
 *
 *   npm run eval:recovery -- --engine llm --base-url http://127.0.0.1:11434/v1 --model qwen3.5:9b-q8_0 [--model gemma4:12b-it-qat ...] [--engine jev] [--engine mock]
 *
 * Why `node --conditions=react-server --import tsx`: the decision engine lives in server modules that
 * `import "server-only"`. That package throws under the default export condition and is an empty module
 * under the `react-server` condition (the one Next uses for server code), so the npm script runs Node with
 * that condition. `--import tsx` adds TypeScript + tsconfig `@/` paths.
 *
 * Options:
 *   --engine llm|mock|jev   repeatable; default llm
 *   --model NAME            repeatable; one llm run per model (needs --base-url unless LLM_BASE_URL is set)
 *   --base-url URL          OpenAI-compatible endpoint for llm runs (e.g. local Ollama)
 *   --api-key KEY           key for --base-url (default: EVAL_LLM_API_KEY or "ollama"); never written to the report
 *   --reasoning-effort none|low|medium|high
 *   --limit N               first N cases only (whole report is marked as partial; for smoke tests)
 *   --subset N              this run only: stratified subset of N cases (same N → same cases); for slow models.
 *                           The run is marked as a subset; --merge keeps full runs of other models.
 *   --render-only           do not call any engine: rebuild conclusions + docs/EVAL_RECOVERY.md from the existing JSON
 *   --concurrency N         parallel requests per run (default 1 — honest latency on a local GPU)
 *   --dry-run               do not write .data/eval-recovery.json / docs/EVAL_RECOVERY.md
 *   --merge                 keep runs of other engine/model pairs from the existing report (same dataset size)
 *
 * TEST DATA only: never touches the DB, MCP or any payment. Jev is called only if JEV_API_URL + JEV_API_KEY
 * are set AND --engine jev is passed; otherwise its row is "NOT RUN".
 */
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_RECOVERY_POLICY, planRecovery, RECOVERY_REASONS } from "@/lib/domain/sales-recovery";
import { dataDir } from "@/lib/server/env";
// Imported from the defining modules: this .mts file is ESM and the app's .ts files load as CommonJS under
// tsx, where Node cannot see names re-exported through `export *` from index.ts.
import { engineById } from "@/lib/server/decisions";
import { RECOVERY_QUESTIONS, toRecoveryDecisionInput } from "@/lib/server/decisions/recovery-questions";
import { DecisionError, type DecisionEngine, type EngineId } from "@/lib/server/decisions/types";
import {
  buildConclusions,
  buildLimitations,
  ciHalfWidthPp,
  computeMetrics,
  countBy,
  EvalDatasetSchema,
  renderMarkdown,
  type CaseOutcome,
  type EvalCase,
  type EvalReason,
  type EvalRecoveryReport,
  type EvalRun,
  stratifiedSubset,
  SUBSET_METHOD,
  summarizeRun,
} from "../data/eval/eval-lib";

const ROOT = process.cwd();
const DATASET_PATH = "data/eval/sales-recovery-cases.json";
const REPORT_JSON = path.join(dataDir(), "eval-recovery.json");
const REPORT_MD = path.join(ROOT, "docs", "EVAL_RECOVERY.md");

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

type Args = {
  engines: EngineId[];
  models: string[];
  baseUrl: string | undefined;
  apiKey: string | undefined;
  reasoningEffort: string | undefined;
  limit: number | null;
  subset: number | null;
  renderOnly: boolean;
  concurrency: number;
  dryRun: boolean;
  merge: boolean;
};

function parseArgs(argv: string[]): Args {
  const a: Args = { engines: [], models: [], baseUrl: undefined, apiKey: undefined, reasoningEffort: undefined, limit: null, subset: null, renderOnly: false, concurrency: 1, dryRun: false, merge: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${flag}: нужно значение`);
      return v;
    };
    switch (flag) {
      case "--engine": {
        const v = next();
        if (v !== "llm" && v !== "jev" && v !== "mock") throw new Error(`--engine: llm | jev | mock, получено ${v}`);
        if (!a.engines.includes(v)) a.engines.push(v);
        break;
      }
      case "--model": a.models.push(next()); break;
      case "--base-url": a.baseUrl = next(); break;
      case "--api-key": a.apiKey = next(); break;
      case "--reasoning-effort": a.reasoningEffort = next(); break;
      case "--limit": a.limit = Math.max(1, Number.parseInt(next(), 10)); break;
      case "--subset": a.subset = Math.max(1, Number.parseInt(next(), 10)); break;
      case "--render-only": a.renderOnly = true; break;
      case "--concurrency": a.concurrency = Math.max(1, Number.parseInt(next(), 10)); break;
      case "--dry-run": a.dryRun = true; break;
      case "--merge": a.merge = true; break;
      case "--help":
      case "-h":
        console.log(fs.readFileSync(new URL(import.meta.url), "utf8").split("*/")[0]);
        process.exit(0);
      default:
        throw new Error(`Неизвестный флаг: ${flag} (см. --help)`);
    }
  }
  if (a.engines.length === 0) a.engines = ["llm"];
  if (a.limit !== null && a.subset !== null) throw new Error("--limit и --subset вместе не используются");
  if (a.models.length > 0 && !a.engines.includes("llm")) throw new Error("--model задан, но --engine llm не выбран");
  return a;
}

/** Next.js loads .env files for the app; a plain Node script must do it itself (existing variables win). */
function loadEnvFiles() {
  for (const f of [".env.local", ".env"]) {
    const p = path.join(ROOT, f);
    if (fs.existsSync(p)) process.loadEnvFile(p);
  }
}

/* ------------------------------------------------------------------ */
/* Running one engine                                                  */
/* ------------------------------------------------------------------ */

const errText = (e: unknown) => (e instanceof DecisionError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e)).slice(0, 300);

async function runCase(engine: DecisionEngine, c: EvalCase): Promise<CaseOutcome> {
  const base: CaseOutcome = {
    id: c.id,
    difficulty: c.difficulty,
    goldReason: c.gold.reason,
    goldWantsToBuy: c.gold.wantsToBuy,
    goldAskedNotToContact: c.gold.askedNotToContact,
    goldAction: c.gold.action,
    amountMinor: c.facts.amountMinor,
    outcome: "ERROR",
    predReason: null,
    reasonConfidence: null,
    reasonProbabilities: null,
    wantsToBuy: null,
    askedNotToContact: null,
    urgency: null,
    predAction: null,
    discountPercent: null,
    newAmountMinor: null,
    latencyMs: null,
    inputTokens: null,
    outputTokens: null,
    costUsd: null,
    costBasis: null,
    error: null,
  };
  const started = performance.now();
  let result;
  try {
    result = await engine.decide({ state: c.state, questions: RECOVERY_QUESTIONS });
  } catch (e) {
    const invalid = e instanceof DecisionError && e.code === "INVALID_OUTPUT";
    return { ...base, outcome: invalid ? "INVALID_OUTPUT" : "ERROR", latencyMs: performance.now() - started, error: errText(e) };
  }
  const withUsage: CaseOutcome = {
    ...base,
    latencyMs: result.latencyMs,
    inputTokens: result.usage.inputTokens,
    outputTokens: result.usage.outputTokens,
    costUsd: result.cost.usd,
    costBasis: result.cost.basis,
  };
  let input;
  try {
    input = toRecoveryDecisionInput(result, { orderAgeMinutes: c.facts.orderAgeMinutes, invoicesSoFar: c.facts.invoicesSoFar, amountMinor: c.facts.amountMinor });
  } catch (e) {
    return { ...withUsage, outcome: "INVALID_OUTPUT", error: errText(e) };
  }
  const plan = planRecovery(input, DEFAULT_RECOVERY_POLICY);
  const modelCheck = plan.checks.find((ch) => ch.id === "model_output");
  const answered: CaseOutcome = {
    ...withUsage,
    predReason: (RECOVERY_REASONS as readonly string[]).includes(input.reason.choice) ? (input.reason.choice as EvalReason) : null,
    reasonConfidence: input.reason.confidence,
    reasonProbabilities: input.reason.probabilities,
    wantsToBuy: input.wantsToBuy,
    askedNotToContact: input.askedNotToContact,
    urgency: input.urgency,
    predAction: plan.action,
    discountPercent: plan.discountPercent,
    newAmountMinor: plan.newAmountMinor,
  };
  // planRecovery escalates on malformed model output; for the eval that is an invalid answer, not a decision.
  if (modelCheck && !modelCheck.passed) return { ...answered, outcome: "INVALID_OUTPUT", error: modelCheck.detail };
  return { ...answered, outcome: "OK" };
}

async function runEngine(engine: DecisionEngine, cases: EvalCase[], concurrency: number, tag: string): Promise<CaseOutcome[]> {
  const out: CaseOutcome[] = new Array(cases.length);
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < cases.length) {
      const i = next++;
      const c = cases[i];
      const r = await runCase(engine, c);
      out[i] = r;
      done++;
      const mark = r.outcome !== "OK" ? r.outcome : r.predReason === c.gold.reason ? "ok" : "MISS";
      const act = r.predAction ? `${r.predAction}${r.predAction === c.gold.action ? "" : ` (эталон ${c.gold.action})`}` : r.error ?? "";
      console.log(`[${tag}] ${String(done).padStart(3)}/${cases.length} ${c.id} ${c.gold.reason} → ${r.predReason ?? "—"} [${mark}] ${act} · ${r.latencyMs !== null ? Math.round(r.latencyMs) : "—"} мс`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, cases.length) }, worker));
  return out;
}

function notRun(engine: DecisionEngine, reason: string): EvalRun {
  return { engine: engine.id, model: engine.model, label: engine.label, baseUrl: null, status: "NOT_RUN", notRunReason: reason, startedAt: null, finishedAt: null, metrics: null, cases: [], subset: null, reasoningEffort: null };
}

/** Conclusions/limitations are recomputed from the final set of runs (after --merge), then rendered. */
function finalize(report: EvalRecoveryReport): EvalRecoveryReport {
  // Stable order for the table: production LLM, other LLMs, MOCK, Jev.
  const prod = process.env.LLM_MODEL ?? null;
  const rank = (r: EvalRun) => (r.engine === "llm" ? (r.model === prod ? 0 : 1) : r.engine === "mock" ? 2 : 3);
  const runs = report.runs.map((r, i) => ({ r, i })).sort((a, b) => rank(a.r) - rank(b.r) || a.i - b.i).map((x) => x.r);
  const withRuns = { ...report, runs, conclusions: undefined, limitations: undefined };
  return { ...withRuns, conclusions: buildConclusions(withRuns, { productionModel: process.env.LLM_MODEL ?? null }), limitations: buildLimitations(withRuns) };
}

function writeReport(report: EvalRecoveryReport) {
  fs.writeFileSync(REPORT_JSON, JSON.stringify(report, null, 2) + "\n", "utf8");
  fs.writeFileSync(REPORT_MD, renderMarkdown(report), "utf8");
  console.log(`\nЗаписано: ${path.relative(ROOT, REPORT_JSON)}, ${path.relative(ROOT, REPORT_MD)}`);
}

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */

async function main() {
  const args = parseArgs(process.argv.slice(2));
  loadEnvFiles();

  if (args.renderOnly) {
    if (!fs.existsSync(REPORT_JSON)) throw new Error(`--render-only: нет ${REPORT_JSON}`);
    const prev = JSON.parse(fs.readFileSync(REPORT_JSON, "utf8")) as EvalRecoveryReport;
    const n = prev.dataset.n;
    const report = finalize({ ...prev, methodology: methodology(n, 1) });
    if (args.dryRun) console.log(renderMarkdown(report));
    else writeReport(report);
    return;
  }

  const dataset = EvalDatasetSchema.parse(JSON.parse(fs.readFileSync(path.join(ROOT, DATASET_PATH), "utf8")));
  const cases = args.limit ? dataset.cases.slice(0, args.limit) : dataset.cases;
  const runCases = args.subset ? stratifiedSubset(cases, args.subset) : cases;
  const subset = runCases.length < cases.length ? { n: runCases.length, method: SUBSET_METHOD } : null;
  console.log(`TEST DATA: ${DATASET_PATH}, N=${cases.length}${args.limit ? ` из ${dataset.cases.length} (--limit)` : ""}${subset ? `; этот прогон — подмножество N=${subset.n}` : ""}`);

  const runs: EvalRun[] = [];
  const plan: { engine: DecisionEngine; baseUrl: string | null }[] = [];
  for (const id of args.engines) {
    if (id === "jev") continue; // handled below: always reported
    if (id === "mock") plan.push({ engine: engineById("mock"), baseUrl: null });
    if (id === "llm") {
      const models = args.models.length ? args.models : [undefined];
      for (const model of models) {
        const opts = { baseUrl: args.baseUrl, model, apiKey: args.baseUrl ? (args.apiKey ?? process.env.EVAL_LLM_API_KEY ?? "ollama") : args.apiKey, reasoningEffort: args.reasoningEffort };
        const explicit = Object.values(opts).some((v) => v !== undefined);
        plan.push({ engine: engineById("llm", explicit ? opts : {}), baseUrl: args.baseUrl ?? process.env.LLM_BASE_URL ?? null });
      }
    }
  }

  for (const { engine, baseUrl } of plan) {
    if (engine.status === "NOT_CONFIGURED") {
      console.log(`NOT RUN: ${engine.label}`);
      runs.push(notRun(engine, `не настроен: ${engine.label}`));
      continue;
    }
    if (engine.id === "llm" && engine.status === "MOCK") console.log("Внимание: LLM_PROVIDER=mock — движок llm работает как MOCK.");
    console.log(`\n== ${engine.id} · ${engine.model} (${engine.status}) — ${engine.label}`);
    const startedAt = new Date().toISOString();
    const outcomes = await runEngine(engine, runCases, args.concurrency, `${engine.id}:${engine.model}`);
    const metrics = computeMetrics(outcomes);
    const live = engine.id === "llm" && engine.status === "LIVE";
    runs.push({
      engine: engine.id,
      model: engine.model,
      label: engine.label,
      baseUrl: live ? baseUrl : null,
      status: "RUN",
      notRunReason: null,
      startedAt,
      finishedAt: new Date().toISOString(),
      metrics,
      cases: outcomes,
      subset,
      reasoningEffort: live ? (args.reasoningEffort ?? process.env.LLM_REASONING_EFFORT ?? null) : null,
    });
    console.log(
      `   причина acc ${(metrics.reasonAccuracy * 100).toFixed(1)}%, macro-F1 ${metrics.reasonMacroF1.toFixed(3)}, действие acc ${(metrics.actionAccuracy * 100).toFixed(1)}%, невалидных ${(metrics.invalidOutputRate * 100).toFixed(1)}%, ошибок ${(metrics.errorRate * 100).toFixed(1)}%, p50 ${metrics.latencyMs.p50 === null ? "—" : Math.round(metrics.latencyMs.p50)} мс`,
    );
  }

  // Jev row is always present: NOT RUN without JEV_API_URL / JEV_API_KEY.
  const jev = engineById("jev");
  if (jev.status !== "LIVE") runs.push(notRun(jev, "нет API-ключа (JEV_API_URL / JEV_API_KEY не заданы)"));
  else if (!args.engines.includes("jev")) runs.push(notRun(jev, "не запрошен в этом прогоне (добавьте --engine jev)"));
  else {
    console.log(`\n== jev · ${jev.model} — ${jev.label}`);
    const startedAt = new Date().toISOString();
    const outcomes = await runEngine(jev, runCases, args.concurrency, `jev:${jev.model}`);
    runs.push({ engine: "jev", model: jev.model, label: jev.label, baseUrl: null, status: "RUN", notRunReason: null, startedAt, finishedAt: new Date().toISOString(), metrics: computeMetrics(outcomes), cases: outcomes, subset, reasoningEffort: null });
  }

  let finalRuns = runs;
  if (args.merge && fs.existsSync(REPORT_JSON)) {
    const prev = JSON.parse(fs.readFileSync(REPORT_JSON, "utf8")) as EvalRecoveryReport;
    if (prev.dataset?.nTotal === dataset.cases.length && !prev.dataset.limited && !args.limit) {
      const key = (r: EvalRun) => `${r.engine}|${r.model}`;
      const fresh = new Set(runs.filter((r) => r.status === "RUN").map(key));
      const kept = prev.runs.filter((r) => r.status === "RUN" && !fresh.has(key(r)));
      // A fresh run replacing an earlier run of the same engine/model on the same cases keeps its summary (run-to-run spread).
      for (const r of runs) {
        const old = prev.runs.find((p) => key(p) === key(r) && p.status === "RUN" && r.status === "RUN" && p.metrics?.n === r.metrics?.n && (p.subset?.n ?? null) === (r.subset?.n ?? null));
        const s = old ? summarizeRun(old) : null;
        if (old && s) r.previous = [...(old.previous ?? []), s].slice(-5);
      }
      finalRuns = [...kept, ...runs.filter((r) => !(r.status === "NOT_RUN" && kept.some((k) => key(k) === key(r))))];
      console.log(`--merge: сохранено прошлых прогонов: ${kept.length}`);
    } else {
      console.log("--merge: прошлый отчёт на другом наборе/частичный — не объединяю");
    }
  }

  const report: EvalRecoveryReport = finalize({
    version: 1,
    label: "TEST DATA",
    generatedAt: new Date().toISOString(),
    dataset: {
      path: DATASET_PATH,
      n: cases.length,
      nTotal: dataset.cases.length,
      limited: cases.length < dataset.cases.length,
      description: dataset.description,
      byReason: countBy(cases, (c) => c.gold.reason),
      byAction: countBy(cases, (c) => c.gold.action),
      byDifficulty: countBy(cases, (c) => c.difficulty),
    },
    policy: DEFAULT_RECOVERY_POLICY,
    questionsSource: "shared",
    methodology: methodology(cases.length, args.concurrency),
    runs: finalRuns,
  });

  if (args.dryRun) {
    console.log("\n--dry-run: файлы не записаны. Markdown-отчёт:\n");
    console.log(renderMarkdown(report));
    return;
  }
  writeReport(report);
}

function methodology(n: number, concurrency: number): string[] {
  const halfWidth = ciHalfWidthPp(n).toFixed(0);
  return [
    "Набор — TEST DATA: синтетические кейсы, написанные командой вручную (data/eval/build-sales-recovery-cases.mts). Реальных покупателей и персональных данных нет.",
    "Эталон причины, wantsToBuy и askedNotToContact — решение одного разметчика. Эталонное действие вычислено кодом из эталонных меток по порядку правил спецификации при DEFAULT_RECOVERY_POLICY (метки считаются точными); юнит-тест сверяет это с planRecovery.",
    "Каждому движку передаётся один и тот же state и один и тот же набор вопросов RECOVERY_QUESTIONS (src/lib/server/decisions/recovery-questions.ts — тот же, что использует сервис): причина (Choice по 7 причинам), «хочет купить» (Noul), «просил не писать» (Noul), срочность (Score 1–5).",
    "Действие модели = planRecovery(ответы модели + факты заказа, DEFAULT_RECOVERY_POLICY). Возраст заказа, число счетов и сумма берутся из данных кейса, не от модели; скидку и новую сумму считает код.",
    "Точность причины и действия считается по всем N кейсам: невалидный ответ или ошибка провайдера = промах. Brier и калибровка — только по валидным ответам.",
    "Macro-F1 — среднее F1 по причинам, присутствующим в наборе. wantsToBuy / askedNotToContact: порог 0,5; Brier = среднее (p − y)².",
    "Уверенность выбора причины = максимальная вероятность нормализованного распределения (вычисляется в коде одинаково для всех движков). ECE — 5 равных бинов по уверенности.",
    `Латентность — время вызова движка (latencyMs), запросов параллельно: ${concurrency}. Зависит от железа и загрузки машины; p50/p95 — по ближайшему рангу.`,
    "Стоимость / 1000 решений = средняя стоимость решения × 1000 с основанием от движка. Для локальной модели плата за API 0, электроэнергия и GPU не учтены; если тариф неизвестен — «нет данных», смотрите токены.",
    "Jev (TypeSafe AI): POST /v1/systemone, формат запроса по публичной OpenAPI-схеме api.typesafe.ai; те же вопросы и тот же текст состояния, что у LLM. В Jev уходят только синтетические тексты набора. Цена входа $0.042 / 1M токенов (выходные бесплатны) — из официальной документации docs.typesafe.ai/models, счёт провайдера не сверялся; без JEV_API_URL / JEV_API_KEY строка помечается NOT RUN.",
    "Модели прогоняются строго по одной (одна GPU, 12 ГБ VRAM). Модель, слишком медленная для полного набора, прогоняется на стратифицированном подмножестве (--subset N: по кругу по 7 причинам); её N указан в таблице, сравнение с остальными — на тех же кейсах (раздел «Выводы»).",
    "reasoning_effort передаётся в OpenAI-совместимый endpoint Ollama как есть (none = без «размышлений»); указан в строке модели.",
    `Ограничения: синтетика и малый N — при N=${n} 95 % доверительный интервал для доли около 50 % ≈ ±${halfWidth} п. п.; различия моделей меньше этого не считайте значимыми.`,
  ];
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
