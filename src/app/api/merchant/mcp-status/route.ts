import { handle, ok, requireStaff, currentTenant } from "@/lib/server/context";
import { ensureDiscovery } from "@/lib/server/mcp/yookassa";
import { integrations } from "@/lib/server/repo";
import { tenantSummary } from "@/lib/server/views";

/** Runs tools/list (forced with ?refresh=1) and returns the discovered tools with their input schemas. */
export async function GET(request: Request) {
  return handle(async () => {
    await requireStaff();
    const merchant = await currentTenant();
    const force = new URL(request.url).searchParams.get("refresh") === "1";
    const caps = await ensureDiscovery(merchant.id, { force });
    return ok({ capabilities: caps, tools: integrations.getMcp(merchant.id)?.tools ?? [], tenant: tenantSummary(merchant) });
  });
}
