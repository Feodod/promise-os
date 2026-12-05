import "server-only";
import { env } from "../env";
import { assertValidRequest, toAnswers } from "./distribution";
import { DecisionError, type DecisionEngine, type DecisionQuestion, type DecisionRequest, type DecisionResult } from "./types";

/**
 * Jev (TypeSafe AI) "System One" adapter. Format checked against the public OpenAPI schema
 * (https://api.typesafe.ai/openapi.json, POST /v1/systemone). Never called unless JEV_API_URL and JEV_API_KEY are set.
 * Request:  { model, state, questions: { name: { type: "choice", instructions, criteria: { id: description } }
 *                                     | { type: "noul", instructions }
 *                                     | { type: "score", instructions, criteria: [level 0 description, level 1, …] } } }
 * Response: { model, answers: { name: { type: "choice", choice, confidence, probabilities: { id: p } }
 *                                   | { type: "noul", noul }
 *                                   | { type: "score", score, confidence, legend, probabilities: { "0": p, … } } },
 *             usage: { input_tokens, output_tokens } }
 * Score levels are 0-based positions in Jev; they are mapped back to our scale values (e.g. 1..5) by position.
 * Engine-reported confidence is ignored; it is recomputed in code from the distribution like for every engine.
 */

export const JEV_LABEL_BASE = "Jev (TypeSafe AI)";
/** $ per 1M input tokens; both per the official docs (docs.typesafe.ai). */
export const JEV_PRICE_PER_M_INPUT_USD = 0.042;
const JEV_PRICE_BASIS = "Jev: $0.042 за 1M входных токенов — цена из официальной документации docs.typesafe.ai (счёт провайдера не сверялся); выходные токены бесплатны";

export type JevOptions = { baseUrl?: string; apiKey?: string; model?: string };

function toJevQuestion(q: DecisionQuestion): Record<string, unknown> {
  if (q.kind === "choice") return { type: "choice", instructions: q.prompt, criteria: Object.fromEntries(q.options.map((o) => [o.id, o.description])) };
  if (q.kind === "score") return { type: "score", instructions: q.prompt, criteria: q.scale.map((s) => s.description) };
  return { type: "noul", instructions: q.statement };
}

/** Pull the raw distribution / number out of a Jev answer object. */
function rawFromJevAnswer(q: DecisionQuestion, a: unknown): unknown {
  if (a === null || typeof a !== "object") return q.kind === "noul" ? a : undefined;
  const obj = a as Record<string, unknown>;
  if (q.kind === "noul") return obj.noul;
  const probs = obj.probabilities;
  if (!probs || typeof probs !== "object" || Array.isArray(probs)) return undefined;
  if (q.kind === "choice") return probs;
  // Score: Jev keys levels by 0-based position ("0".."n-1") → our scale values by the same position.
  const byPos = probs as Record<string, unknown>;
  return Object.fromEntries(q.scale.map((s, i) => [String(s.value), byPos[String(i)]]));
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Short, secret-free description of a 4xx body (FastAPI `detail`). */
async function errorDetail(res: Response): Promise<string> {
  try {
    const j = (await res.json()) as { detail?: unknown };
    const d = j.detail;
    if (typeof d === "string") return d.slice(0, 200);
    if (Array.isArray(d)) {
      return d
        .slice(0, 3)
        .map((x) => {
          const e = x as { loc?: unknown[]; msg?: string };
          return `${Array.isArray(e.loc) ? e.loc.join(".") : "?"}: ${e.msg ?? ""}`;
        })
        .join("; ")
        .slice(0, 300);
    }
  } catch {
    /* not JSON */
  }
  return "";
}

export class JevDecisionEngine implements DecisionEngine {
  id = "jev" as const;
  model: string;
  label: string;
  status: "LIVE" | "NOT_CONFIGURED";
  private url: string | null;
  private apiKey: string | null;

  constructor(opts: JevOptions = {}) {
    const e = env();
    this.url = opts.baseUrl ?? e.JEV_API_URL ?? null;
    this.apiKey = opts.apiKey ?? e.JEV_API_KEY ?? null;
    this.model = opts.model ?? e.JEV_MODEL;
    let validUrl = false;
    try {
      validUrl = !!this.url && /^https?:$/.test(new URL(this.url).protocol);
    } catch {
      validUrl = false;
    }
    this.status = validUrl && this.apiKey ? "LIVE" : "NOT_CONFIGURED";
    this.label =
      this.status === "LIVE" ? `${JEV_LABEL_BASE} · ${hostOf(this.url!)} · ${this.model}` : `${JEV_LABEL_BASE} — не подключён: нет JEV_API_URL / JEV_API_KEY`;
  }

  async decide(req: DecisionRequest): Promise<DecisionResult> {
    if (this.status !== "LIVE" || !this.url || !this.apiKey) {
      throw new DecisionError("NOT_CONFIGURED", "Jev не подключён: нет JEV_API_URL / JEV_API_KEY (доступа к API нет)");
    }
    assertValidRequest(req);
    const body = {
      model: this.model,
      state: req.state,
      questions: Object.fromEntries(Object.entries(req.questions).map(([k, q]) => [k, toJevQuestion(q)])),
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), env().LLM_TIMEOUT_MS);
    const started = performance.now();
    let res: Response;
    try {
      res = await fetch(this.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (e) {
      if (e instanceof Error && e.name === "AbortError") throw new DecisionError("TIMEOUT", "Jev не ответил вовремя");
      throw new DecisionError("PROVIDER_ERROR", `Jev: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 401 || res.status === 403) throw new DecisionError("NOT_CONFIGURED", "Jev: ключ API не принят");
    if (!res.ok) {
      const detail = res.status >= 400 && res.status < 500 ? await errorDetail(res) : "";
      throw new DecisionError("PROVIDER_ERROR", `Jev HTTP ${res.status}${detail ? `: ${detail}` : ""}`);
    }
    let json: { model?: unknown; answers?: Record<string, unknown>; usage?: Record<string, unknown> };
    try {
      json = await res.json();
    } catch {
      throw new DecisionError("INVALID_OUTPUT", "Jev вернул не JSON");
    }
    const latencyMs = Math.round(performance.now() - started);
    if (!json.answers || typeof json.answers !== "object") throw new DecisionError("INVALID_OUTPUT", "В ответе Jev нет answers");
    const raw = Object.fromEntries(
      Object.entries(req.questions)
        .filter(([k]) => k in json.answers!)
        .map(([k, q]) => [k, rawFromJevAnswer(q, json.answers![k])]),
    );
    const answers = toAnswers(req.questions, raw);
    const tok = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
    const inputTokens = tok(json.usage?.input_tokens);
    const outputTokens = tok(json.usage?.output_tokens);
    // Jev may resolve an alias (jev-latest) to a concrete model name: record what actually answered.
    const model = typeof json.model === "string" && json.model.length > 0 && json.model.length <= 100 ? json.model : this.model;
    return {
      answers,
      engine: { id: "jev", model, label: this.label },
      latencyMs,
      usage: { inputTokens, outputTokens },
      cost: { usd: inputTokens === null ? null : (inputTokens / 1_000_000) * JEV_PRICE_PER_M_INPUT_USD, basis: JEV_PRICE_BASIS },
    };
  }
}
