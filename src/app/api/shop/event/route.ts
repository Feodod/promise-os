import { z } from "zod";
import { handle, ok, readJson, ApiError, currentTenant, buyerKey } from "@/lib/server/context";
import { experiments, sessions } from "@/lib/server/repo";

const Body = z.strictObject({
  sessionId: z.string().min(1).max(64),
  type: z.enum(["category", "search", "filter", "product_view", "add_to_cart", "cart_open", "delivery_select", "checkout_open", "new_ai_chat"]),
  detail: z.string().max(120).optional(),
});

/** Records a buyer action in the baseline shop for the mode comparison. product_view also counts as "offer shown". */
export async function POST(request: Request) {
  return handle(async () => {
    const merchant = await currentTenant();
    const key = await buyerKey();
    const body = Body.parse(await readJson(request));
    const s = sessions.get(body.sessionId);
    if (!s || s.anonKey !== key || s.merchantId !== merchant.id) throw new ApiError(404, "NOT_FOUND", "Сессия не найдена");
    experiments.add({ merchantId: merchant.id, sessionId: s.id, mode: s.mode, eventName: "user_action", metadata: { type: body.type, detail: body.detail ?? null } });
    if (body.type === "product_view" && !experiments.hasEvent(s.id, "offer_shown")) {
      experiments.add({ merchantId: merchant.id, sessionId: s.id, mode: s.mode, eventName: "offer_shown", metadata: { sku: body.detail ?? null } });
    }
    return ok({ ok: true });
  });
}
