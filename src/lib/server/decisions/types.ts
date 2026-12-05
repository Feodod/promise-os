/**
 * Decision engine contract, modelled on the Jev / TypeSafe AI "System One" interface:
 * typed questions (Choice / Noul / Score) about a text `state` → probability distributions + confidence.
 * The engine only returns probabilities; deterministic code (domain/sales-recovery.ts) decides actions.
 * Pure types — no server-only imports, so scripts (eval) can import them directly.
 */

export type ChoiceQuestion = { kind: "choice"; prompt: string; options: { id: string; description: string }[] };
/** "Noul": probability (0..1) that a statement is true. */
export type NoulQuestion = { kind: "noul"; statement: string };
export type ScoreQuestion = { kind: "score"; prompt: string; scale: { value: number; description: string }[] }; // e.g. 1..5
export type DecisionQuestion = ChoiceQuestion | NoulQuestion | ScoreQuestion;
export type DecisionRequest = { state: string; questions: Record<string, DecisionQuestion> };

export type ChoiceAnswer = { kind: "choice"; choice: string; probabilities: Record<string, number>; confidence: number };
export type NoulAnswer = { kind: "noul"; noul: number };
/** score = expected value of the scale under `probabilities` (keys are String(scale value)). */
export type ScoreAnswer = { kind: "score"; score: number; probabilities: Record<string, number>; confidence: number };
export type DecisionAnswer = ChoiceAnswer | NoulAnswer | ScoreAnswer;

export type EngineId = "llm" | "jev" | "mock";

export type DecisionResult = {
  answers: Record<string, DecisionAnswer>;
  engine: { id: EngineId; model: string; label: string };
  latencyMs: number;
  usage: { inputTokens: number | null; outputTokens: number | null };
  /** Honest basis text, e.g. "локальная модель: плата за API 0, GPU не учтён". */
  cost: { usd: number | null; basis: string };
};

export interface DecisionEngine {
  id: EngineId;
  model: string;
  /** Shown in UI. */
  label: string;
  status: "LIVE" | "NOT_CONFIGURED" | "MOCK";
  decide(req: DecisionRequest): Promise<DecisionResult>;
}

export type DecisionErrorCode = "NOT_CONFIGURED" | "INVALID_OUTPUT" | "PROVIDER_ERROR" | "TIMEOUT";

export class DecisionError extends Error {
  constructor(
    public readonly code: DecisionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "DecisionError";
  }
}
