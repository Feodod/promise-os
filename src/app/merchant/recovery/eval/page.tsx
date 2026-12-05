import type { Metadata } from "next";
import { EvalClient } from "./eval-client";

export const metadata: Metadata = { title: "Оценка движков решений — PROMISE.OS" };

export default function RecoveryEvalPage() {
  return (
    <div className="space-y-4">
      <header>
        <div className="text-xs font-semibold uppercase tracking-wider text-indigo-600">Возврат продаж · оценка</div>
        <h1 className="text-2xl font-semibold text-slate-900">Специализированная модель решений против обычной LLM</h1>
        <p className="mt-1 text-sm text-slate-600">
          Одни и те же вопросы (причина, «хочет купить», «не беспокоить», срочность) на размеченном наборе синтетических диалогов. Решение после ответов модели принимает один и тот же
          код политики магазина. Данные — TEST DATA, написаны нами, не реальные покупатели.
        </p>
      </header>
      <EvalClient />
    </div>
  );
}
