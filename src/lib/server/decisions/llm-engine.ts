import "server-only";
import { LlmError, type LlmProvider, type LlmUsage } from "../llm/provider";
import { assertValidRequest, toAnswers } from "./distribution";
import { buildDecisionPrompt, decisionOutputSchema, DECISION_SYSTEM_PROMPT } from "./prompt";
import { DecisionError, type DecisionEngine, type DecisionRequest, type DecisionResult, type EngineId } from "./types";

/**
 * Decision engine backed by an ordinary LLM (the working engine): one structured call answers all
 * questions; probabilities are normalized and confidence computed in code (see distribution.ts).
 */

export type CostBasis = { usd: number | null; basis: string };

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1", "0.0.0.0"]);

/** Honest cost basis by endpoint: we only claim 0 for a local model; unknown cloud prices stay null. */
export function llmCostBasis(providerId: LlmProvider["id"], baseUrl: string | null): CostBasis {
  if (providerId === "mock") return { usd: 0, basis: "MOCK: не модель, затрат нет" };
  if (providerId === "openai-compatible" && baseUrl) {
    let host = "";
    try {
      host = new URL(baseUrl).hostname;
    } catch {
      /* ignore */
    }
    if (LOCAL_HOSTS.has(host)) return { usd: 0, basis: "локальная модель: плата за API 0, электроэнергия и GPU не учтены" };
    return { usd: null, basis: "тариф провайдера не задан в приложении — стоимость не считается, см. токены" };
  }
  return { usd: null, basis: "тариф Anthropic не зашит в приложение — стоимость не считается, см. токены" };
}

function mapLlmError(e: unknown): DecisionError {
  if (e instanceof DecisionError) return e;
  if (e instanceof LlmError) {
    switch (e.code) {
      case "TIMEOUT":
        return new DecisionError("TIMEOUT", e.message);
      case "NOT_CONFIGURED":
        return new DecisionError("NOT_CONFIGURED", e.message);
      case "INVALID_OUTPUT":
      case "REFUSAL":
        return new DecisionError("INVALID_OUTPUT", e.message);
      default:
        return new DecisionError("PROVIDER_ERROR", e.message);
    }
  }
  return new DecisionError("PROVIDER_ERROR", e instanceof Error ? e.message : String(e));
}

export class LlmDecisionEngine implements DecisionEngine {
  constructor(
    private provider: LlmProvider,
    public readonly id: EngineId,
    public readonly label: string,
    public readonly status: "LIVE" | "MOCK",
    private cost: CostBasis,
  ) {}

  get model() {
    return this.provider.model;
  }

  async decide(req: DecisionRequest): Promise<DecisionResult> {
    assertValidRequest(req);
    const schema = decisionOutputSchema(req.questions);
    const structuredReq = {
      system: DECISION_SYSTEM_PROMPT,
      messages: [{ role: "user" as const, content: buildDecisionPrompt(req) }],
      schema,
      schemaName: "DecisionAnswers",
      task: "sales_decision" as const,
      maxTokens: 2000,
    };
    const started = performance.now();
    let raw: Record<string, unknown>;
    let usage: LlmUsage = { inputTokens: null, outputTokens: null };
    try {
      if (this.provider.structuredWithUsage) {
        const r = await this.provider.structuredWithUsage(structuredReq);
        raw = r.data as Record<string, unknown>;
        usage = r.usage;
      } else {
        raw = (await this.provider.structured(structuredReq)) as Record<string, unknown>;
      }
    } catch (e) {
      throw mapLlmError(e);
    }
    const latencyMs = Math.round(performance.now() - started);
    const answers = toAnswers(req.questions, raw);
    return {
      answers,
      engine: { id: this.id, model: this.model, label: this.label },
      latencyMs,
      usage,
      cost: this.cost,
    };
  }
}
