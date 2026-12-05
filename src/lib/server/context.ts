import "server-only";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { env } from "./env";
import { merchants, type Merchant } from "./repo";
import { ensureSeeded } from "./seed";
import { log, sign, verifySigned } from "./security";
import { InvalidTransitionError } from "@/lib/domain/promise-state";

export const TENANT_COOKIE = "po_tenant";
export const BUYER_COOKIE = "po_buyer";
export const STAFF_COOKIE = "po_staff";

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
}

/**
 * Current tenant. Chosen via a server-set cookie (storefront switcher / staff console),
 * never via a merchantId field in request bodies.
 */
export async function currentTenant(): Promise<Merchant> {
  ensureSeeded();
  const jar = await cookies();
  const id = verifySigned(jar.get(TENANT_COOKIE)?.value) ?? env().DEMO_TENANT_ID;
  const m = merchants.get(id) ?? merchants.get(env().DEMO_TENANT_ID) ?? merchants.list()[0];
  if (!m) throw new ApiError(500, "NO_TENANT", "Нет ни одного магазина");
  return m;
}

export async function setTenantCookie(merchantId: string) {
  const jar = await cookies();
  jar.set(TENANT_COOKIE, sign(merchantId), { httpOnly: true, sameSite: "lax", path: "/", maxAge: 60 * 60 * 24 * 30 });
}

export async function buyerKey(): Promise<string> {
  const jar = await cookies();
  const key = jar.get(BUYER_COOKIE)?.value;
  if (!key) throw new ApiError(400, "NO_BUYER_SESSION", "Нет cookie покупателя — обновите страницу");
  return key;
}

/* ------------------------------------------------------------------ */
/* Staff (merchant console) access                                     */
/* ------------------------------------------------------------------ */

export function staffAccessConfigured(): boolean {
  return Boolean(env().MERCHANT_ACCESS_CODE);
}

export async function isStaff(): Promise<boolean> {
  const jar = await cookies();
  const value = verifySigned(jar.get(STAFF_COOKIE)?.value);
  if (!value) {
    // Demo convenience: without an access code the console is open, and the UI says so loudly.
    return !staffAccessConfigured() && env().APP_MODE === "demo";
  }
  const [role, exp] = value.split(":");
  return role === "staff" && Number(exp) > Date.now();
}

export async function requireStaff() {
  if (!(await isStaff())) throw new ApiError(401, "STAFF_AUTH_REQUIRED", "Нужен вход сотрудника магазина");
}

export async function grantStaff() {
  const jar = await cookies();
  const exp = Date.now() + 1000 * 60 * 60 * 12;
  jar.set(STAFF_COOKIE, sign(`staff:${exp}`), { httpOnly: true, sameSite: "lax", path: "/", maxAge: 60 * 60 * 12 });
}

export async function revokeStaff() {
  const jar = await cookies();
  jar.delete(STAFF_COOKIE);
}

/* ------------------------------------------------------------------ */
/* Route handler wrapper                                               */
/* ------------------------------------------------------------------ */

export function ok(data: unknown, init?: ResponseInit) {
  return NextResponse.json(data, init);
}

export async function handle(fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ApiError) {
      return NextResponse.json({ error: { code: e.code, message: e.message, details: e.details ?? null } }, { status: e.status });
    }
    if (e instanceof ZodError) {
      return NextResponse.json(
        { error: { code: "VALIDATION_ERROR", message: "Некорректные данные запроса", details: e.issues.map((i) => ({ path: i.path.join("."), message: i.message })) } },
        { status: 400 },
      );
    }
    if (e instanceof InvalidTransitionError) {
      return NextResponse.json({ error: { code: "INVALID_STATE", message: e.message } }, { status: 409 });
    }
    log.error("Unhandled API error", { message: e instanceof Error ? e.message : String(e) });
    return NextResponse.json({ error: { code: "INTERNAL", message: "Внутренняя ошибка сервера" } }, { status: 500 });
  }
}

export async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new ApiError(400, "BAD_JSON", "Тело запроса должно быть JSON");
  }
}
