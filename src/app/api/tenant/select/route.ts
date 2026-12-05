import { z } from "zod";
import { handle, ok, readJson, ApiError, setTenantCookie } from "@/lib/server/context";
import { merchants } from "@/lib/server/repo";
import { ensureSeeded } from "@/lib/server/seed";

const Body = z.strictObject({ merchantId: z.string().min(1).max(64) });

export async function POST(request: Request) {
  return handle(async () => {
    ensureSeeded();
    const { merchantId } = Body.parse(await readJson(request));
    const m = merchants.get(merchantId);
    if (!m) throw new ApiError(404, "NOT_FOUND", "Магазин не найден");
    await setTenantCookie(m.id);
    return ok({ ok: true, merchantId: m.id });
  });
}
