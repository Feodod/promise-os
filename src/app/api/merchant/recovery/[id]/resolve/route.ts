import { z } from "zod";
import { handle, ok, readJson, requireStaff, currentTenant } from "@/lib/server/context";
import { caseResponse, resolveUnknown, type ResolveDecision } from "@/lib/server/sales-recovery-service";

const Body = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("confirm_not_created") }),
  z.strictObject({ type: z.literal("adopt"), invoiceId: z.string().trim().min(8).max(64) }),
  z.strictObject({ type: z.literal("release_lock") }),
]);

/**
 * Staff decision: a lost create_invoice answer (OUTCOME_UNKNOWN: confirm_not_created / adopt) or an escalated
 * invoice whose lock is kept until staff confirm it is no longer payable (release_lock). → `{ case, events }`
 */
export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    await requireStaff();
    const merchant = await currentTenant();
    const { id } = await ctx.params;
    const body: ResolveDecision = Body.parse(await readJson(request));
    await resolveUnknown(merchant, id, body);
    return ok(caseResponse(merchant, id));
  });
}
