import { z } from "zod";
import { handle, ok, readJson, requireStaff, currentTenant, ApiError } from "@/lib/server/context";
import { integrations } from "@/lib/server/repo";
import { canEncryptSecrets, encryptSecret } from "@/lib/server/security";
import { ensureDiscovery } from "@/lib/server/mcp/yookassa";

const Body = z.strictObject({ token: z.string().trim().min(10).max(4096), gatewayId: z.string().trim().max(64).optional().or(z.literal("")) });

/** Stores a tenant's own MCP token encrypted (AES-256-GCM). The token is never returned to the browser. */
export async function POST(request: Request) {
  return handle(async () => {
    await requireStaff();
    const merchant = await currentTenant();
    if (!canEncryptSecrets()) throw new ApiError(409, "NO_ENCRYPTION_KEY", "Задайте ENCRYPTION_KEY в серверном .env, чтобы хранить токены магазинов");
    const body = Body.parse(await readJson(request));
    integrations.setSecret(merchant.id, encryptSecret(body.token), body.gatewayId || null);
    const caps = await ensureDiscovery(merchant.id, { force: true });
    return ok({ capabilities: caps });
  });
}

export async function DELETE() {
  return handle(async () => {
    await requireStaff();
    const merchant = await currentTenant();
    integrations.setSecret(merchant.id, null, null);
    return ok({ ok: true });
  });
}
