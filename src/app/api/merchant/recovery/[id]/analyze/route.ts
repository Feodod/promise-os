import { handle, ok, requireStaff, currentTenant } from "@/lib/server/context";
import { analyzeCase, caseResponse } from "@/lib/server/sales-recovery-service";

/** Ask the decision model, then apply the shop policy. Body is ignored. → `{ case, events }` */
export async function POST(_request: Request, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    await requireStaff();
    const merchant = await currentTenant();
    const { id } = await ctx.params;
    await analyzeCase(merchant, id);
    return ok(caseResponse(merchant, id));
  });
}
