import { handle, ok } from "@/lib/server/context";
import { loadPromiseForCaller, promiseView } from "@/lib/server/views";
import { cancelPromise } from "@/lib/server/promise-service";
import { promises } from "@/lib/server/repo";

export async function POST(_req: Request, ctx: RouteContext<"/api/promises/[id]/cancel">) {
  return handle(async () => {
    const { id } = await ctx.params;
    const { merchant, promise, asStaff } = await loadPromiseForCaller(id);
    cancelPromise(merchant, promise, asStaff ? "Сотрудник" : "Покупатель");
    return ok(promiseView(merchant, promises.get(merchant.id, id)!, asStaff));
  });
}
