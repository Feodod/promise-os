import { handle, ok, requireStaff, currentTenant, ApiError } from "@/lib/server/context";
import { ensureDiscovery, mcpListRefunds } from "@/lib/server/mcp/yookassa";
import { McpCallError } from "@/lib/server/mcp/client";

export async function GET(request: Request) {
  return handle(async () => {
    await requireStaff();
    const merchant = await currentTenant();
    const caps = await ensureDiscovery(merchant.id);
    if (!caps.canReadRefunds) throw new ApiError(409, "TOOL_UNAVAILABLE", caps.message ?? "инструмент списка возвратов (get_refunds) не обнаружен в tools/list");
    const sp = new URL(request.url).searchParams;
    try {
      return ok(await mcpListRefunds(merchant.id, null, { payment_id: sp.get("paymentId") ?? undefined, limit: 20, cursor: sp.get("cursor") ?? undefined }));
    } catch (e) {
      if (e instanceof McpCallError) throw new ApiError(502, `MCP_${e.kind}`, e.message);
      throw e;
    }
  });
}
