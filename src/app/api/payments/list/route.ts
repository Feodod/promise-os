import { handle, ok, requireStaff, currentTenant, ApiError } from "@/lib/server/context";
import { ensureDiscovery, mcpListPayments } from "@/lib/server/mcp/yookassa";
import { McpCallError } from "@/lib/server/mcp/client";

/** Staff: payments of the connected YooKassa shop via MCP get_payments (with cursor pagination). */
export async function GET(request: Request) {
  return handle(async () => {
    await requireStaff();
    const merchant = await currentTenant();
    const caps = await ensureDiscovery(merchant.id);
    if (!caps.canListPayments) throw new ApiError(409, "TOOL_UNAVAILABLE", caps.message ?? "инструмент списка платежей (get_payments) не обнаружен в tools/list");
    const sp = new URL(request.url).searchParams;
    try {
      const data = await mcpListPayments(merchant.id, {
        created_at_gte: sp.get("from") ?? undefined,
        created_at_lte: sp.get("to") ?? undefined,
        status: sp.get("status") ?? undefined,
        limit: sp.get("limit") ? Number(sp.get("limit")) : 20,
        cursor: sp.get("cursor") ?? undefined,
      });
      return ok(data);
    } catch (e) {
      if (e instanceof McpCallError) throw new ApiError(502, `MCP_${e.kind}`, e.message);
      throw e;
    }
  });
}
