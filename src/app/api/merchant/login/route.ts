import { z } from "zod";
import { handle, ok, readJson, ApiError, grantStaff, staffAccessConfigured } from "@/lib/server/context";
import { env } from "@/lib/server/env";
import { constantTimeEqual } from "@/lib/server/security";

const Body = z.strictObject({ code: z.string().max(200) });

/**
 * Brute-force limit for MERCHANT_ACCESS_CODE.
 *
 * Per-client limit: keyed on a trusted client address. X-Forwarded-For is client-controlled, so it is
 * trusted only when TRUSTED_PROXY_HOPS (number of reverse proxies in front of the app that append to it)
 * is set; then the address our nearest proxies saw is taken from the right. Without it every client shares
 * one bucket ("shared"): rotating a spoofed header must not reset the counter.
 *
 * Global backstop: a much higher ceiling across all clients, so a botnet cannot guess in parallel while
 * one anonymous client still cannot lock staff behind a trusted proxy out.
 *
 * Check-and-record is synchronous (no await in between), so concurrent requests cannot all pass the check.
 * Only failures that passed the check are stored, so the log never holds more than GLOBAL_MAX entries.
 */
const PER_CLIENT_MAX = 10;
const GLOBAL_MAX = 100;
const WINDOW_MS = 60_000;
let failures: { key: string; at: number }[] = [];

function clientKey(request: Request): string {
  const hops = env().TRUSTED_PROXY_HOPS;
  if (hops === 0) return "shared";
  const chain = (request.headers.get("x-forwarded-for") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  // With N trusted proxies the N-th entry from the right was written by our outermost proxy.
  // A shorter chain did not pass through all of them: treat it as untrusted.
  return chain.length >= hops ? `ip:${chain[chain.length - hops]}` : "shared";
}

/** Throws 429 or records nothing; call synchronously right before comparing the code. */
function assertNotLimited(key: string, now: number) {
  failures = failures.filter((f) => now - f.at < WINDOW_MS);
  const own = failures.reduce((n, f) => (f.key === key ? n + 1 : n), 0);
  if (own >= PER_CLIENT_MAX || failures.length >= GLOBAL_MAX) {
    throw new ApiError(429, "RATE_LIMITED", "Слишком много неверных попыток входа, подождите минуту");
  }
}

export async function POST(request: Request) {
  return handle(async () => {
    const { code } = Body.parse(await readJson(request));
    if (!staffAccessConfigured()) {
      if (env().APP_MODE !== "demo") throw new ApiError(403, "NOT_CONFIGURED", "MERCHANT_ACCESS_CODE не задан");
      await grantStaff();
      return ok({ ok: true, demoOpenAccess: true });
    }
    // From here to failures.push there is no await: check and record happen atomically.
    const key = clientKey(request);
    const now = Date.now();
    assertNotLimited(key, now);
    if (!constantTimeEqual(code, env().MERCHANT_ACCESS_CODE!)) {
      failures.push({ key, at: now });
      throw new ApiError(401, "BAD_CODE", "Неверный код доступа");
    }
    await grantStaff();
    return ok({ ok: true });
  });
}
