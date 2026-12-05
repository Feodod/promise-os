import "server-only";
import { env } from "../env";
import { llm, mockProvider, openAiCompatibleProvider } from "../llm/provider";
import { JevDecisionEngine } from "./jev-engine";
import { llmCostBasis, LlmDecisionEngine } from "./llm-engine";
import { DecisionError, type DecisionEngine, type DecisionRequest, type DecisionResult, type EngineId } from "./types";

export * from "./types";
export { RECOVERY_QUESTIONS, toRecoveryDecisionInput } from "./recovery-questions";
export { JEV_LABEL_BASE, JEV_PRICE_PER_M_INPUT_USD } from "./jev-engine";

export type EngineOptions = { baseUrl?: string; model?: string; apiKey?: string; reasoningEffort?: string };

const MOCK_LABEL = "MOCK — детерминированная заглушка по ключевым словам, не модель";

/** Engine that cannot run; decide() always throws NOT_CONFIGURED (never calls anything). */
class UnavailableEngine implements DecisionEngine {
  status = "NOT_CONFIGURED" as const;
  constructor(
    public id: EngineId,
    public model: string,
    public label: string,
  ) {}
  async decide(req: DecisionRequest): Promise<DecisionResult> {
    void req;
    throw new DecisionError("NOT_CONFIGURED", this.label);
  }
}

function mockEngine(): DecisionEngine {
  const p = mockProvider();
  return new LlmDecisionEngine(p, "mock", MOCK_LABEL, "MOCK", llmCostBasis("mock", null));
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function llmEngine(opts: EngineOptions = {}): DecisionEngine {
  const e = env();
  if (opts.baseUrl || opts.model || opts.apiKey || opts.reasoningEffort !== undefined) {
    // Explicit endpoint (eval): OpenAI-compatible provider built directly. The env key is reused only for the
    // env endpoint itself, so it is never sent to another host.
    const baseUrl = opts.baseUrl ?? e.LLM_BASE_URL;
    const model = opts.model ?? e.LLM_MODEL;
    if (!baseUrl || !model) return new UnavailableEngine("llm", model ?? "—", "LLM не настроена: нужны baseUrl и model");
    const apiKey = opts.apiKey ?? (baseUrl === e.LLM_BASE_URL && e.LLM_API_KEY ? e.LLM_API_KEY : "no-key");
    const provider = openAiCompatibleProvider(baseUrl, apiKey, model, opts.reasoningEffort !== undefined ? { reasoningEffort: opts.reasoningEffort } : {});
    return new LlmDecisionEngine(provider, "llm", `LLM · ${hostOf(baseUrl)} · ${model}`, "LIVE", llmCostBasis("openai-compatible", baseUrl));
  }
  const status = llm();
  if (status.status === "MOCK") return mockEngine();
  if (status.status === "MISSING") return new UnavailableEngine("llm", "—", status.label);
  const p = status.provider;
  const label = `LLM · ${hostOf(e.LLM_BASE_URL ?? "")} · ${p.model}`;
  return new LlmDecisionEngine(p, "llm", label, "LIVE", llmCostBasis(p.id, e.LLM_BASE_URL ?? null));
}

/** Engine by id (eval compares engines/models). `mock` is the deterministic keyword stub. */
export function engineById(id: EngineId, opts: EngineOptions = {}): DecisionEngine {
  if (id === "mock") return mockEngine();
  if (id === "jev") return new JevDecisionEngine({ baseUrl: opts.baseUrl, apiKey: opts.apiKey, model: opts.model });
  return llmEngine(opts);
}

/**
 * The configured engine: DECISION_ENGINE=auto (default) | jev | llm.
 * - auto: Jev (best accuracy and ~0.2 s per decision in docs/EVAL_RECOVERY.md) when JEV_API_URL and JEV_API_KEY
 *   are set, otherwise the LLM engine. Every decision records which engine actually answered.
 * - jev: Jev only; without a key → status NOT_CONFIGURED, decide() throws (no silent substitution).
 * - llm: the LLM engine; with LLM_PROVIDER=mock it is the MOCK engine (id "mock", labelled so).
 */
export function decisionEngine(): DecisionEngine {
  const mode = env().DECISION_ENGINE;
  if (mode === "auto") {
    const jev = engineById("jev");
    return jev.status === "LIVE" ? jev : engineById("llm");
  }
  return engineById(mode);
}
