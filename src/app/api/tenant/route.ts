import { handle, ok, currentTenant, isStaff } from "@/lib/server/context";
import { merchants } from "@/lib/server/repo";
import { freshCapabilities } from "@/lib/server/views";
import { llm } from "@/lib/server/llm/provider";

/** Public tenant info for buyers (no secrets, no masked tokens). */
export async function GET() {
  return handle(async () => {
    const m = await currentTenant();
    const caps = await freshCapabilities(m.id);
    const l = llm();
    return ok({
      current: {
        id: m.id,
        name: m.name,
        timezone: m.timezone,
        currency: m.currency,
        businessType: m.config.businessType,
        greeting: m.config.greeting,
        categories: m.config.categories,
        deliveryOptions: m.config.deliveryOptions,
        features: m.config.features,
        receiptsEnabled: m.config.receipt.enabled,
        liveCheckout: caps.liveCheckout,
        paymentLabel: caps.liveCheckout ? "LIVE MCP" : "DEMO / NO LIVE PAYMENT",
        llm: { status: l.status, label: l.label },
      },
      tenants: merchants.list().map((t) => ({ id: t.id, name: t.name, businessType: t.config.businessType })),
      isStaff: await isStaff(),
    });
  });
}
