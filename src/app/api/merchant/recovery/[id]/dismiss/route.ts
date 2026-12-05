import { handle, ok, requireStaff, currentTenant } from "@/lib/server/context";
import { caseResponse, dismissCase } from "@/lib/server/sales-recovery-service";

/** «Не беспокоить»: close the case without contacting the buyer. Body is ignored. → `{ case, events }` */
export async function POST(_request: Request, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    await requireStaff();
    const merchant = await currentTenant();
    const { id } = await ctx.params;
    dismissCase(merchant, id);
    return ok(caseResponse(merchant, id));
  });
}
