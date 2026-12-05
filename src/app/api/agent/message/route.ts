import { handle, ok, readJson, ApiError, currentTenant, buyerKey } from "@/lib/server/context";
import { conversations, sessions } from "@/lib/server/repo";
import { handleBuyerMessage } from "@/lib/server/agent/assistant";
import { AgentMessageRequestSchema } from "@/lib/domain/schemas";

export async function POST(request: Request) {
  return handle(async () => {
    const merchant = await currentTenant();
    const key = await buyerKey();
    const body = AgentMessageRequestSchema.parse(await readJson(request));
    let sessionId: string;
    if (body.conversationId) {
      const conv = conversations.get(merchant.id, body.conversationId);
      const session = conv ? sessions.get(conv.sessionId) : null;
      if (!conv || !session || session.anonKey !== key) throw new ApiError(404, "NOT_FOUND", "Диалог не найден");
      sessionId = session.id;
    } else {
      sessionId = sessions.create(merchant.id, key, "PROMISE_AI");
    }
    const turn = await handleBuyerMessage(merchant, sessionId, body.conversationId, body.message);
    return ok(turn);
  });
}
