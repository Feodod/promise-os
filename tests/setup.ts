import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { afterAll } from "vitest";

/**
 * Runs before every test file, before any app module is imported.
 * Every file gets its own fresh SQLite database in the OS temp dir.
 */
const dbPath = path.join(os.tmpdir(), `promise-os-test-${process.pid}-${crypto.randomBytes(6).toString("hex")}.db`);

process.env.APP_MODE = "demo";
process.env.LLM_PROVIDER = "mock";
process.env.DB_PATH = dbPath;
process.env.SESSION_SECRET = "test-session-secret-0123456789";
// 64 hex chars = 32-byte AES-256 key (see src/lib/server/security.ts encryptionKey()).
process.env.ENCRYPTION_KEY = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";
process.env.YOOKASSA_MCP_TOKEN = "test-token";
process.env.YOOKASSA_MCP_URL = "http://mcp.test/hackathon";
process.env.DEMO_TENANT_ID = "florist-demo";
process.env.MCP_CALL_TIMEOUT_MS = "5000";
// The "lost response must settle" wait is covered by its own test; elsewhere staff may resolve at once.
process.env.RECONCILE_SETTLE_MS = "0";
delete process.env.MERCHANT_ACCESS_CODE;
delete process.env.LLM_API_KEY;
delete process.env.YOOKASSA_GATEWAY_ID;

// A previous file in a reused worker could have left a connection on globalThis.
const g = globalThis as typeof globalThis & { __promiseOsDb?: { close(): void } };
try {
  g.__promiseOsDb?.close();
} catch {
  /* ignore */
}
g.__promiseOsDb = undefined;

afterAll(() => {
  try {
    g.__promiseOsDb?.close();
  } catch {
    /* ignore */
  }
  g.__promiseOsDb = undefined;
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fs.rmSync(dbPath + suffix, { force: true });
    } catch {
      /* ignore */
    }
  }
});
