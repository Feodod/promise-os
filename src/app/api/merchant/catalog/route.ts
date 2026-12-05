import { handle, ok, requireStaff, currentTenant } from "@/lib/server/context";
import { catalog } from "@/lib/server/repo";

export async function GET() {
  return handle(async () => {
    await requireStaff();
    const merchant = await currentTenant();
    return ok({ items: catalog.list(merchant.id) });
  });
}
