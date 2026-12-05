import type { Metadata } from "next";
import "./globals.css";
import { SiteHeader } from "@/components/site-header";

export const metadata: Metadata = {
  title: "PROMISE.OS — агент обещаний для интернет-магазина на MCP ЮKassa",
  description: "AI-агент превращает намерение покупателя в проверяемое обещание, оплату через MCP ЮKassa и контроль исполнения.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="ru" className="h-full antialiased">
      <body className="flex min-h-full flex-col font-sans">
        <SiteHeader />
        <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-6">{children}</main>
        <footer className="border-t border-slate-200 bg-white py-4 text-center text-xs text-slate-500">
          PROMISE.OS · хакатон MCP ЮKassa, трек «Интегратор» · метки источников: LIVE MCP / LIVE APP / SIMULATED / HUMAN / LLM
        </footer>
      </body>
    </html>
  );
}
