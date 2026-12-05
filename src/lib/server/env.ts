import "server-only";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { z } from "zod";

/**
 * Server-side environment. Never import this module from client components:
 * it holds the YooKassa MCP token and LLM keys.
 */
const EnvSchema = z.object({
  APP_BASE_URL: z.string().default("http://localhost:3000"),
  APP_MODE: z.enum(["demo", "production"]).default("demo"),
  DEMO_TENANT_ID: z.string().default("florist-demo"),
  DB_PATH: z.string().optional(),
  SESSION_SECRET: z.string().optional(),
  MERCHANT_ACCESS_CODE: z.string().optional(),
  /** Reverse proxies in front of the app that append to X-Forwarded-For (login rate limit); 0 = do not trust the header. */
  TRUSTED_PROXY_HOPS: z.coerce.number().int().min(0).default(0),

  LLM_PROVIDER: z.enum(["openai-compatible", "mock", ""]).default(""),
  LLM_API_KEY: z.string().optional(),
  LLM_BASE_URL: z.string().optional(),
  LLM_MODEL: z.string().optional(),
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(60000),
  /** openai-compatible only: sent as `reasoning_effort` (e.g. "none" turns off thinking in Ollama). */
  LLM_REASONING_EFFORT: z.enum(["none", "low", "medium", "high"]).optional(),

  /** Sales Recovery decision engine: "auto" = Jev when its key is set, else the LLM; "jev" = Jev only; "llm" = the LLM above. */
  DECISION_ENGINE: z.enum(["auto", "llm", "jev"]).default("auto"),
  /** Jev (TypeSafe AI) decision API — POST /v1/systemone per docs.typesafe.ai, verified live. Not called without a key. */
  JEV_API_URL: z.string().optional(),
  JEV_API_KEY: z.string().optional(),
  JEV_MODEL: z.string().default("jev-latest"),

  YOOKASSA_MCP_URL: z.string().url().default("https://mcp.yookassa.ru/hackathon"),
  YOOKASSA_MCP_TOKEN: z.string().optional(),
  YOOKASSA_GATEWAY_ID: z.string().optional(),
  /** Minimum age of a lost create_payment/create_refund before staff may confirm "not created": YooKassa may still be processing it. */
  RECONCILE_SETTLE_MS: z.coerce.number().int().min(0).default(120000),
  MCP_CALL_TIMEOUT_MS: z.coerce.number().int().positive().default(20000),

  ENCRYPTION_KEY: z.string().optional(),
});

export type ServerEnv = z.infer<typeof EnvSchema>;

let cached: ServerEnv | null = null;

function emptyToUndefined(v: string | undefined) {
  return v === undefined || v.trim() === "" ? undefined : v.trim();
}

export function env(): ServerEnv {
  if (cached) return cached;
  const raw: Record<string, string | undefined> = {};
  for (const key of Object.keys(EnvSchema.shape)) {
    raw[key] = emptyToUndefined(process.env[key]);
  }
  if (raw.LLM_PROVIDER === undefined) raw.LLM_PROVIDER = "";
  cached = EnvSchema.parse(raw);
  return cached;
}

/** Test hook: reset parsed env after mutating process.env. */
export function resetEnvCache() {
  cached = null;
  secretCache = null;
}

export function dataDir(): string {
  const dir = path.join(process.cwd(), ".data");
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

let secretCache: Buffer | null = null;

/**
 * HMAC secret for signed cookies. Uses SESSION_SECRET when provided; otherwise
 * generates a random one and stores it in .data/ (gitignored) so sessions survive restarts.
 */
export function sessionSecret(): Buffer {
  if (secretCache) return secretCache;
  const fromEnv = env().SESSION_SECRET;
  if (fromEnv) {
    secretCache = Buffer.from(fromEnv, "utf8");
    return secretCache;
  }
  const file = path.join(dataDir(), "session-secret");
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, crypto.randomBytes(32).toString("hex"), { mode: 0o600 });
  }
  secretCache = Buffer.from(fs.readFileSync(file, "utf8").trim(), "utf8");
  return secretCache;
}
