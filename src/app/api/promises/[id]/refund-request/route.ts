import { z } from "zod";
import { handle, ok, readJson } from "@/lib/server/context";
import { loadPromiseForCaller, promiseView } from "@/lib/server/views";
import { refundableMinor, requestRefund } from "@/lib/server/refund-service";
import { promises } from "@/lib/server/repo";

const Body = z.strictObject({ amountMinor: z.number().int().positive().optional(), reason: z.string().trim().min(3).max(250) });

export async function POST(request: Request, ctx: RouteContext<"/api/promises/[id]/refund-request">) {
  return handle(async () => {
    const { id } = await ctx.params;
    const { merchant, promise, asStaff } = await loadPromiseForCaller(id);
    const body = Body.parse(await readJson(request));
    const amount = body.amountMinor ?? refundableMinor(merchant, promise.id).availableMinor;
    requestRefund(merchant, promise.id, amount, body.reason, asStaff ? "Сотрудник" : "Покупатель");
    return ok(promiseView(merchant, promises.get(merchant.id, id)!, asStaff));
  });
}
