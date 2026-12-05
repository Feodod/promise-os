import type { Metadata } from "next";
import { AnalyticsClient } from "./analytics-client";

export const metadata: Metadata = { title: "Сравнение режимов и ROI — PROMISE.OS" };

export default function MerchantAnalyticsPage() {
  return (
    <div className="space-y-4">
      <header>
        <h1 className="text-2xl font-semibold text-slate-900">Сравнение режимов и ROI</h1>
        <p className="mt-1 text-sm text-slate-600">
          Один каталог, одни цены и один платёжный сервис (MCP ЮKassa): обычный магазин против AI-агента PROMISE.OS. Данные демо-прогонов помечены как TEST DATA, расчёт ROI —
          как MODELLED ESTIMATE.
        </p>
      </header>
      <AnalyticsClient />
    </div>
  );
}
