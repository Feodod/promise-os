import { handle, ok, requireStaff, currentTenant } from "@/lib/server/context";
import { recoveryOverview } from "@/lib/server/sales-recovery-service";

/** Sales Recovery overview: decision engine, MCP invoice capabilities, policy and all cases of the current tenant. */
export async function GET() {
  return handle(async () => {
    await requireStaff();
    const merchant = await currentTenant();
    return ok(await recoveryOverview(merchant));
  });
}
