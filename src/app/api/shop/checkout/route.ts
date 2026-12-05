import { z } from "zod";
import { handle, ok, readJson, ApiError, currentTenant, buyerKey } from "@/lib/server/context";
import { carts, experiments, sessions } from "@/lib/server/repo";
import { createPromiseFromCart } from "@/lib/server/promise-service";

const Body = z.strictObject({ sessionId: z.string().min(1).max(64) });

/** Baseline checkout: turns the server-side cart into an order card (same Promise model, same payment path). */
export async function POST(request: Request) {
  return handle(async () => {
    const merchant = await currentTenant();
    const key = await buyerKey();
    const { sessionId } = Body.parse(await readJson(request));
    const s = sessions.get(sessionId);
    if (!s || s.anonKey !== key || s.merchantId !== merchant.id || s.mode !== "BASELINE") throw new ApiError(404, "NOT_FOUND", "Сессия не найдена");
    const cart = carts.get(merchant.id, s.id);
    if (cart.items.length === 0) throw new ApiError(400, "CART_EMPTY", "Корзина пуста");
    if (!cart.deliveryOptionId) throw new ApiError(400, "DELIVERY_REQUIRED", "Выберите способ доставки");
    experiments.add({ merchantId: merchant.id, sessionId: s.id, mode: "BASELINE", eventName: "user_action", metadata: { type: "checkout" } });
    const promise = createPromiseFromCart(merchant, s.id, cart.items, cart.deliveryOptionId);
    carts.save(merchant.id, s.id, [], null);
    return ok({ promiseId: promise.id });
  });
}
