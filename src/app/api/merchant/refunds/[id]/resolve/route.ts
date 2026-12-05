import { z } from "zod";
import { handle, ok, readJson, requireStaff, currentTenant } from "@/lib/server/context";
import { staffResolveRefund } from "@/lib/server/refund-service";
import { promises } from "@/lib/server/repo";
import { recordStaffIntervention } from "@/lib/server/views";

const Body = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("reconcile") }),
  z.strictObject({ type: z.literal("confirm_not_created") }),
  z.strictObject({ type: z.literal("adopt"), externalRefundId: z.string().trim().min(8).max(64) }),
]);

export async function POST(request: Request, ctx: RouteContext<"/api/merchant/refunds/[id]/resolve">) {
  return handle(async () => {
    await requireStaff();
    const merchant = await currentTenant();
    const { id } = await ctx.params;
    const body = Body.parse(await readJson(request));
    const { refund, outcome } = await staffResolveRefund(merchant, id, body);
    const p = promises.get(merchant.id, refund.promiseId);
    if (p) recordStaffIntervention(merchant, p, `refund_${body.type}`);
    return ok({ refund, outcome });
  });
}
