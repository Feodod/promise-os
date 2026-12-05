import { z } from "zod";
import { handle, ok, readJson, requireStaff, currentTenant } from "@/lib/server/context";
import { staffDecideRefund } from "@/lib/server/refund-service";
import { promises } from "@/lib/server/repo";
import { recordStaffIntervention } from "@/lib/server/views";

const Body = z.strictObject({ decision: z.enum(["approve", "reject"]) });

export async function POST(request: Request, ctx: RouteContext<"/api/merchant/refunds/[id]/decide">) {
  return handle(async () => {
    await requireStaff();
    const merchant = await currentTenant();
    const { id } = await ctx.params;
    const { decision } = Body.parse(await readJson(request));
    const refund = await staffDecideRefund(merchant, id, decision);
    const p = promises.get(merchant.id, refund.promiseId);
    if (p) recordStaffIntervention(merchant, p, `refund_${decision}`);
    return ok({ refund });
  });
}
