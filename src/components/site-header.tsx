"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { api } from "@/lib/client/api";
import { SourceBadge, cx } from "./ui";

export type PublicTenant = {
  id: string;
  name: string;
  timezone: string;
  currency: string;
  businessType: string;
  greeting: string;
  categories: string[];
  deliveryOptions: { id: string; name: string; provider: string; priceMinor: number; etaMinutes: number }[];
  features: { aiMode: boolean; baselineMode: boolean; demoOrdersWithoutPayment: boolean };
  receiptsEnabled: boolean;
  liveCheckout: boolean;
  paymentLabel: string;
  llm: { status: string; label: string };
};
export type TenantResponse = { current: PublicTenant; tenants: { id: string; name: string; businessType: string }[]; isStaff: boolean };

const NAV = [
  { href: "/shop", label: "Обычный магазин" },
  { href: "/assistant", label: "AI-ассистент" },
  { href: "/merchant", label: "Mission Control" },
  { href: "/merchant/recovery", label: "Возврат продаж" },
  { href: "/merchant/setup", label: "Подключение" },
  { href: "/merchant/analytics", label: "Аналитика" },
  { href: "/demo", label: "Демо-сценарий" },
];

export function SiteHeader() {
  const pathname = usePathname();
  const [t, setT] = useState<TenantResponse | null>(null);
  const [switching, setSwitching] = useState(false);

  useEffect(() => {
    api<TenantResponse>("/api/tenant").then(setT).catch(() => setT(null));
  }, [pathname]);

  async function select(id: string) {
    setSwitching(true);
    try {
      await api("/api/tenant/select", { body: { merchantId: id } });
      window.location.reload();
    } finally {
      setSwitching(false);
    }
  }

  return (
    <header className="sticky top-0 z-20 border-b border-slate-200 bg-white/95 backdrop-blur">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
        <Link href="/" className="text-lg font-black tracking-tight text-indigo-700">
          PROMISE.OS
        </Link>
        <nav className="flex flex-wrap gap-1 text-sm">
          {NAV.map((n) => (
            <Link key={n.href} href={n.href} className={cx("rounded-md px-2 py-1", pathname === n.href || (n.href !== "/merchant" && pathname.startsWith(n.href)) ? "bg-indigo-50 font-semibold text-indigo-700" : "text-slate-600 hover:bg-slate-100")}>
              {n.label}
            </Link>
          ))}
        </nav>
        <div className="ml-auto flex flex-wrap items-center gap-2 text-xs">
          {t && (
            <>
              <SourceBadge source={t.current.liveCheckout ? "LIVE_MCP" : "DEMO"}>{t.current.liveCheckout ? "Оплата: LIVE MCP" : "DEMO / NO LIVE PAYMENT"}</SourceBadge>
              <SourceBadge source={t.current.llm.status === "LIVE" ? "LLM" : t.current.llm.status === "MOCK" ? "SIMULATED" : "ERROR"}>{t.current.llm.label}</SourceBadge>
              <label className="sr-only" htmlFor="tenant">
                Магазин
              </label>
              <select id="tenant" disabled={switching} value={t.current.id} onChange={(e) => select(e.target.value)} className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs">
                {t.tenants.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name}
                  </option>
                ))}
              </select>
            </>
          )}
        </div>
      </div>
    </header>
  );
}
