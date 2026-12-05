import { handle, ok, requireStaff, currentTenant } from "@/lib/server/context";
import { listCaseViews, scanUnpaid } from "@/lib/server/sales-recovery-service";

/** Find unpaid orders (local Promises + get_payments canceled/pending). Body is ignored. */
export async function POST() {
  return handle(async () => {
    await requireStaff();
    const merchant = await currentTenant();
    const result = await scanUnpaid(merchant);
    return ok({ ...result, cases: listCaseViews(merchant) });
  });
}
