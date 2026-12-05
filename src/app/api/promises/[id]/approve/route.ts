import { handle, ok, readJson, ApiError, buyerKey } from "@/lib/server/context";
import { sessions } from "@/lib/server/repo";
import { freshCapabilities, loadPromiseForCaller, promiseView } from "@/lib/server/views";
import { approvePromise } from "@/lib/server/promise-service";
import { ApprovePromiseRequestSchema, BuyerContactSchema } from "@/lib/domain/schemas";

const Body = ApprovePromiseRequestSchema.extend({ contact: BuyerContactSchema });

export async function POST(request: Request, ctx: RouteContext<"/api/promises/[id]/approve">) {
  return handle(async () => {
    const { id } = await ctx.params;
    const { merchant, promise, asStaff } = await loadPromiseForCaller(id);
    // Consent belongs to the buyer: staff cannot approve on the buyer's behalf.
    const key = await buyerKey().catch(() => null);
    if (!key || sessions.get(promise.sessionId)?.anonKey !== key) {
      throw new ApiError(403, "BUYER_ONLY", "Условия подтверждает только сам покупатель");
    }
    const body = Body.parse(await readJson(request));
    const contact = { ...body.contact, email: body.contact.email || undefined, phone: body.contact.phone || undefined };
    const updated = approvePromise(merchant, promise, { termsVersion: body.termsVersion, termsHash: body.termsHash, contact });
    // Fresh capabilities: right after approval the buyer must see «Создать платёж» even before any staff MCP check.
    return ok(promiseView(merchant, updated, asStaff, await freshCapabilities(merchant.id)));
  });
}
