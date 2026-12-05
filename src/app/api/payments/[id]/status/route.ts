import { handle, ok } from "@/lib/server/context";
import { freshCapabilities, loadPromiseForCaller, promiseView } from "@/lib/server/views";
import { refreshPayment } from "@/lib/server/payment-service";
import { promises } from "@/lib/server/repo";

/** `id` is the Promise id. Calls MCP get_payment (rate-limited) and returns the updated view. */
export async function GET(request: Request, ctx: RouteContext<"/api/payments/[id]/status">) {
  return handle(async () => {
    const { id } = await ctx.params;
    const { merchant, promise, asStaff } = await loadPromiseForCaller(id);
    const force = new URL(request.url).searchParams.get("force") === "1";
    await refreshPayment(merchant, promise.id, { force });
    return ok(promiseView(merchant, promises.get(merchant.id, id)!, asStaff, await freshCapabilities(merchant.id)));
  });
}
