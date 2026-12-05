import { DecisionError, type ChoiceAnswer, type ChoiceQuestion, type DecisionQuestion, type DecisionRequest, type NoulAnswer, type ScoreAnswer, type ScoreQuestion } from "./types";

/**
 * Turning raw engine output into answers is done in code, identically for every engine:
 *  - probabilities are normalized to sum to 1 (negative / non-finite / all-zero → INVALID_OUTPUT);
 *  - confidence = the maximum probability of the normalized distribution (simple and interpretable:
 *    "how much mass the chosen option has"; comparable with policy.minConfidence);
 *  - choice = argmax (ties → first option in the question's order);
 *  - score = expected value Σ value·p.
 * Engine-reported confidences are ignored so all engines are compared on the same definition.
 */

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const OPTION_RE = /^[A-Za-z0-9_.-]{1,64}$/;

/** Programmer-error checks on a request (bad ids would break the JSON schema / prompt format). */
export function assertValidRequest(req: DecisionRequest): void {
  if (typeof req.state !== "string") throw new TypeError("DecisionRequest.state must be a string");
  const keys = Object.keys(req.questions);
  if (keys.length === 0) throw new TypeError("DecisionRequest.questions is empty");
  for (const key of keys) {
    if (!KEY_RE.test(key)) throw new TypeError(`Invalid question key: ${key}`);
    const q = req.questions[key];
    if (q.kind === "choice") {
      if (q.options.length < 2) throw new TypeError(`Choice ${key}: at least 2 options required`);
      const ids = q.options.map((o) => o.id);
      if (new Set(ids).size !== ids.length || !ids.every((id) => OPTION_RE.test(id))) throw new TypeError(`Choice ${key}: invalid option ids`);
    } else if (q.kind === "score") {
      if (q.scale.length < 2) throw new TypeError(`Score ${key}: at least 2 scale points required`);
      const values = q.scale.map((s) => s.value);
      if (!values.every(Number.isFinite) || new Set(values).size !== values.length) throw new TypeError(`Score ${key}: invalid scale values`);
    } else if (q.kind !== "noul") {
      throw new TypeError(`Unknown question kind for ${key}`);
    }
  }
}

/** Normalize a distribution over `ids`. Missing ids count as 0. Returns null if unusable. */
export function normalizeDistribution(raw: unknown, ids: string[]): Record<string, number> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const values: number[] = [];
  for (const id of ids) {
    const v = obj[id] ?? 0;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return null;
    values.push(v);
  }
  const sum = values.reduce((a, b) => a + b, 0);
  if (!(sum > 0)) return null;
  return Object.fromEntries(ids.map((id, i) => [id, values[i] / sum]));
}

function argmax(dist: Record<string, number>, ids: string[]): { id: string; p: number } {
  let best = ids[0];
  for (const id of ids) if (dist[id] > dist[best]) best = id;
  return { id: best, p: dist[best] };
}

export function choiceAnswer(q: ChoiceQuestion, raw: unknown, key: string): ChoiceAnswer {
  const ids = q.options.map((o) => o.id);
  const probabilities = normalizeDistribution(raw, ids);
  if (!probabilities) throw new DecisionError("INVALID_OUTPUT", `Вопрос ${key}: некорректное распределение вероятностей`);
  const best = argmax(probabilities, ids);
  return { kind: "choice", choice: best.id, probabilities, confidence: best.p };
}

export function noulAnswer(raw: unknown, key: string): NoulAnswer {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > 1) {
    throw new DecisionError("INVALID_OUTPUT", `Вопрос ${key}: вероятность должна быть числом 0..1`);
  }
  return { kind: "noul", noul: raw };
}

export function scoreAnswer(q: ScoreQuestion, raw: unknown, key: string): ScoreAnswer {
  const ids = q.scale.map((s) => String(s.value));
  const probabilities = normalizeDistribution(raw, ids);
  if (!probabilities) throw new DecisionError("INVALID_OUTPUT", `Вопрос ${key}: некорректное распределение по шкале`);
  const score = q.scale.reduce((acc, s) => acc + s.value * probabilities[String(s.value)], 0);
  const best = argmax(probabilities, ids);
  return { kind: "score", score, probabilities, confidence: best.p };
}

/** Convert raw per-question output ({key: distribution | number}) into typed answers. */
export function toAnswers(questions: Record<string, DecisionQuestion>, raw: Record<string, unknown>) {
  const answers: Record<string, ChoiceAnswer | NoulAnswer | ScoreAnswer> = {};
  for (const [key, q] of Object.entries(questions)) {
    if (!(key in raw)) throw new DecisionError("INVALID_OUTPUT", `Нет ответа на вопрос ${key}`);
    answers[key] = q.kind === "choice" ? choiceAnswer(q, raw[key], key) : q.kind === "score" ? scoreAnswer(q, raw[key], key) : noulAnswer(raw[key], key);
  }
  return answers;
}
