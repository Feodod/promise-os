import Link from "next/link";
import { HomeStatus } from "./home-status";

export default function Home() {
  return (
    <div className="space-y-8">
      <section className="rounded-2xl bg-gradient-to-br from-indigo-700 to-violet-700 px-6 py-10 text-white shadow">
        <p className="text-xs font-semibold uppercase tracking-widest text-indigo-200">Хакатон MCP ЮKassa · трек «Интегратор»</p>
        <h1 className="mt-2 text-3xl font-black sm:text-4xl">PROMISE.OS — агент, который выполняет обещания магазина</h1>
        <p className="mt-3 max-w-3xl text-indigo-100">
          Покупатель пишет задачу словами: «букет маме до 5000 ₽ к 19:00, без лилий». Языковая модель понимает намерение, сервер подбирает товары из реального каталога, собирает проверяемое обещание
          (состав, сумма, срок), покупатель явно соглашается — и только тогда платёж создаётся через MCP ЮKassa. После оплаты агент следит за исполнением и спасает срок в рамках политики магазина.
        </p>
        <div className="mt-6 flex flex-wrap gap-3">
          <Link href="/assistant" className="rounded-lg bg-white px-4 py-2 text-sm font-semibold text-indigo-700 hover:bg-indigo-50">
            Купить с AI-ассистентом
          </Link>
          <Link href="/shop" className="rounded-lg bg-indigo-500/40 px-4 py-2 text-sm font-semibold text-white ring-1 ring-white/40 hover:bg-indigo-500/60">
            Обычный магазин (контрольная группа)
          </Link>
          <Link href="/merchant" className="rounded-lg px-4 py-2 text-sm font-semibold text-white underline-offset-4 hover:underline">
            Mission Control для сотрудника →
          </Link>
        </div>
      </section>

      <HomeStatus />

      <section className="grid gap-4 md:grid-cols-3">
        <Feature title="Что делает агент сам" items={["Разбирает запрос (LLM, structured output)", "Задаёт уточнение, если не хватает данных", "Подбирает и ранжирует товары из каталога", "Следит за доставкой и применяет спасение срока в пределах rescue-бюджета"]} />
        <Feature title="Что подтверждает человек" items={["Покупатель — условия обещания и оплату на странице ЮKassa", "Сотрудник — доплаты сверх лимита и любые изменения товара", "Сотрудник — каждый возврат (create_refund)", "Сотрудник — сверку платежа с неизвестным исходом"]} />
        <Feature title="Чего модель не делает никогда" items={["Не назначает цены, остатки и суммы", "Не создаёт платежи и не меняет статусы", "Не считает заказ оплаченным без succeeded от ЮKassa", "Не видит токен MCP — он только на сервере"]} />
      </section>

      <section className="rounded-xl border border-slate-200 bg-white p-5">
        <h2 className="text-lg font-semibold">Как подключить другой магазин без доработки кода</h2>
        <ol className="mt-3 list-decimal space-y-1 pl-5 text-sm text-slate-700">
          <li>
            Мастер <Link href="/merchant/setup" className="text-indigo-700 underline">«Подключение»</Link>: профиль, способы доставки, политика (rescue-бюджет, кто одобряет), настройки чеков.
          </li>
          <li>Импорт каталога CSV/JSON с проверкой каждой строки.</li>
          <li>Токен MCP ЮKassa магазина — хранится на сервере в зашифрованном виде; проверка через tools/list.</li>
          <li>Без токена магазин честно работает как DEMO / NO LIVE PAYMENT.</li>
        </ol>
        <p className="mt-3 text-xs text-slate-500">Второй демо-магазин («Пекарня») настроен только конфигурацией — переключите магазин в шапке.</p>
      </section>
    </div>
  );
}

function Feature({ title, items }: { title: string; items: string[] }) {
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4">
      <h3 className="font-semibold">{title}</h3>
      <ul className="mt-2 list-disc space-y-1 pl-4 text-sm text-slate-700">
        {items.map((i) => (
          <li key={i}>{i}</li>
        ))}
      </ul>
    </div>
  );
}
