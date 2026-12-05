import { handle, ok, requireStaff, currentTenant } from "@/lib/server/context";
import { caseResponse, refreshCase } from "@/lib/server/sales-recovery-service";

/**
 * «Проверить оплату»: get_invoice (+ get_payment when paid). Body is ignored. Throttled per case like
 * /api/payments/[id]/status; `?force=1` skips the throttle. → `{ case, events }`
 */
export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    await requireStaff();
    const merchant = await currentTenant();
    const { id } = await ctx.params;
    const force = new URL(request.url).searchParams.get("force") === "1";
    await refreshCase(merchant, id, { force });
    return ok(caseResponse(merchant, id));
  });
}
