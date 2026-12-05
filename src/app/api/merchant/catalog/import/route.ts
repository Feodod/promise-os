import { z } from "zod";
import { handle, ok, readJson, requireStaff, currentTenant } from "@/lib/server/context";
import { importCatalog } from "@/lib/server/catalog-import";

const Body = z.strictObject({ format: z.enum(["csv", "json"]), content: z.string().min(1).max(2_000_000), dryRun: z.boolean().default(false) });

export async function POST(request: Request) {
  return handle(async () => {
    await requireStaff();
    const merchant = await currentTenant();
    const body = Body.parse(await readJson(request));
    return ok(importCatalog(merchant, body.format, body.content, body.dryRun));
  });
}
