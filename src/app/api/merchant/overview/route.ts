import { handle, ok, requireStaff, currentTenant, staffAccessConfigured } from "@/lib/server/context";
import { env } from "@/lib/server/env";
import { agentActions, agentRuns, mcpTraces, promises, refunds, timeline } from "@/lib/server/repo";
import { tenantSummary } from "@/lib/server/views";

export async function GET() {
  return handle(async () => {
    await requireStaff();
    const merchant = await currentTenant();
    return ok({
      tenant: tenantSummary(merchant),
      // No access code in demo mode: the console is open to every visitor and the UI must say so.
      demoOpenAccess: !staffAccessConfigured() && env().APP_MODE === "demo",
      counts: promises.countByStatus(merchant.id),
      promises: promises.list(merchant.id, 100).map((p) => ({
        id: p.id, code: p.code, mode: p.mode, goal: p.goal, status: p.status, paymentMode: p.paymentMode,
        amountMinor: p.amountMinor, currency: p.currency, deadlineAt: p.deadlineAt, etaIso: p.delivery.etaIso,
        items: p.terms.items.map((i) => i.title), createdAt: p.createdAt, updatedAt: p.updatedAt,
      })),
      awaiting: agentActions.awaitingHuman(merchant.id),
      openRefunds: refunds.listOpen(merchant.id),
      recentEvents: timeline.recent(merchant.id, 40),
      recentRuns: agentRuns.recent(merchant.id, 20),
      recentTraces: mcpTraces.recent(merchant.id, 30),
    });
  });
}
