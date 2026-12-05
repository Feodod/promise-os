import { z } from "zod";
import { handle, ok, readJson, requireStaff, currentTenant } from "@/lib/server/context";
import { staffResolvePayment, type StaffPaymentDecision } from "@/lib/server/payment-service";
import { recordStaffIntervention } from "@/lib/server/views";

const Body = z.discriminatedUnion("type", [
  z.strictObject({ promiseId: z.string().min(1), type: z.literal("confirm_not_created") }),
  z.strictObject({ promiseId: z.string().min(1), type: z.literal("adopt"), externalPaymentId: z.string().trim().min(8).max(64) }),
  z.strictObject({ promiseId: z.string().min(1), type: z.literal("cancel_mismatch") }),
]);

export async function POST(request: Request) {
  return handle(async () => {
    await requireStaff();
    const merchant = await currentTenant();
    const body = Body.parse(await readJson(request));
    const decision: StaffPaymentDecision = body.type === "adopt" ? { type: "adopt", externalPaymentId: body.externalPaymentId } : { type: body.type };
    const result = await staffResolvePayment(merchant, body.promiseId, decision);
    recordStaffIntervention(merchant, result.promise, `payment_${body.type}`);
    return ok({ status: result.promise.status });
  });
}
