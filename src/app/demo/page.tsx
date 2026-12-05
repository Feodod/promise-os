import Link from "next/link";

export const metadata = { title: "Демо-сценарий — PROMISE.OS" };

const STEPS: { title: string; body: string; href?: string; source: string }[] = [
  { title: "1. Статус интеграций", body: "Mission Control → «Проверить MCP (tools/list)». Показываем, какие инструменты MCP ЮKassa реально обнаружены, и метку LLM.", href: "/merchant", source: "LIVE MCP" },
  { title: "2. Обычный магазин", body: "Пройти покупку через каталог: категория → товар → корзина → доставка → оформление. Все действия считаются для сравнения.", href: "/shop", source: "LIVE APP" },
  { title: "3. AI-ассистент", body: "«Нужен букет для мамы до 5000 ₽ к 19:00 сегодня, без лилий». Показать разбор намерения (LLM), отсеянные сервером товары и 1–3 варианта.", href: "/assistant", source: "LLM" },
  { title: "4. Обещание и согласие", body: "Карточка с составом, суммой, сроком и хешем условий. Покупатель вводит email для чека и явно соглашается.", source: "HUMAN" },
  { title: "5. Оплата через MCP", body: "Сервер вызывает create_payment (сумма, описание с кодом PO-…, чек). Покупатель платит тестовой картой на странице ЮKassa. Статус проверяется get_payment; «Оплачено» — только succeeded.", source: "LIVE MCP" },
  { title: "6. Сложный кейс: задержка", body: "На карточке (панель сотрудника): «Задержка · +450 ₽» — Policy Engine разрешает, агент сам меняет курьера. «+650 ₽» на новом заказе — эскалация, сотрудник одобряет.", source: "SIMULATED" },
  { title: "7. Возврат", body: "Запросить возврат → сотрудник одобряет → create_refund через MCP (если доступен в tools/list), иначе — инструкция для ЛК.", source: "HUMAN" },
  { title: "8. Новый клиент без кода", body: "Переключить магазин на «Пекарню» в шапке или создать новый в мастере подключения, импортировать CSV.", href: "/merchant/setup", source: "LIVE APP" },
  { title: "9. Эффект", body: "Аналитика: N сессий по режимам, медианы времени до оплаты и числа действий, методика. ROI — отдельно, как модельная оценка.", href: "/merchant/analytics", source: "TEST DATA" },
];

export default function DemoPage() {
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-bold">Демо-сценарий (5–7 минут)</h1>
      <p className="text-sm text-slate-600">
        Порядок показа для защиты. Метки показывают, что реально (LIVE MCP / LIVE APP), что делает человек (HUMAN), где работает модель (LLM) и что симулировано (SIMULATED).
      </p>
      <ol className="grid gap-3 md:grid-cols-2">
        {STEPS.map((s) => (
          <li key={s.title} className="rounded-xl border border-slate-200 bg-white p-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="font-semibold">{s.title}</h2>
              <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-bold uppercase text-slate-600">{s.source}</span>
            </div>
            <p className="mt-1 text-sm text-slate-700">{s.body}</p>
            {s.href && (
              <Link href={s.href} className="mt-2 inline-block text-sm text-indigo-700 hover:underline">
                Открыть →
              </Link>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}
