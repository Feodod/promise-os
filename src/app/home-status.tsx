"use client";

import { useEffect, useState } from "react";
import { api, errorText } from "@/lib/client/api";
import { ErrorBox, Loading, SourceBadge } from "@/components/ui";
import type { TenantResponse } from "@/components/site-header";

/** Honest integration status for the current shop: what is live and what is not. */
export function HomeStatus() {
  const [t, setT] = useState<TenantResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<TenantResponse>("/api/tenant")
      .then(setT)
      .catch((e) => setError(errorText(e)));
  }, []);

  if (error) return <ErrorBox error={error} />;
  if (!t) return <Loading label="Проверяем подключения…" />;
  const c = t.current;
  return (
    <section className="grid gap-3 sm:grid-cols-3">
      <div className="rounded-xl border border-slate-200 bg-white p-4">
        <div className="text-xs text-slate-500">Текущий магазин</div>
        <div className="mt-1 font-semibold">{c.name}</div>
        <div className="text-xs text-slate-500">{c.businessType}</div>
      </div>
      <div className="rounded-xl border border-slate-200 bg-white p-4">
        <div className="text-xs text-slate-500">Платежи</div>
        <div className="mt-1">
          <SourceBadge source={c.liveCheckout ? "LIVE_MCP" : "DEMO"}>{c.paymentLabel}</SourceBadge>
        </div>
        <div className="mt-1 text-xs text-slate-500">{c.liveCheckout ? "create_payment и get_payment найдены в tools/list MCP ЮKassa" : "Токен MCP не задан или tools/list ещё не проверен (Mission Control → «Проверить MCP»)"}</div>
      </div>
      <div className="rounded-xl border border-slate-200 bg-white p-4">
        <div className="text-xs text-slate-500">Языковая модель</div>
        <div className="mt-1">
          <SourceBadge source={c.llm.status === "LIVE" ? "LLM" : c.llm.status === "MOCK" ? "SIMULATED" : "ERROR"}>{c.llm.status}</SourceBadge>
        </div>
        <div className="mt-1 text-xs text-slate-500">{c.llm.label}</div>
      </div>
    </section>
  );
}
