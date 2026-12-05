import { z } from "zod";
import { handle, ok, readJson, requireStaff } from "@/lib/server/context";
import { loadPromiseForCaller, promiseView } from "@/lib/server/views";
import { simulateDelayAndRecover } from "@/lib/server/fulfillment";
import { promises } from "@/lib/server/repo";

const Body = z.strictObject({
  delayMinutesAfterDeadline: z.number().int().min(5).max(600).default(35),
  altExtraCostMinor: z.number().int().min(0).max(10_000_000).default(45_000),
});

export async function POST(request: Request, ctx: RouteContext<"/api/promises/[id]/recovery/propose">) {
  return handle(async () => {
    await requireStaff();
    const { id } = await ctx.params;
    const { merchant, promise } = await loadPromiseForCaller(id);
    const body = Body.parse(await readJson(request));
    const result = await simulateDelayAndRecover(merchant, promise.id, body);
    return ok({ actionId: result.action?.id ?? null, view: promiseView(merchant, promises.get(merchant.id, id)!, true) });
  });
}
