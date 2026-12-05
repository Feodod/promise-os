import path from "node:path";
import { handle, ok, requireStaff } from "@/lib/server/context";
import { dataDir } from "@/lib/server/env";
import { readEvalReport } from "../../../../../../data/eval/read-report";

/**
 * Eval report of the Sales Recovery decision model (TEST DATA), produced offline by
 * `npm run eval:recovery` into .data/eval-recovery.json. Not tenant data: the same synthetic set for every shop.
 * → `{ available: true, ...EvalRecoveryReport }` or `{ available: false, reason }`.
 */
export async function GET() {
  return handle(async () => {
    await requireStaff();
    return ok(readEvalReport(path.join(dataDir(), "eval-recovery.json")));
  });
}
