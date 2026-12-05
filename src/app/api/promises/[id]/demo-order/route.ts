import { handle, ok, ApiError } from "@/lib/server/context";
import { loadPromiseForCaller, promiseView, cachedCapabilities } from "@/lib/server/views";
import { startDemoOrderWithoutPayment } from "@/lib/server/fulfillment";
import { promises } from "@/lib/server/repo";

/** Rehearsal path when live MCP is not configured. Never marks anything as PAID. */
export async function POST(_req: Request, ctx: RouteContext<"/api/promises/[id]/demo-order">) {
  return handle(async () => {
    const { id } = await ctx.params;
    const { merchant, promise, asStaff } = await loadPromiseForCaller(id);
    if (cachedCapabilities(merchant.id).liveCheckout) {
      throw new ApiError(409, "LIVE_AVAILABLE", "Live-оплата через MCP доступна — демо-заказ без оплаты не нужен");
    }
    startDemoOrderWithoutPayment(merchant, promise.id);
    return ok(promiseView(merchant, promises.get(merchant.id, id)!, asStaff));
  });
}
