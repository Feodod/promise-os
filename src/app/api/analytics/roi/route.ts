import { z } from "zod";
import { handle, ok, readJson } from "@/lib/server/context";
import { computeRoi } from "@/lib/domain/analytics";

const Body = z.strictObject({
  orders: z.number().min(0), savedMinutesPerOrder: z.number().min(0), hourlySupportCost: z.number().min(0),
  sessions: z.number().min(0), conversionLiftPct: z.number().min(-100).max(100), aov: z.number().min(0),
  grossMarginPct: z.number().min(0).max(100), totalCost: z.number().min(0),
});

export async function POST(request: Request) {
  return handle(async () => {
    const input = Body.parse(await readJson(request));
    return ok({ result: computeRoi(input), label: "MODELLED ESTIMATE" });
  });
}
