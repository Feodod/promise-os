import { z } from "zod";
import { handle, ok, readJson, requireStaff } from "@/lib/server/context";
import { resetDemoData } from "@/lib/server/seed";

const Body = z.strictObject({ confirm: z.literal("RESET") });

export async function POST(request: Request) {
  return handle(async () => {
    await requireStaff();
    Body.parse(await readJson(request));
    resetDemoData();
    return ok({ ok: true });
  });
}
