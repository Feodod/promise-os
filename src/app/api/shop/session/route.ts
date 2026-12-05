import { handle, ok, currentTenant, buyerKey } from "@/lib/server/context";
import { carts, catalog, experiments, sessions } from "@/lib/server/repo";

/**
 * Baseline shop session. `?new=1` starts a fresh measured session (session_started is recorded once,
 * on creation). Returns the public catalog (active items only), delivery options and the cart.
 */
const STALE_MS = 30 * 60 * 1000;

function isStale(merchantId: string, sessionId: string): boolean {
  const events = experiments.list(merchantId).filter((e) => e.sessionId === sessionId);
  const last = events.at(-1)?.eventAt ?? sessions.get(sessionId)?.createdAt;
  return !last || Date.now() - Date.parse(last) > STALE_MS;
}

export async function GET(request: Request) {
  return handle(async () => {
    const merchant = await currentTenant();
    const key = await buyerKey();
    const fresh = new URL(request.url).searchParams.get("new") === "1";
    let sessionId: string;
    let created: boolean;
    if (fresh) {
      sessionId = sessions.create(merchant.id, key, "BASELINE");
      created = true;
    } else {
      const r = sessions.findOrCreate(merchant.id, key, "BASELINE");
      sessionId = r.id;
      created = r.created;
      // A finished or stale session is not resumed: a new visit is a new measured purchase attempt.
      if (!created && (experiments.hasEvent(sessionId, "promise_created") || isStale(merchant.id, sessionId))) {
        sessionId = sessions.create(merchant.id, key, "BASELINE");
        created = true;
      }
    }
    if (created) experiments.add({ merchantId: merchant.id, sessionId, mode: "BASELINE", eventName: "session_started" });
    const items = catalog.list(merchant.id, { activeOnly: true }).map((i) => ({
      sku: i.sku, name: i.name, description: i.description, category: i.category, priceMinor: i.priceMinor, currency: i.currency, stock: i.stock, attributes: i.attributes,
    }));
    return ok({
      sessionId,
      merchant: { id: merchant.id, name: merchant.name, timezone: merchant.timezone, categories: merchant.config.categories },
      items,
      deliveryOptions: merchant.config.deliveryOptions,
      cart: carts.get(merchant.id, sessionId),
    });
  });
}
