import type { Metadata } from "next";
import { SetupClient } from "./setup-client";

export const metadata: Metadata = { title: "Подключение магазина — PROMISE.OS" };

export default function MerchantSetupPage() {
  return (
    <div className="space-y-4">
      <header>
        <h1 className="text-2xl font-semibold text-slate-900">Подключение магазина</h1>
        <p className="mt-1 text-sm text-slate-600">
          Трек «Интегратор»: новый клиент подключается к PROMISE.OS и MCP ЮKassa без изменения кода — только конфигурацией. Ниже — настройки текущего магазина и мастер
          подключения нового.
        </p>
      </header>
      <SetupClient />
    </div>
  );
}
