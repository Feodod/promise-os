import { handle, ok, requireStaff, currentTenant } from "@/lib/server/context";
import { caseDetail } from "@/lib/server/sales-recovery-service";

/** One case: `{ case, events, statePreview }` — statePreview is the exact text the model saw (or would see). */
export async function GET(_request: Request, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    await requireStaff();
    const merchant = await currentTenant();
    const { id } = await ctx.params;
    return ok(caseDetail(merchant, id));
  });
}
