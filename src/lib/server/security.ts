import "server-only";
import crypto from "node:crypto";
import { env, sessionSecret } from "./env";

/* ------------------------------------------------------------------ */
/* Secret redaction                                                    */
/* ------------------------------------------------------------------ */

const SECRET_KEYS = /^(authorization|token|api[_-]?key|secret|password|mcp[_-]?token|llm[_-]?api[_-]?key|x-api-key)$/i;

/** Values that must never appear in logs, traces or responses. */
function knownSecrets(): string[] {
  const e = env();
  return [e.YOOKASSA_MCP_TOKEN, e.LLM_API_KEY, e.ENCRYPTION_KEY, e.SESSION_SECRET, e.MERCHANT_ACCESS_CODE].filter(
    (v): v is string => Boolean(v && v.length >= 6),
  );
}

export function redactString(input: string, extraSecrets: string[] = []): string {
  let out = input.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]");
  for (const secret of [...knownSecrets(), ...extraSecrets]) {
    if (secret && secret.length >= 6) out = out.split(secret).join("[REDACTED]");
  }
  return out;
}

export function redact<T>(value: T, extraSecrets: string[] = []): T {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactString(value, extraSecrets) as T;
  if (Array.isArray(value)) return value.map((v) => redact(v, extraSecrets)) as T;
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEYS.test(k) ? "[REDACTED]" : redact(v, extraSecrets);
    }
    return out as T;
  }
  return value;
}

/** Safe logger: everything goes through redaction. */
export const log = {
  info(msg: string, meta?: unknown) {
    console.log(`[promise-os] ${redactString(msg)}`, meta === undefined ? "" : JSON.stringify(redact(meta)));
  },
  warn(msg: string, meta?: unknown) {
    console.warn(`[promise-os] ${redactString(msg)}`, meta === undefined ? "" : JSON.stringify(redact(meta)));
  },
  error(msg: string, meta?: unknown) {
    console.error(`[promise-os] ${redactString(msg)}`, meta === undefined ? "" : JSON.stringify(redact(meta)));
  },
};

/* ------------------------------------------------------------------ */
/* Tenant secret encryption (AES-256-GCM)                              */
/* ------------------------------------------------------------------ */

function encryptionKey(): Buffer | null {
  const raw = env().ENCRYPTION_KEY;
  if (!raw) return null;
  // Accept 64-hex / base64 32-byte keys; otherwise derive with SHA-256 (documented in README).
  if (/^[0-9a-f]{64}$/i.test(raw)) return Buffer.from(raw, "hex");
  const b64 = Buffer.from(raw, "base64");
  if (b64.length === 32) return b64;
  return crypto.createHash("sha256").update(raw, "utf8").digest();
}

export function canEncryptSecrets(): boolean {
  return encryptionKey() !== null;
}

export function encryptSecret(plaintext: string): string {
  const key = encryptionKey();
  if (!key) throw new Error("ENCRYPTION_KEY не задан: хранение токенов магазинов отключено");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString("base64")}:${tag.toString("base64")}:${enc.toString("base64")}`;
}

export function decryptSecret(ref: string): string {
  const key = encryptionKey();
  if (!key) throw new Error("ENCRYPTION_KEY не задан");
  const [prefix, version, ivB64, tagB64, dataB64] = ref.split(":");
  if (prefix !== "enc" || version !== "v1") throw new Error("Неизвестный формат секрета");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, "base64")), decipher.final()]).toString("utf8");
}

/** Show only that a token exists, never its value. */
export function maskToken(token: string | null | undefined): string | null {
  if (!token) return null;
  return `••••${token.slice(-4)}`;
}

/* ------------------------------------------------------------------ */
/* Signed values for cookies                                           */
/* ------------------------------------------------------------------ */

export function sign(value: string): string {
  const mac = crypto.createHmac("sha256", sessionSecret()).update(value).digest("base64url");
  return `${value}.${mac}`;
}

export function verifySigned(signed: string | undefined | null): string | null {
  if (!signed) return null;
  const idx = signed.lastIndexOf(".");
  if (idx <= 0) return null;
  const value = signed.slice(0, idx);
  const expected = sign(value);
  const a = Buffer.from(expected);
  const b = Buffer.from(signed);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return value;
}

export function constantTimeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function hashTerms(terms: unknown): string {
  return crypto.createHash("sha256").update(stableStringify(terms)).digest("hex");
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`).join(",")}}`;
}
