import { z } from "zod";
import { handle, ok, readJson, requireStaff, setTenantCookie, ApiError } from "@/lib/server/context";
import { integrations, merchants } from "@/lib/server/repo";
import { MerchantPolicySchema, TenantConfigSchema } from "@/lib/domain/schemas";

const Body = z.strictObject({
  slug: z.string().trim().min(3).max(40).regex(/^[a-z0-9-]+$/, "slug: латиница в нижнем регистре, цифры и дефис"),
  name: z.string().trim().min(2).max(80),
  timezone: z.string().min(3).max(64),
  currency: z.literal("RUB"),
  policy: MerchantPolicySchema,
  config: TenantConfigSchema,
});

/** Merchant Setup Wizard: create a new tenant from configuration only (no code changes). */
export async function POST(request: Request) {
  return handle(async () => {
    await requireStaff();
    const body = Body.parse(await readJson(request));
    try {
      new Intl.DateTimeFormat("ru-RU", { timeZone: body.timezone });
    } catch {
      throw new ApiError(400, "BAD_TIMEZONE", "Неизвестный часовой пояс");
    }
    if (merchants.get(body.slug)) throw new ApiError(409, "EXISTS", "Магазин с таким slug уже есть");
    merchants.upsert({ id: body.slug, slug: body.slug, name: body.name, timezone: body.timezone, currency: body.currency, policy: body.policy, config: body.config, isSeed: false });
    integrations.setSecret(body.slug, null, null);
    await setTenantCookie(body.slug);
    return ok({ id: body.slug });
  });
}
