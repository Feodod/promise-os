import { z } from "zod";
import { handle, ok, readJson, ApiError, grantStaff, staffAccessConfigured } from "@/lib/server/context";
import { env } from "@/lib/server/env";
import { constantTimeEqual } from "@/lib/server/security";

const Body = z.strictObject({ code: z.string().max(200) });
const attempts = new Map<string, { count: number; until: number }>();

export async function POST(request: Request) {
  return handle(async () => {
    const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "local";
    const a = attempts.get(ip);
    if (a && a.count >= 5 && a.until > Date.now()) throw new ApiError(429, "RATE_LIMITED", "Слишком много попыток, подождите минуту");
    const { code } = Body.parse(await readJson(request));
    if (!staffAccessConfigured()) {
      if (env().APP_MODE !== "demo") throw new ApiError(403, "NOT_CONFIGURED", "MERCHANT_ACCESS_CODE не задан");
      await grantStaff();
      return ok({ ok: true, demoOpenAccess: true });
    }
    if (!constantTimeEqual(code, env().MERCHANT_ACCESS_CODE!)) {
      attempts.set(ip, { count: (a?.count ?? 0) + 1, until: Date.now() + 60_000 });
      throw new ApiError(401, "BAD_CODE", "Неверный код доступа");
    }
    attempts.delete(ip);
    await grantStaff();
    return ok({ ok: true });
  });
}
