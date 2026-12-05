import { describe, expect, it } from "vitest";
import {
  canEncryptSecrets,
  constantTimeEqual,
  decryptSecret,
  encryptSecret,
  hashTerms,
  maskToken,
  redact,
  redactString,
  sign,
  stableStringify,
  verifySigned,
} from "@/lib/server/security";

const TOKEN = process.env.YOOKASSA_MCP_TOKEN!; // "test-token" from tests/setup.ts

describe("security: redaction", () => {
  it("masks Bearer tokens of any shape", () => {
    expect(redactString("Authorization: Bearer abc.DEF-123_~+/=")).toBe("Authorization: Bearer [REDACTED]");
    expect(redactString("bearer   xyz")).toBe("Bearer [REDACTED]");
    expect(redactString("no secrets here")).toBe("no secrets here");
  });

  it("the env MCP token never survives redaction", () => {
    const out = redactString(`token=${TOKEN}; again ${TOKEN}!`);
    expect(out).not.toContain(TOKEN);
    expect(out).toBe("token=[REDACTED]; again [REDACTED]!");
    // Other env secrets as well.
    expect(redactString(`s=${process.env.SESSION_SECRET} k=${process.env.ENCRYPTION_KEY}`)).not.toMatch(/test-session-secret|0f1e2d3c/);
  });

  it("extra secrets are redacted; secrets shorter than 6 chars are ignored", () => {
    expect(redactString("tenant-token-xyz", ["tenant-token-xyz"])).toBe("[REDACTED]");
    expect(redactString("abc", ["abc"])).toBe("abc");
  });

  it("redacts secret-looking keys and nested strings in objects", () => {
    const input = {
      Authorization: "Bearer zzz",
      token: "whatever",
      api_key: "k",
      "x-api-key": "k2",
      password: "p",
      nested: { list: [`Bearer ${TOKEN}`, { mcp_token: TOKEN }], note: `see ${TOKEN}` },
      amount: { value: "3500.00", currency: "RUB" },
      n: 5,
      nil: null,
    };
    const out = redact(input);
    expect(out.Authorization).toBe("[REDACTED]");
    expect(out.token).toBe("[REDACTED]");
    expect(out.api_key).toBe("[REDACTED]");
    expect(out["x-api-key"]).toBe("[REDACTED]");
    expect(out.password).toBe("[REDACTED]");
    expect(out.nested.list[0]).toBe("Bearer [REDACTED]");
    expect((out.nested.list[1] as { mcp_token: string }).mcp_token).toBe("[REDACTED]");
    expect(out.nested.note).toBe("see [REDACTED]");
    expect(out.amount).toEqual({ value: "3500.00", currency: "RUB" });
    expect(out.n).toBe(5);
    expect(out.nil).toBeNull();
    expect(JSON.stringify(out)).not.toContain(TOKEN);
    // Input is not mutated.
    expect(input.token).toBe("whatever");
  });

  it("maskToken shows only the last 4 chars", () => {
    expect(maskToken("live_abcdef1234")).toBe("••••1234");
    expect(maskToken("")).toBeNull();
    expect(maskToken(null)).toBeNull();
  });
});

describe("security: tenant secret encryption (AES-256-GCM)", () => {
  it("roundtrips and uses a random IV", () => {
    expect(canEncryptSecrets()).toBe(true);
    const a = encryptSecret("секретный токен магазина");
    const b = encryptSecret("секретный токен магазина");
    expect(a).toMatch(/^enc:v1:[^:]+:[^:]+:[^:]+$/);
    expect(a).not.toBe(b);
    expect(a).not.toContain("токен");
    expect(decryptSecret(a)).toBe("секретный токен магазина");
    expect(decryptSecret(b)).toBe("секретный токен магазина");
  });

  it("detects tampering with ciphertext or auth tag", () => {
    const ref = encryptSecret("tenant-token-123456");
    const [p, v, iv, tag, data] = ref.split(":");
    const flip = (b64: string) => {
      const buf = Buffer.from(b64, "base64");
      buf[0] ^= 0x01;
      return buf.toString("base64");
    };
    expect(() => decryptSecret([p, v, iv, tag, flip(data)].join(":"))).toThrow();
    expect(() => decryptSecret([p, v, iv, flip(tag), data].join(":"))).toThrow();
    expect(() => decryptSecret([p, v, flip(iv), tag, data].join(":"))).toThrow();
  });

  it("rejects unknown formats", () => {
    expect(() => decryptSecret("env:YOOKASSA_MCP_TOKEN")).toThrow();
    expect(() => decryptSecret("enc:v2:a:b:c")).toThrow();
  });
});

describe("security: signed values", () => {
  it("sign / verifySigned roundtrip", () => {
    expect(verifySigned(sign("florist-demo"))).toBe("florist-demo");
    expect(verifySigned(sign("staff:1700000000000"))).toBe("staff:1700000000000");
    expect(verifySigned(sign("a.b.c"))).toBe("a.b.c");
  });

  it("rejects tampered, foreign or empty values", () => {
    const s = sign("florist-demo");
    expect(verifySigned(s.replace("florist", "bakery"))).toBeNull();
    expect(verifySigned(`${s}x`)).toBeNull();
    expect(verifySigned(s.slice(0, -1))).toBeNull();
    expect(verifySigned("bakery-demo.AAAA")).toBeNull();
    expect(verifySigned("nodot")).toBeNull();
    expect(verifySigned(".onlymac")).toBeNull();
    expect(verifySigned("")).toBeNull();
    expect(verifySigned(null)).toBeNull();
    expect(verifySigned(undefined)).toBeNull();
  });

  it("constantTimeEqual", () => {
    expect(constantTimeEqual("abc", "abc")).toBe(true);
    expect(constantTimeEqual("abc", "abd")).toBe(false);
    expect(constantTimeEqual("abc", "abcd")).toBe(false);
  });
});

describe("security: terms hashing", () => {
  it("stableStringify / hashTerms are independent of key order", () => {
    const a = { b: 1, a: [{ y: 2, x: 1 }], c: null };
    const b = { c: null, a: [{ x: 1, y: 2 }], b: 1 };
    expect(stableStringify(a)).toBe(stableStringify(b));
    expect(hashTerms(a)).toBe(hashTerms(b));
    expect(hashTerms(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashTerms({ ...a, b: 2 })).not.toBe(hashTerms(a));
  });
});
