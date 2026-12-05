"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { api, errorText } from "@/lib/client/api";
import { formatDateTime, formatMoney } from "@/lib/client/format";
import { Button, Card, ErrorBox, Notice, SourceBadge, Spinner, cx } from "@/components/ui";
import type { AssistantTurn } from "@/lib/server/agent/assistant";
import type { TenantResponse } from "@/components/site-header";

type ChatMessage = { role: "user" | "assistant"; content: string; at: string };

const SUGGESTIONS: Record<string, string[]> = {
  default: [
    "Нужен букет для мамы до 5000 ₽ к 19:00 сегодня, без лилий",
    "Что-нибудь нежное в подарок коллеге, бюджет 4000, доставка завтра к 12:00",
    "Хочу самый эффектный букет, деньги не главное",
  ],
  bakery: ["Торт на день рождения на 8 человек к субботе 15:00, без орехов, до 3000 ₽", "Набор пирожных к чаю сегодня к 18:00"],
};

export function AssistantClient() {
  const router = useRouter();
  const [tenant, setTenant] = useState<TenantResponse["current"] | null>(null);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [turn, setTurn] = useState<AssistantTurn | null>(null);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [choosing, setChoosing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    api<TenantResponse>("/api/tenant").then((t) => setTenant(t.current)).catch((e) => setError(errorText(e)));
    // The measured session starts when the chat opens — the same moment the baseline shop starts its session.
    api<{ conversationId: string }>("/api/agent/start", { body: {} })
      .then((r) => setConversationId(r.conversationId))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages, turn]);

  async function send(text: string) {
    const message = text.trim();
    if (!message || sending) return;
    setSending(true);
    setError(null);
    setMessages((m) => [...m, { role: "user", content: message, at: new Date().toISOString() }]);
    setInput("");
    try {
      const t = await api<AssistantTurn>("/api/agent/message", { body: { conversationId, message } });
      setConversationId(t.conversationId);
      setMessages(t.messages);
      setTurn(t);
    } catch (e) {
      setError(errorText(e));
      setMessages((m) => m.slice(0, -1));
      setInput(message);
    } finally {
      setSending(false);
    }
  }

  async function choose(sku: string) {
    if (!conversationId) return;
    setChoosing(sku);
    setError(null);
    try {
      const r = await api<{ promiseId: string }>("/api/promises", { body: { conversationId, sku } });
      router.push(`/promise/${r.promiseId}`);
    } catch (e) {
      setError(errorText(e));
      setChoosing(null);
    }
  }

  function reset() {
    setConversationId(null);
    api<{ conversationId: string }>("/api/agent/start", { body: {} })
      .then((r) => setConversationId(r.conversationId))
      .catch(() => undefined);
    setMessages([]);
    setTurn(null);
    setError(null);
  }

  const tz = tenant?.timezone ?? "Europe/Moscow";
  const suggestions = tenant?.businessType?.toLowerCase().includes("пекар") || tenant?.id?.includes("bakery") ? SUGGESTIONS.bakery : SUGGESTIONS.default;
  const llmMissing = tenant?.llm.status === "MISSING";

  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_340px]">
      <div className="flex min-h-[70vh] flex-col rounded-xl border border-slate-200 bg-white shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-4 py-3">
          <div>
            <h1 className="text-lg font-semibold">AI-ассистент {tenant ? `· ${tenant.name}` : ""}</h1>
            <p className="text-xs text-slate-500">Опишите задачу словами — ассистент уточнит, подберёт товары из каталога и соберёт обещание. Цены, наличие и суммы берутся только из каталога, не из модели.</p>
          </div>
          <div className="flex items-center gap-2">
            {tenant && <SourceBadge source={tenant.llm.status === "LIVE" ? "LLM" : tenant.llm.status === "MOCK" ? "SIMULATED" : "ERROR"}>{tenant.llm.label}</SourceBadge>}
            <Button variant="secondary" onClick={reset} disabled={sending}>
              Новый диалог
            </Button>
          </div>
        </div>

        <div className="flex-1 space-y-3 overflow-y-auto px-4 py-4" aria-live="polite">
          {llmMissing && (
            <Notice tone="warn">
              Языковая модель не подключена ({tenant?.llm.label}). Ассистент не будет имитировать ответы — задайте LLM_PROVIDER и ключ в серверном .env (см. README). Обычный магазин работает: <Link className="underline" href="/shop">/shop</Link>
            </Notice>
          )}
          {messages.length === 0 && (
            <div className="space-y-3">
              <p className="text-sm text-slate-700">{tenant?.greeting ?? "Здравствуйте! Чем помочь?"}</p>
              <div className="flex flex-wrap gap-2">
                {suggestions.map((s) => (
                  <button key={s} onClick={() => send(s)} disabled={sending} className="rounded-full border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-left text-xs text-indigo-800 hover:bg-indigo-100 disabled:opacity-50">
                    {s}
                  </button>
                ))}
              </div>
            </div>
          )}
          {messages.map((m, i) => (
            <div key={i} className={cx("flex", m.role === "user" ? "justify-end" : "justify-start")}>
              <div className={cx("max-w-[85%] whitespace-pre-wrap rounded-2xl px-3 py-2 text-sm", m.role === "user" ? "bg-indigo-600 text-white" : "bg-slate-100 text-slate-900")}>{m.content}</div>
            </div>
          ))}
          {sending && (
            <div className="flex items-center gap-2 text-sm text-slate-500">
              <Spinner /> Модель разбирает запрос и ищет в каталоге…
            </div>
          )}

          {turn && turn.kind === "OFFERS" && turn.offers.length > 0 && (
            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {turn.offers.map((o) => (
                <div key={o.sku} className={cx("flex flex-col rounded-xl border p-3", o.rank === 1 ? "border-indigo-400 ring-2 ring-indigo-100" : "border-slate-200")}>
                  <div className="flex items-start justify-between gap-2">
                    <div className="font-semibold">{o.name}</div>
                    {o.rank === 1 && <span className="rounded bg-indigo-600 px-1.5 py-0.5 text-[10px] font-bold text-white">ЛУЧШИЙ</span>}
                  </div>
                  <div className="mt-1 text-xs text-slate-500">{o.category}</div>
                  <dl className="mt-2 space-y-1 text-sm">
                    <div className="flex justify-between">
                      <dt className="text-slate-500">Товар{o.quantity > 1 ? ` ×${o.quantity}` : ""}</dt>
                      <dd>{formatMoney(o.priceMinor * o.quantity)}</dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-slate-500">{o.delivery.name}</dt>
                      <dd>{o.delivery.priceMinor ? formatMoney(o.delivery.priceMinor) : "бесплатно"}</dd>
                    </div>
                    <div className="flex justify-between font-semibold">
                      <dt>Итого</dt>
                      <dd>{formatMoney(o.totalMinor)}</dd>
                    </div>
                    <div className="flex justify-between text-xs">
                      <dt className="text-slate-500">Прогноз доставки</dt>
                      <dd>{formatDateTime(o.delivery.etaIso, tz)}</dd>
                    </div>
                  </dl>
                  <div className="mt-2 flex flex-wrap gap-1">
                    <span className={cx("rounded px-1.5 py-0.5 text-[11px]", o.meetsDeadline ? "bg-emerald-50 text-emerald-700" : "bg-rose-50 text-rose-700")}>{o.meetsDeadline ? "успевает к сроку" : "не успевает к сроку"}</span>
                    <span className={cx("rounded px-1.5 py-0.5 text-[11px]", o.withinBudget ? "bg-emerald-50 text-emerald-700" : "bg-amber-50 text-amber-700")}>{o.withinBudget ? "в бюджете" : "выше бюджета"}</span>
                    <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-600">в наличии: {o.stock}</span>
                  </div>
                  {o.reason && (
                    <p className="mt-2 text-xs text-slate-700">
                      <SourceBadge source="LLM">почему</SourceBadge> {o.reason}
                    </p>
                  )}
                  {o.tradeoffs.length > 0 && <ul className="mt-1 list-disc pl-4 text-xs text-slate-500">{o.tradeoffs.map((t, i) => <li key={i}>{t}</li>)}</ul>}
                  {o.safetyNote && <p className="mt-2 rounded bg-amber-50 px-2 py-1 text-xs text-amber-800">⚠ {o.safetyNote}</p>}
                  <Button className="mt-3" onClick={() => choose(o.sku)} loading={choosing === o.sku} disabled={choosing !== null}>
                    Собрать обещание
                  </Button>
                </div>
              ))}
            </div>
          )}
          <div ref={endRef} />
        </div>

        <div className="border-t border-slate-200 p-3">
          <ErrorBox error={error} />
          <form
            className="mt-2 flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              send(input);
            }}
          >
            <label htmlFor="msg" className="sr-only">
              Сообщение
            </label>
            <input id="msg" className="input" placeholder="Например: букет до 5000 ₽ к 19:00, без лилий" value={input} onChange={(e) => setInput(e.target.value)} disabled={sending} maxLength={2000} autoComplete="off" />
            <Button type="submit" loading={sending} disabled={!input.trim()}>
              Отправить
            </Button>
          </form>
        </div>
      </div>

      <aside className="space-y-4">
        <Card title="Что понял агент" actions={turn ? <SourceBadge source="LLM">structured output</SourceBadge> : null}>
          {!turn ? (
            <p className="text-sm text-slate-500">Здесь появится разбор запроса: цель, бюджет, срок, ограничения. Это видно, чтобы проверить модель — она не назначает цены и статусы.</p>
          ) : (
            <dl className="space-y-1.5 text-sm">
              <Row k="Цель" v={turn.intent.goal ?? "—"} />
              <Row k="Категория" v={turn.intent.category ?? "—"} />
              <Row k="Бюджет" v={turn.derived.budgetMinor !== null ? formatMoney(turn.derived.budgetMinor) : "не указан"} />
              <Row k="Срок" v={turn.derived.deadlineIso ? formatDateTime(turn.derived.deadlineIso, tz) : turn.intent.deadlineText ?? "не указан"} />
              <Row k="Приоритет" v={turn.intent.priority} />
              <Row k="Количество" v={String(turn.derived.quantity)} />
              {turn.intent.requiredAttributes.length > 0 && <Row k="Нужно" v={turn.intent.requiredAttributes.join(", ")} />}
              {turn.intent.forbiddenAttributes.length > 0 && <Row k="Исключить" v={turn.intent.forbiddenAttributes.join(", ")} />}
            </dl>
          )}
          {turn && turn.derived.warnings.length > 0 && (
            <div className="mt-3 space-y-1">
              {turn.derived.warnings.map((w, i) => (
                <Notice key={i} tone="warn">
                  {w}
                </Notice>
              ))}
            </div>
          )}
          {turn && turn.unverifiableClaims.length > 0 && (
            <div className="mt-3">
              <Notice tone="warn">Не можем гарантировать: {turn.unverifiableClaims.join("; ")}</Notice>
            </div>
          )}
        </Card>
        {turn && turn.rejected.length > 0 && (
          <Card title={`Отсеяно сервером (${turn.rejected.length})`}>
            <ul className="space-y-1 text-xs text-slate-600">
              {turn.rejected.slice(0, 12).map((r) => (
                <li key={r.sku}>
                  <span className="font-medium">{r.name}</span> — {r.reason}
                </li>
              ))}
            </ul>
          </Card>
        )}
        <Card title="Границы автономии">
          <ul className="list-disc space-y-1 pl-4 text-xs text-slate-600">
            <li>Агент сам: понимает запрос, уточняет, подбирает из каталога, объясняет выбор.</li>
            <li>Только покупатель: подтверждает условия и оплачивает на странице ЮKassa.</li>
            <li>Платёж создаёт сервер через MCP ЮKassa после согласия; «оплачено» — только при статусе succeeded.</li>
          </ul>
        </Card>
      </aside>
    </div>
  );
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex justify-between gap-3">
      <dt className="text-slate-500">{k}</dt>
      <dd className="text-right font-medium text-slate-800">{v}</dd>
    </div>
  );
}
