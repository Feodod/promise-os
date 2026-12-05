import { z } from "zod";
import { handle, ok, readJson } from "@/lib/server/context";
import { loadPromiseForCaller, promiseView } from "@/lib/server/views";
import { startPayment } from "@/lib/server/payment-service";
import { experiments, promises } from "@/lib/server/repo";

const Body = z.strictObject({ promiseId: z.string().min(1).max(64) });

export async function POST(request: Request) {
  return handle(async () => {
    const { promiseId } = Body.parse(await readJson(request));
    const { merchant, promise, asStaff } = await loadPromiseForCaller(promiseId);
    experiments.add({ merchantId: merchant.id, sessionId: promise.sessionId, mode: promise.mode, eventName: "user_action", metadata: { type: "pay" } });
    const result = await startPayment(merchant, promise.id);
    return ok({ reused: result.reused, view: promiseView(merchant, promises.get(merchant.id, promise.id)!, asStaff) });
  });
}
