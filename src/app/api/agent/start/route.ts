import { handle, ok, currentTenant, buyerKey } from "@/lib/server/context";
import { conversations, experiments, sessions } from "@/lib/server/repo";

/** Opens a measured PROMISE_AI session when the chat page loads (fair comparison with the baseline shop). */
export async function POST() {
  return handle(async () => {
    const merchant = await currentTenant();
    const key = await buyerKey();
    const sessionId = sessions.create(merchant.id, key, "PROMISE_AI");
    experiments.add({ merchantId: merchant.id, sessionId, mode: "PROMISE_AI", eventName: "session_started" });
    const conv = conversations.create(merchant.id, sessionId);
    return ok({ conversationId: conv.id });
  });
}
