import { handle, ok, requireStaff, currentTenant } from "@/lib/server/context";
import { approveCase, caseResponse } from "@/lib/server/sales-recovery-service";

/** Staff approve the plan: create_invoice via YooKassa MCP (idempotent per case). Body is ignored. → `{ case, events, reused }` */
export async function POST(_request: Request, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    await requireStaff();
    const merchant = await currentTenant();
    const { id } = await ctx.params;
    const { reused } = await approveCase(merchant, id, { kind: "HUMAN", name: "Сотрудник" });
    return ok({ ...caseResponse(merchant, id), reused });
  });
}
