import { z } from "zod";
import { handle, ok, readJson, requireStaff, currentTenant, ApiError } from "@/lib/server/context";
import { merchants } from "@/lib/server/repo";
import { tenantSummary } from "@/lib/server/views";
import { MerchantPolicySchema, TenantConfigSchema } from "@/lib/domain/schemas";

const Body = z.strictObject({
  profile: z.strictObject({ name: z.string().trim().min(2).max(80), timezone: z.string().min(3).max(64) }).optional(),
  policy: MerchantPolicySchema.optional(),
  config: TenantConfigSchema.optional(),
});

export async function GET() {
  return handle(async () => {
    await requireStaff();
    return ok(tenantSummary(await currentTenant()));
  });
}

export async function PATCH(request: Request) {
  return handle(async () => {
    await requireStaff();
    const merchant = await currentTenant();
    const body = Body.parse(await readJson(request));
    if (body.profile) {
      try {
        new Intl.DateTimeFormat("ru-RU", { timeZone: body.profile.timezone });
      } catch {
        throw new ApiError(400, "BAD_TIMEZONE", "Неизвестный часовой пояс");
      }
      merchants.updateProfile(merchant.id, body.profile);
    }
    if (body.policy) merchants.updatePolicy(merchant.id, body.policy);
    if (body.config) merchants.updateConfig(merchant.id, body.config);
    return ok(tenantSummary(merchants.get(merchant.id)!));
  });
}
