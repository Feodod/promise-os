import { z } from "zod";
import { handle, ok, readJson, requireStaff } from "@/lib/server/context";
import { loadPromiseForCaller, promiseView, recordStaffIntervention } from "@/lib/server/views";
import { staffDecideRecovery } from "@/lib/server/fulfillment";
import { promises } from "@/lib/server/repo";

const Body = z.strictObject({ actionId: z.string().min(1), decision: z.enum(["approve", "reject"]), note: z.string().max(300).nullable().optional() });

export async function POST(request: Request, ctx: RouteContext<"/api/promises/[id]/recovery/apply">) {
  return handle(async () => {
    await requireStaff();
    const { id } = await ctx.params;
    const { merchant, promise } = await loadPromiseForCaller(id);
    const body = Body.parse(await readJson(request));
    staffDecideRecovery(merchant, body.actionId, body.decision, body.note ?? null);
    recordStaffIntervention(merchant, promise, `recovery_${body.decision}`);
    return ok(promiseView(merchant, promises.get(merchant.id, id)!, true));
  });
}
