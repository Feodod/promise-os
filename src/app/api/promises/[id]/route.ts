import { handle, ok } from "@/lib/server/context";
import { freshCapabilities, loadPromiseForCaller, promiseView } from "@/lib/server/views";

export async function GET(_req: Request, ctx: RouteContext<"/api/promises/[id]">) {
  return handle(async () => {
    const { id } = await ctx.params;
    const { merchant, promise, asStaff } = await loadPromiseForCaller(id);
    return ok(promiseView(merchant, promise, asStaff, await freshCapabilities(merchant.id)));
  });
}
