import { handle, ok } from "@/lib/server/context";
import { timeline } from "@/lib/server/repo";
import { loadPromiseForCaller } from "@/lib/server/views";

export async function GET(_req: Request, ctx: RouteContext<"/api/promises/[id]/timeline">) {
  return handle(async () => {
    const { id } = await ctx.params;
    const { merchant, promise } = await loadPromiseForCaller(id);
    return ok({ events: timeline.forPromise(merchant.id, promise.id) });
  });
}
