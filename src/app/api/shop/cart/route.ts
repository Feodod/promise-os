import { z } from "zod";
import { handle, ok, readJson, ApiError, currentTenant, buyerKey } from "@/lib/server/context";
import { carts, catalog, sessions } from "@/lib/server/repo";

const Body = z.strictObject({
  sessionId: z.string().min(1).max(64),
  items: z.array(z.strictObject({ sku: z.string().min(1).max(64), quantity: z.number().int().min(1).max(20) })).max(20),
  deliveryOptionId: z.string().max(64).nullable(),
});

export async function POST(request: Request) {
  return handle(async () => {
    const merchant = await currentTenant();
    const key = await buyerKey();
    const body = Body.parse(await readJson(request));
    const s = sessions.get(body.sessionId);
    if (!s || s.anonKey !== key || s.merchantId !== merchant.id || s.mode !== "BASELINE") throw new ApiError(404, "NOT_FOUND", "Сессия не найдена");
    const merged = new Map<string, number>();
    for (const line of body.items) {
      const item = catalog.getBySku(merchant.id, line.sku);
      if (!item || !item.active) throw new ApiError(400, "UNKNOWN_SKU", `Товар ${line.sku} недоступен`);
      merged.set(line.sku, (merged.get(line.sku) ?? 0) + line.quantity);
    }
    if (body.deliveryOptionId && !merchant.config.deliveryOptions.some((d) => d.id === body.deliveryOptionId)) {
      throw new ApiError(400, "UNKNOWN_DELIVERY", "Неизвестный способ доставки");
    }
    const items = [...merged].map(([sku, quantity]) => ({ sku, quantity }));
    carts.save(merchant.id, s.id, items, body.deliveryOptionId);
    return ok(carts.get(merchant.id, s.id));
  });
}
