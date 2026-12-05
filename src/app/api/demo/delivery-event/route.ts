import { z } from "zod";
import { handle, ok, readJson, requireStaff } from "@/lib/server/context";
import { loadPromiseForCaller, promiseView } from "@/lib/server/views";
import { simulateDelayAndRecover, simulateDelivered } from "@/lib/server/fulfillment";
import { promises } from "@/lib/server/repo";

const Body = z.discriminatedUnion("type", [
  z.strictObject({ promiseId: z.string().min(1), type: z.literal("delay"), delayMinutesAfterDeadline: z.number().int().min(5).max(600).default(35), altExtraCostMinor: z.number().int().min(0).max(10_000_000).default(45_000) }),
  z.strictObject({ promiseId: z.string().min(1), type: z.literal("delivered") }),
]);

/** Demo Delivery Adapter events (SIMULATED). Staff only. */
export async function POST(request: Request) {
  return handle(async () => {
    await requireStaff();
    const body = Body.parse(await readJson(request));
    const { merchant, promise } = await loadPromiseForCaller(body.promiseId);
    if (body.type === "delay") {
      await simulateDelayAndRecover(merchant, promise.id, { delayMinutesAfterDeadline: body.delayMinutesAfterDeadline, altExtraCostMinor: body.altExtraCostMinor });
    } else {
      simulateDelivered(merchant, promise.id);
    }
    return ok(promiseView(merchant, promises.get(merchant.id, promise.id)!, true));
  });
}
