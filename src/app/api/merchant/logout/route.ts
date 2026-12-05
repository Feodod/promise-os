import { handle, ok, revokeStaff } from "@/lib/server/context";

export async function POST() {
  return handle(async () => {
    await revokeStaff();
    return ok({ ok: true });
  });
}
