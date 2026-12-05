import { ApiError, handle, ok } from "@/lib/server/context";
import { assertDemoOrderAllowed, loadPromiseForCaller, promiseView } from "@/lib/server/views";
import { startDemoOrderWithoutPayment } from "@/lib/server/fulfillment";
import { payments, promises } from "@/lib/server/repo";

/**
 * Rehearsal path for tenants without a live MCP connection. Never marks anything as PAID.
 * A tenant with a configured MCP token is refused (decided after a real tools/list, not the cached snapshot).
 * Local refusals come first, so a buyer cannot trigger tools/list for a request that would fail anyway.
 */
export async function POST(_req: Request, ctx: RouteContext<"/api/promises/[id]/demo-order">) {
  return handle(async () => {
    const { id } = await ctx.params;
    const { merchant, promise, asStaff } = await loadPromiseForCaller(id);
    if (!merchant.config.features.demoOrdersWithoutPayment) throw new ApiError(403, "DISABLED", "Демо-заказы отключены");
    if (promise.status !== "APPROVED") throw new ApiError(409, "NOT_APPROVED", "Сначала нужно согласие покупателя");
    if (payments.listByPromise(merchant.id, promise.id).length > 0) {
      throw new ApiError(409, "PAYMENT_EXISTS", "Для этого Promise уже создавался платёж — демо-заказ без оплаты невозможен");
    }
    const caps = await assertDemoOrderAllowed(merchant.id);
    startDemoOrderWithoutPayment(merchant, promise.id);
    return ok(promiseView(merchant, promises.get(merchant.id, id)!, asStaff, caps));
  });
}
