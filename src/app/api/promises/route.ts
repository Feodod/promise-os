import { z } from "zod";
import { handle, ok, readJson, ApiError, currentTenant, buyerKey } from "@/lib/server/context";
import { conversations, sessions } from "@/lib/server/repo";
import { createPromiseFromOffer } from "@/lib/server/promise-service";

const Body = z.strictObject({ conversationId: z.string().min(1).max(64), sku: z.string().min(1).max(64) });

export async function POST(request: Request) {
  return handle(async () => {
    const merchant = await currentTenant();
    const key = await buyerKey();
    const body = Body.parse(await readJson(request));
    const conv = conversations.get(merchant.id, body.conversationId);
    const session = conv ? sessions.get(conv.sessionId) : null;
    if (!conv || !session || session.anonKey !== key) throw new ApiError(404, "NOT_FOUND", "Диалог не найден");
    const promise = createPromiseFromOffer(merchant, session.id, conv.id, body.sku);
    return ok({ promiseId: promise.id });
  });
}
