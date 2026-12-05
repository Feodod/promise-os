/**
 * Server-side reader for the eval report file (.data/eval-recovery.json), used by
 * GET /api/merchant/recovery/eval. Kept apart from eval-lib.ts because it touches the filesystem.
 */
import fs from "node:fs";
import { EvalRecoveryReportSchema, type EvalRecoveryReport } from "./eval-lib";

export type EvalReportResponse = ({ available: true } & EvalRecoveryReport) | { available: false; reason: string };

export function readEvalReport(filePath: string): EvalReportResponse {
  if (!fs.existsSync(filePath)) {
    return { available: false, reason: "Отчёт ещё не построен: запустите npm run eval:recovery (см. docs/EVAL_RECOVERY.md)." };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return { available: false, reason: "Файл отчёта повреждён (не JSON) — перезапустите npm run eval:recovery." };
  }
  const parsed = EvalRecoveryReportSchema.safeParse(raw);
  if (!parsed.success) {
    return { available: false, reason: "Файл отчёта другого формата — перезапустите npm run eval:recovery." };
  }
  return { available: true, ...(parsed.data as unknown as EvalRecoveryReport) };
}
