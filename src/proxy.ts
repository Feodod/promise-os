import { NextResponse, type NextRequest } from "next/server";

/**
 * 1. Gives every visitor an anonymous buyer key (httpOnly cookie) so buyer data is scoped server-side.
 * 2. Rejects cross-origin state-changing API calls (CSRF protection for cookie sessions).
 */
export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const method = request.method.toUpperCase();

  if (pathname.startsWith("/api/") && !["GET", "HEAD", "OPTIONS"].includes(method)) {
    const origin = request.headers.get("origin");
    const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
    if (origin && host) {
      let originHost: string | null = null;
      try {
        originHost = new URL(origin).host;
      } catch {
        originHost = null;
      }
      if (originHost !== host) {
        return NextResponse.json({ error: { code: "CSRF_ORIGIN_MISMATCH", message: "Запрос с чужого origin отклонён" } }, { status: 403 });
      }
    }
  }

  const response = NextResponse.next();
  if (!request.cookies.get("po_buyer")) {
    const key = crypto.randomUUID();
    // Make the key visible to this very request as well.
    request.cookies.set("po_buyer", key);
    const forwarded = NextResponse.next({ request: { headers: request.headers } });
    forwarded.cookies.set("po_buyer", key, { httpOnly: true, sameSite: "lax", path: "/", maxAge: 60 * 60 * 24 * 30 });
    return forwarded;
  }
  return response;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|ico)$).*)"],
};
