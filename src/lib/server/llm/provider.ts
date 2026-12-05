import "server-only";
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { env } from "../env";
import { mockStructured } from "./mock";

export type LlmMessage = { role: "user" | "assistant"; content: string };

export type StructuredRequest<T> = {
  system: string;
  messages: LlmMessage[];
  schema: z.ZodType<T>;
  schemaName: string;
  /** Lets the deterministic MOCK provider know which task it is solving. */
  task: "intent" | "ranking" | "recovery" | "sales_decision";
  maxTokens?: number;
};

/** Token usage reported by the provider; null when the provider does not report it. */
export type LlmUsage = { inputTokens: number | null; outputTokens: number | null };

export interface LlmProvider {
  id: "anthropic" | "openai-compatible" | "mock";
  model: string;
  structured<T>(req: StructuredRequest<T>): Promise<T>;
  /** Same as structured(), plus token usage (optional so that test fakes need not implement it). */
  structuredWithUsage?<T>(req: StructuredRequest<T>): Promise<{ data: T; usage: LlmUsage }>;
}

const NO_USAGE: LlmUsage = { inputTokens: null, outputTokens: null };

function tokenCount(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

export type LlmStatus =
  | { status: "LIVE"; provider: LlmProvider; label: string }
  | { status: "MOCK"; provider: LlmProvider; label: string }
  | { status: "MISSING"; provider: null; label: string };

export class LlmError extends Error {
  constructor(
    public readonly code: "REFUSAL" | "INVALID_OUTPUT" | "PROVIDER_ERROR" | "TIMEOUT" | "NOT_CONFIGURED",
    message: string,
  ) {
    super(message);
  }
}

const DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-5";
// Models that accept the server-side refusal fallback beta.
const FALLBACK_CAPABLE = new Set(["claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5", "claude-fable-5-2", "claude-fable-5-1"]);

class AnthropicProvider implements LlmProvider {
  id = "anthropic" as const;
  private client: Anthropic;
  constructor(public model: string) {
    const e = env();
    this.client = new Anthropic({
      // Explicit key if given; otherwise the SDK resolves ANTHROPIC_API_KEY or an `ant auth login` profile.
      ...(e.LLM_API_KEY ? { apiKey: e.LLM_API_KEY } : {}),
      baseURL: e.LLM_BASE_URL ?? "https://api.anthropic.com",
      timeout: e.LLM_TIMEOUT_MS,
      maxRetries: 1,
    });
  }

  async structured<T>(req: StructuredRequest<T>): Promise<T> {
    return (await this.structuredWithUsage(req)).data;
  }

  async structuredWithUsage<T>(req: StructuredRequest<T>): Promise<{ data: T; usage: LlmUsage }> {
    try {
      const useFallbacks = FALLBACK_CAPABLE.has(this.model);
      // The SDK parses every text block with format.parse and throws on refusal text or output cut off by
      // max_tokens before stop_reason can be inspected. Make parsing lenient (null on failure) so the
      // stop_reason checks below run first; the result is still Zod-validated afterwards.
      const format = betaZodOutputFormat(req.schema as z.ZodType);
      const lenientFormat: typeof format = {
        ...format,
        parse: (content: string) => {
          try {
            return format.parse(content);
          } catch {
            return null;
          }
        },
      };
      const response = await this.client.beta.messages.parse({
        model: this.model,
        max_tokens: req.maxTokens ?? 16000,
        system: req.system,
        messages: req.messages,
        // Low effort: short extraction/ranking tasks in an interactive storefront.
        output_config: { format: lenientFormat, effort: "low" },
        ...(useFallbacks ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
      });
      if (response.stop_reason === "refusal") {
        throw new LlmError("REFUSAL", "Модель отказалась обработать запрос");
      }
      if (response.stop_reason === "max_tokens") {
        throw new LlmError("INVALID_OUTPUT", "Ответ модели обрезан по max_tokens");
      }
      if (response.parsed_output === null || response.parsed_output === undefined) {
        throw new LlmError("INVALID_OUTPUT", "Ответ модели не является JSON по заданной схеме");
      }
      const parsed = req.schema.safeParse(response.parsed_output);
      if (!parsed.success) throw new LlmError("INVALID_OUTPUT", "Ответ модели не прошёл Zod-валидацию");
      const u = response.usage as { input_tokens?: unknown; output_tokens?: unknown } | undefined;
      return { data: parsed.data, usage: { inputTokens: tokenCount(u?.input_tokens), outputTokens: tokenCount(u?.output_tokens) } };
    } catch (e) {
      if (e instanceof LlmError) throw e;
      // Safety net if the SDK still throws its own structured-output parse error (no stop_reason available then).
      if (e instanceof Anthropic.AnthropicError && !(e instanceof Anthropic.APIError) && /Failed to parse structured output/i.test(e.message)) {
        throw new LlmError("INVALID_OUTPUT", "Ответ модели не разобран по схеме (возможен отказ модели или обрезка по max_tokens)");
      }
      if (e instanceof Anthropic.APIConnectionTimeoutError) throw new LlmError("TIMEOUT", "LLM не ответила вовремя");
      if (e instanceof Anthropic.AuthenticationError) throw new LlmError("NOT_CONFIGURED", "LLM: неверный ключ API");
      if (e instanceof Anthropic.RateLimitError) throw new LlmError("PROVIDER_ERROR", "LLM: превышен лимит запросов");
      if (e instanceof Anthropic.APIError) throw new LlmError("PROVIDER_ERROR", `LLM API ${e.status ?? ""}: ${e.message}`);
      throw new LlmError("PROVIDER_ERROR", e instanceof Error ? e.message : String(e));
    }
  }
}

/**
 * Generic OpenAI-compatible chat completions endpoint (e.g. a provider available to the team in RU).
 * Tries JSON-schema mode first, then falls back to JSON-object mode; output is always Zod-validated.
 */
class OpenAiCompatibleProvider implements LlmProvider {
  id = "openai-compatible" as const;
  constructor(
    public model: string,
    private baseUrl: string,
    private apiKey: string,
    /** Overrides for eval runs against another model/endpoint; default to LLM_REASONING_EFFORT / LLM_TIMEOUT_MS. */
    private opts: OpenAiCompatibleOptions = {},
  ) {}

  private async post(body: Record<string, unknown>) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.opts.timeoutMs ?? env().LLM_TIMEOUT_MS);
    try {
      return await fetch(`${this.baseUrl.replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (e) {
      if (e instanceof Error && e.name === "AbortError") throw new LlmError("TIMEOUT", "LLM не ответила вовремя");
      throw new LlmError("PROVIDER_ERROR", e instanceof Error ? e.message : String(e));
    } finally {
      clearTimeout(timer);
    }
  }

  async structured<T>(req: StructuredRequest<T>): Promise<T> {
    return (await this.structuredWithUsage(req)).data;
  }

  async structuredWithUsage<T>(req: StructuredRequest<T>): Promise<{ data: T; usage: LlmUsage }> {
    const jsonSchema = z.toJSONSchema(req.schema as z.ZodType, { target: "draft-7" });
    const messages = [
      {
        role: "system",
        content: `${req.system}\n\nОтвечай ТОЛЬКО JSON-объектом, соответствующим схеме ${req.schemaName}:\n${JSON.stringify(jsonSchema)}`,
      },
      ...req.messages,
    ];
    const effort = this.opts.reasoningEffort !== undefined ? this.opts.reasoningEffort : env().LLM_REASONING_EFFORT;
    const base = { model: this.model, messages, ...(effort ? { reasoning_effort: effort } : {}) };
    let res = await this.post({
      ...base,
      response_format: { type: "json_schema", json_schema: { name: req.schemaName, schema: jsonSchema, strict: true } },
    });
    if (res.status === 400 || res.status === 422) {
      res = await this.post({ ...base, response_format: { type: "json_object" } });
    }
    if (res.status === 401 || res.status === 403) throw new LlmError("NOT_CONFIGURED", "LLM: неверный ключ API");
    if (!res.ok) throw new LlmError("PROVIDER_ERROR", `LLM HTTP ${res.status}`);
    let body: {
      choices?: { message?: { content?: string; refusal?: string | null } }[];
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
    };
    try {
      body = await res.json();
    } catch {
      throw new LlmError("PROVIDER_ERROR", "LLM вернула не-JSON ответ");
    }
    const msg = body.choices?.[0]?.message;
    if (msg?.refusal) throw new LlmError("REFUSAL", "Модель отказалась обработать запрос");
    const text = (msg?.content ?? "").trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new LlmError("INVALID_OUTPUT", "Ответ модели — не JSON");
    }
    const parsed = req.schema.safeParse(raw);
    if (!parsed.success) throw new LlmError("INVALID_OUTPUT", "Ответ модели не прошёл Zod-валидацию");
    return {
      data: parsed.data,
      usage: { inputTokens: tokenCount(body.usage?.prompt_tokens), outputTokens: tokenCount(body.usage?.completion_tokens) },
    };
  }
}

class MockProvider implements LlmProvider {
  id = "mock" as const;
  model = "deterministic-mock (NOT AN LLM)";
  async structured<T>(req: StructuredRequest<T>): Promise<T> {
    const raw = mockStructured(req.task, req.system, req.messages);
    const parsed = req.schema.safeParse(raw);
    if (!parsed.success) throw new LlmError("INVALID_OUTPUT", "MOCK вернул невалидный объект");
    return parsed.data;
  }
  async structuredWithUsage<T>(req: StructuredRequest<T>): Promise<{ data: T; usage: LlmUsage }> {
    return { data: await this.structured(req), usage: NO_USAGE };
  }
}

export type OpenAiCompatibleOptions = {
  /** Sent as `reasoning_effort`; null = do not send it. undefined = LLM_REASONING_EFFORT. */
  reasoningEffort?: string | null;
  timeoutMs?: number;
};

/**
 * Build an OpenAI-compatible provider directly (eval: compare models/endpoints without touching .env).
 * The caller decides the key; it is never taken from env here, so it cannot leak to another host.
 */
export function openAiCompatibleProvider(baseUrl: string, apiKey: string, model: string, opts: OpenAiCompatibleOptions = {}): LlmProvider {
  return new OpenAiCompatibleProvider(model, baseUrl, apiKey, opts);
}

/** The deterministic MOCK provider (tests / offline rehearsal; labelled MOCK everywhere). */
export function mockProvider(): LlmProvider {
  return new MockProvider();
}

export function llm(): LlmStatus {
  const e = env();
  switch (e.LLM_PROVIDER) {
    case "anthropic": {
      const model = e.LLM_MODEL ?? DEFAULT_ANTHROPIC_MODEL;
      return { status: "LIVE", provider: new AnthropicProvider(model), label: `LIVE LLM · Anthropic · ${model}` };
    }
    case "openai-compatible": {
      if (!e.LLM_BASE_URL || !e.LLM_API_KEY || !e.LLM_MODEL) {
        return { status: "MISSING", provider: null, label: "LLM MISSING: для openai-compatible нужны LLM_BASE_URL, LLM_API_KEY, LLM_MODEL" };
      }
      return {
        status: "LIVE",
        provider: new OpenAiCompatibleProvider(e.LLM_MODEL, e.LLM_BASE_URL, e.LLM_API_KEY),
        label: `LIVE LLM · ${new URL(e.LLM_BASE_URL).host} · ${e.LLM_MODEL}`,
      };
    }
    case "mock":
      return { status: "MOCK", provider: new MockProvider(), label: "MOCK LLM — детерминированная заглушка для тестов, не языковая модель" };
    default:
      return { status: "MISSING", provider: null, label: "LLM MISSING — задайте LLM_PROVIDER в .env" };
  }
}
