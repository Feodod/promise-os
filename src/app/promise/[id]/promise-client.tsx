"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { api, errorText, ApiClientError } from "@/lib/client/api";
import { formatDateTime, formatMoney, formatTime } from "@/lib/client/format";
import { Button, Card, Empty, ErrorBox, Loading, Notice, PaymentStateBadge, SourceBadge, StatusBadge, cx } from "@/components/ui";
import type { PromiseView } from "@/lib/server/views";
import { REFUND_STATE_LABEL } from "@/app/merchant/_components/types";

type RecoveryOptionView = {
  id: string;
  label: string;
  action: string;
  etaIso: string;
  extraCostMinor: number;
  changesItem?: boolean;
  verdict?: { decision: string; summary: string; checks: { name: string; pass: boolean; detail: string }[] };
};
type ProposalView = {
  options?: RecoveryOptionView[];
  llm?: { selectedOptionId: string | null; reason: string } | null;
  llmNote?: string | null;
  selectedOptionId?: string | null;
  refundId?: string;
  amountMinor?: number;
  reason?: string;
};

const POLL_STEPS = [2000, 3000, 5000, 8000, 13000, 20000];
const TERMINAL = ["FULFILLED", "FAILED", "CANCELLED"];

type PaymentAttemptView = PromiseView["payments"][number];
type StaffPaymentBody = { type: "confirm_not_created" } | { type: "adopt"; externalPaymentId: string } | { type: "cancel_mismatch" };

/**
 * What staff may do about the active payment attempt. Mirrors staffResolvePayment: the Promise must still wait
 * for a payment decision (PAYMENT_PENDING / AWAITING_HUMAN), otherwise every resolve returns 409.
 *  - «Платёж не создан» only for OUTCOME_UNKNOWN with no provider payment id and no provider status:
 *    a known provider payment must never unlock a second create_payment.
 *  - MANUAL_REVIEW means several provider payments with this code were found: staff adopt one of them by id.
 *  - CREATING is normally a request in flight: staff can only re-check it; the server recovers a stale one.
 */
export function staffPaymentOptions(promiseStatus: string, attempt: Pick<PaymentAttemptView, "attemptState" | "externalPaymentId" | "providerStatus"> | null | undefined) {
  if (!attempt || (promiseStatus !== "PAYMENT_PENDING" && promiseStatus !== "AWAITING_HUMAN")) return null;
  const s = attempt.attemptState;
  if (!["CREATING", "OUTCOME_UNKNOWN", "MANUAL_REVIEW", "MISMATCH"].includes(s)) return null;
  const providerPaymentKnown = Boolean(attempt.externalPaymentId || attempt.providerStatus);
  return {
    checkCreating: s === "CREATING",
    confirmNotCreated: s === "OUTCOME_UNKNOWN" && !providerPaymentKnown,
    adopt: s === "OUTCOME_UNKNOWN" || s === "MANUAL_REVIEW",
    cancelMismatch: s === "MISMATCH",
  };
}

/**
 * live: create_payment/get_payment found by tools/list.
 * mcp_unavailable: a token is configured but tools/list failed or has not run yet — no demo order (the server refuses it);
 *   «Создать платёж» re-runs tools/list on the server and fails with a clear message if MCP is still down.
 * no_mcp: no token, or a successful tools/list proved the payment tools are missing — the demo path applies.
 */
export function checkoutMode(caps: Pick<PromiseView["capabilities"], "liveCheckout" | "configured" | "status">): "live" | "mcp_unavailable" | "no_mcp" {
  if (caps.liveCheckout) return "live";
  if (caps.configured && caps.status !== "MISSING_TOOLS") return "mcp_unavailable";
  return "no_mcp";
}

export function PromiseClient({ id }: { id: string }) {
  const [view, setView] = useState<PromiseView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Which action produced `error`: staff payment decisions show it inside the staff panel.
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [pollTick, setPollTick] = useState(0);
  const pollIdx = useRef(0);

  const load = useCallback(async () => {
    try {
      setView(await api<PromiseView>(`/api/promises/${id}`));
      setLoadError(null);
    } catch (e) {
      setLoadError(errorText(e));
    }
  }, [id]);

  useEffect(() => {
    let alive = true;
    api<PromiseView>(`/api/promises/${id}`)
      .then((v) => {
        if (alive) setView(v);
      })
      .catch((e) => {
        if (alive) setLoadError(errorText(e));
      });
    return () => {
      alive = false;
    };
  }, [id]);

  const status = view?.promise.status;
  // PENDING: the buyer pays on the YooKassa page. CREATING: create_payment is in flight — the status endpoint
  // also recovers an attempt stuck there (never sent → released, sent → reconciliation), so it is polled too.
  const activePending = view?.payments.some((p) => p.active && (p.attemptState === "PENDING" || p.attemptState === "CREATING")) ?? false;

  // Payment status polling with backoff (get_payment via server).
  useEffect(() => {
    if (status !== "PAYMENT_PENDING" || !activePending) {
      pollIdx.current = 0;
      return;
    }
    const delay = POLL_STEPS[Math.min(pollIdx.current, POLL_STEPS.length - 1)];
    const t = setTimeout(async () => {
      pollIdx.current += 1;
      if (document.visibilityState === "visible") {
        try {
          setView(await api<PromiseView>(`/api/payments/${id}/status`));
        } catch (e) {
          setError(errorText(e));
        }
      }
      setPollTick((x) => x + 1);
    }, delay);
    return () => clearTimeout(t);
  }, [id, status, activePending, pollTick]);

  // Light refresh in other live states (timeline updates from staff actions). Also while a payment
  // attempt waits for reconciliation (OUTCOME_UNKNOWN / MANUAL_REVIEW / MISMATCH), so the
  // staff resolution shows up without a manual click.
  useEffect(() => {
    if (!status || TERMINAL.includes(status) || (status === "PAYMENT_PENDING" && activePending)) return;
    const t = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, 8000);
    return () => clearInterval(t);
  }, [status, activePending, load]);

  async function act<T>(key: string, fn: () => Promise<T>, after?: (r: T) => void) {
    setBusy(key);
    setError(null);
    setErrorKey(null);
    try {
      const r = await fn();
      if (after) after(r);
      else await load();
    } catch (e) {
      setError(errorText(e));
      setErrorKey(key);
      if (e instanceof ApiClientError && e.status === 409) await load();
    } finally {
      setBusy(null);
    }
  }

  if (loadError && !view) return <ErrorBox error={loadError} onRetry={load} />;
  if (!view) return <Loading />;

  const { promise: p, merchant, capabilities: caps } = view;
  const tz = merchant.timezone;
  const isDemoOrder = p.paymentMode === "DEMO_NO_PAYMENT";
  const pendingAction = view.actions.find((a) => a.status === "AWAITING_HUMAN" && a.actionType === "recovery");
  const mode = checkoutMode(caps);
  const staffError = errorKey?.startsWith("staff-") ? error : null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <Link href={p.mode === "BASELINE" ? "/shop" : "/assistant"} className="text-sm text-indigo-700 hover:underline">
          ← {p.mode === "BASELINE" ? "в магазин" : "к ассистенту"}
        </Link>
        <h1 className="text-xl font-bold">
          Обещание {p.code} <span className="font-normal text-slate-500">· {merchant.name}</span>
        </h1>
        <StatusBadge status={p.status} />
        <SourceBadge source={p.mode === "BASELINE" ? "LIVE_APP" : "LLM"}>{p.mode === "BASELINE" ? "обычный магазин" : "PROMISE.OS AI"}</SourceBadge>
        {isDemoOrder ? (
          <SourceBadge source="DEMO">DEMO / NO LIVE PAYMENT</SourceBadge>
        ) : mode === "live" ? (
          <SourceBadge source="LIVE_MCP">оплата через MCP ЮKassa</SourceBadge>
        ) : mode === "mcp_unavailable" ? (
          <SourceBadge source="DEMO">MCP ЮKassa временно недоступен</SourceBadge>
        ) : (
          <SourceBadge source="DEMO">MCP не подключён</SourceBadge>
        )}
        <Button variant="ghost" className="ml-auto" onClick={load}>
          Обновить
        </Button>
      </div>
      <ErrorBox error={staffError ? null : error} />

      <div className="grid gap-4 lg:grid-cols-[1fr_380px]">
        <div className="space-y-4">
          <TermsCard view={view} />
          {p.status === "READY_FOR_APPROVAL" && (
            <ConsentForm
              view={view}
              busy={busy}
              onApprove={(body) => act("approve", () => api<PromiseView>(`/api/promises/${id}/approve`, { body }), setView)}
              onCancel={() => act("cancel", () => api<PromiseView>(`/api/promises/${id}/cancel`, { body: {} }), setView)}
            />
          )}
          {(p.status === "APPROVED" || p.status === "PAYMENT_PENDING") && (
            <PaymentPanel
              view={view}
              busy={busy}
              onPay={() => act("pay", () => api<{ view: PromiseView }>(`/api/payments/create`, { body: { promiseId: id } }), (r) => setView(r.view))}
              onCheck={() => act("check", () => api<PromiseView>(`/api/payments/${id}/status?force=1`), setView)}
              onDemo={() => act("demo", () => api<PromiseView>(`/api/promises/${id}/demo-order`, { body: {} }), setView)}
              onCancel={() => act("cancel", () => api<PromiseView>(`/api/promises/${id}/cancel`, { body: {} }), setView)}
            />
          )}
          <DeliveryCard view={view} />
          <ActionsCard
            view={view}
            busy={busy}
            onDecide={(actionId, decision) => act("rec-" + decision, () => api<PromiseView>(`/api/promises/${id}/recovery/apply`, { body: { actionId, decision } }), setView)}
            onRefundDecide={(refundId, decision) => act("ref-" + decision, () => api(`/api/merchant/refunds/${refundId}/decide`, { body: { decision } }))}
          />
          <RefundCard view={view} busy={busy} onRequest={(amountMinor, reason) => act("refund", () => api<PromiseView>(`/api/promises/${id}/refund-request`, { body: { amountMinor, reason } }), setView)} />
        </div>

        <div className="space-y-4">
          {view.asStaff && (
            <StaffPanel
              view={view}
              busy={busy}
              hasPendingAction={Boolean(pendingAction)}
              error={staffError}
              onDelay={(altExtraCostMinor) =>
                act("delay-" + altExtraCostMinor, () => api<PromiseView>(`/api/demo/delivery-event`, { body: { promiseId: id, type: "delay", delayMinutesAfterDeadline: 35, altExtraCostMinor } }), setView)
              }
              onDelivered={() => act("delivered", () => api<PromiseView>(`/api/demo/delivery-event`, { body: { promiseId: id, type: "delivered" } }), setView)}
              onResolve={(body) => act("staff-" + body.type, () => api(`/api/merchant/payments/resolve`, { body: { promiseId: id, ...body } }))}
              onCheckPayment={() => act("staff-check", () => api<PromiseView>(`/api/payments/${id}/status?force=1`), setView)}
            />
          )}
          <TimelineCard view={view} tz={tz} />
          {view.asStaff && <TraceCard view={view} tz={tz} />}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */

function TermsCard({ view }: { view: PromiseView }) {
  const { promise: p, merchant } = view;
  const t = p.terms;
  return (
    <Card
      title="Условия обещания"
      actions={
        <span className="font-mono text-[11px] text-slate-400">
          v{p.termsVersion} · {p.termsHash.slice(0, 12)}
        </span>
      }
    >
      {p.goal && <p className="mb-3 text-sm text-slate-700">Задача: «{p.goal}»</p>}
      <table className="w-full text-sm">
        <tbody>
          {t.items.map((i) => (
            <tr key={i.sku} className="border-b border-slate-100">
              <td className="py-1.5">
                {i.title} <span className="text-xs text-slate-400">{i.sku}</span>
              </td>
              <td className="py-1.5 text-right text-slate-500">
                {i.quantity} × {formatMoney(i.unitPriceMinor)}
              </td>
              <td className="py-1.5 text-right">{formatMoney(i.lineTotalMinor)}</td>
            </tr>
          ))}
          <tr className="border-b border-slate-100">
            <td className="py-1.5">
              Доставка: {t.deliveryOption.name} <span className="text-xs text-slate-400">({t.deliveryOption.provider})</span>
            </td>
            <td />
            <td className="py-1.5 text-right">{formatMoney(t.deliveryOption.priceMinor)}</td>
          </tr>
          <tr>
            <td className="py-2 font-semibold">Итого к оплате</td>
            <td />
            <td className="py-2 text-right text-lg font-bold">{formatMoney(p.amountMinor)}</td>
          </tr>
        </tbody>
      </table>
      <dl className="mt-2 grid gap-2 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-xs text-slate-500">Срок (обещание)</dt>
          <dd className="font-medium">{p.deadlineAt ? `${formatDateTime(p.deadlineAt, merchant.timezone)}${t.deadlineText ? ` · «${t.deadlineText}»` : ""}` : "без жёсткого срока"}</dd>
        </div>
        <div>
          <dt className="text-xs text-slate-500">Прогноз доставки (не факт)</dt>
          <dd className="font-medium">{formatDateTime(p.delivery.etaIso, merchant.timezone)}</dd>
        </div>
        <div className="sm:col-span-2">
          <dt className="text-xs text-slate-500">Замена товара</dt>
          <dd>{t.substitutionPolicy}</dd>
        </div>
      </dl>
      {t.conditions.length > 0 && (
        <ul className="mt-2 list-disc space-y-0.5 pl-4 text-xs text-slate-600">
          {t.conditions.map((c, i) => (
            <li key={i}>{c}</li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function ConsentForm({ view, busy, onApprove, onCancel }: { view: PromiseView; busy: string | null; onApprove: (body: unknown) => void; onCancel: () => void }) {
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [address, setAddress] = useState("");
  const [recipientName, setRecipientName] = useState("");
  const [consent, setConsent] = useState(false);
  const receipts = view.merchant.receiptsEnabled;
  const contactOk = email.trim() !== "" || phone.trim() !== "";
  return (
    <Card title="Подтверждение условий" actions={<SourceBadge source="HUMAN">решение покупателя</SourceBadge>}>
      <form
        className="grid gap-3 sm:grid-cols-2"
        onSubmit={(e) => {
          e.preventDefault();
          onApprove({
            termsVersion: view.promise.termsVersion,
            termsHash: view.promise.termsHash,
            consent: true,
            contact: {
              email: email.trim() || undefined,
              phone: phone.replace(/\D/g, "") || undefined,
              address: address.trim(),
              recipientName: recipientName.trim() || undefined,
            },
          });
        }}
      >
        <div>
          <label className="label" htmlFor="email">
            Email для чека
          </label>
          <input id="email" type="email" className="input" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" autoComplete="email" />
        </div>
        <div>
          <label className="label" htmlFor="phone">
            или телефон (79001234567)
          </label>
          <input id="phone" type="tel" className="input" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="79001234567" autoComplete="tel" />
        </div>
        <div className="sm:col-span-2">
          <label className="label" htmlFor="address">
            Адрес доставки
          </label>
          <input id="address" className="input" required minLength={5} value={address} onChange={(e) => setAddress(e.target.value)} placeholder="Москва, ул. Примерная, 1, кв. 2" autoComplete="street-address" />
        </div>
        <div className="sm:col-span-2">
          <label className="label" htmlFor="recipient">
            Получатель (необязательно)
          </label>
          <input id="recipient" className="input" value={recipientName} onChange={(e) => setRecipientName(e.target.value)} />
        </div>
        <label className="flex items-start gap-2 text-sm sm:col-span-2">
          <input type="checkbox" className="mt-1" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
          <span>
            Я проверил(а) состав, сумму <b>{formatMoney(view.promise.amountMinor)}</b>, срок и условия замены и согласен(на) с ними.
            {receipts && " Чек придёт на указанный email или телефон (54-ФЗ)."}
          </span>
        </label>
        <div className="flex flex-wrap gap-2 sm:col-span-2">
          <Button type="submit" loading={busy === "approve"} disabled={!consent || address.trim().length < 5 || !contactOk || busy !== null}>
            Подтверждаю условия
          </Button>
          <Button type="button" variant="secondary" onClick={onCancel} loading={busy === "cancel"} disabled={busy !== null}>
            Отменить
          </Button>
        </div>
        {!contactOk && <p className="text-xs text-slate-500 sm:col-span-2">Укажите email или телефон — без них ЮKassa не сформирует чек.</p>}
      </form>
    </Card>
  );
}

export function PaymentPanel({
  view,
  busy,
  onPay,
  onCheck,
  onDemo,
  onCancel,
}: {
  view: PromiseView;
  busy: string | null;
  onPay: () => void;
  onCheck: () => void;
  onDemo: () => void;
  onCancel: () => void;
}) {
  const { promise: p, capabilities: caps, merchant } = view;
  const active = view.payments.find((x) => x.active);
  const mode = checkoutMode(caps);
  // An active recovery invoice (sales recovery) replaces the ordinary checkout: paying or cancelling here would be refused.
  const recovery = view.recoveryInvoice ?? null;
  return (
    <Card title="Оплата" actions={<SourceBadge source="LIVE_MCP">MCP ЮKassa</SourceBadge>}>
      {p.status === "APPROVED" && recovery && (
        <div className="space-y-3">
          {recovery.state === "INVOICE_SENT" ? (
            <>
              <p className="text-sm text-slate-700">
                Магазин выставил повторный счёт ЮKassa по этому заказу
                {recovery.amountMinor != null ? (
                  <>
                    {" "}
                    на <b>{formatMoney(recovery.amountMinor)}</b>
                  </>
                ) : null}
                {recovery.expiresAt ? <> — действует до {formatDateTime(recovery.expiresAt)}</> : null}. Оплатите его по ссылке: обычная оплата и отмена заказа недоступны, пока счёт действует.
              </p>
              {recovery.url ? (
                <a href={recovery.url} target="_blank" rel="noopener noreferrer" className="inline-flex rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-700">
                  Оплатить повторный счёт ↗
                </a>
              ) : (
                <Notice tone="warn">Ссылка на счёт не получена от ЮKassa — свяжитесь с магазином.</Notice>
              )}
              <p className="text-xs text-slate-500">Оплата будет подтверждена через ЮKassa (get_invoice + get_payment), после этого статус заказа обновится.</p>
            </>
          ) : (
            <Notice tone="warn">По заказу оформляется повторный счёт, магазин сверяет его с ЮKassa. Оплата и отмена заказа временно недоступны — свяжитесь с магазином.</Notice>
          )}
        </div>
      )}
      {p.status === "APPROVED" && !recovery && (
        <div className="space-y-3">
          {mode === "mcp_unavailable" ? (
            <>
              <Notice tone="warn">
                <b>MCP ЮKassa временно недоступен.</b> {caps.lastError ?? caps.message ?? "Проверка инструментов (tools/list) не прошла."} Платёж не имитируется, демо-заказ без оплаты для этого магазина недоступен.
              </Notice>
              <p className="text-sm text-slate-700">
                Можно повторить попытку: сервер заново проверит MCP ЮKassa и вызовет <code className="rounded bg-slate-100 px-1">create_payment</code> на <b>{formatMoney(p.amountMinor)}</b>, только если он доступен. Повторное нажатие не создаст второй платёж.
              </p>
              <div className="flex flex-wrap gap-2">
                <Button onClick={onPay} loading={busy === "pay"} disabled={busy !== null}>
                  Повторить попытку оплаты
                </Button>
                <Button variant="secondary" onClick={onCancel} loading={busy === "cancel"} disabled={busy !== null}>
                  Отменить
                </Button>
              </div>
            </>
          ) : mode === "live" ? (
            <>
              <p className="text-sm text-slate-700">
                После нажатия сервер вызовет <code className="rounded bg-slate-100 px-1">create_payment</code> через MCP ЮKassa на сумму <b>{formatMoney(p.amountMinor)}</b>. Повторное нажатие не создаст второй платёж.
              </p>
              <div className="flex flex-wrap gap-2">
                <Button onClick={onPay} loading={busy === "pay"} disabled={busy !== null}>
                  Создать платёж на {formatMoney(p.amountMinor)}
                </Button>
                <Button variant="secondary" onClick={onCancel} loading={busy === "cancel"} disabled={busy !== null}>
                  Отменить
                </Button>
              </div>
            </>
          ) : (
            <>
              <Notice tone="warn">
                <b>DEMO / NO LIVE PAYMENT.</b> Live-оплата недоступна: {caps.message ?? caps.lastError ?? "MCP ЮKassa не настроен (нет токена или create_payment/get_payment в tools/list)"}. Платёж не имитируется.
              </Notice>
              <div className="flex flex-wrap gap-2">
                {merchant.demoOrdersWithoutPayment && (
                  <Button variant="secondary" onClick={onDemo} loading={busy === "demo"} disabled={busy !== null}>
                    Оформить демо-заказ без оплаты
                  </Button>
                )}
                <Button variant="secondary" onClick={onCancel} loading={busy === "cancel"} disabled={busy !== null}>
                  Отменить
                </Button>
              </div>
              {merchant.demoOrdersWithoutPayment ? (
                <p className="text-xs text-slate-500">Демо-заказ никогда не получает статус «Оплачено» — он нужен только для репетиции контроля исполнения.</p>
              ) : (
                view.payments.length > 0 && (
                  <p className="text-xs text-slate-500">Для этого заказа уже была попытка оплаты через ЮKassa, поэтому демо-заказ без оплаты недоступен.</p>
                )
              )}
            </>
          )}
        </div>
      )}
      {p.status === "PAYMENT_PENDING" && active && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <PaymentStateBadge state={active.attemptState} />
            {active.externalPaymentId && <span className="font-mono text-xs text-slate-500">{active.externalPaymentId}</span>}
            {active.providerStatus && <span className="text-xs text-slate-500">ЮKassa: {active.providerStatus}</span>}
          </div>
          {active.confirmationUrl ? (
            <>
              <a href={active.confirmationUrl} target="_blank" rel="noopener noreferrer" className="inline-flex rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700">
                Оплатить на странице ЮKassa ↗
              </a>
              <p className="text-xs text-slate-500">Оплата проходит на защищённой странице ЮKassa. Эта страница сама проверяет статус через get_payment; «Оплачено» появится только при статусе succeeded.</p>
            </>
          ) : (
            <Notice tone="warn">
              {active.error ??
                (active.attemptState === "CREATING"
                  ? "Платёж создаётся в ЮKassa — страница сама проверит результат. Повторная оплата заблокирована, чтобы не создать дубль."
                  : "Результат создания платежа требует сверки — повторная оплата заблокирована, чтобы не создать дубль.")}
            </Notice>
          )}
          <Button variant="secondary" onClick={onCheck} loading={busy === "check"} disabled={busy !== null}>
            Проверить статус сейчас
          </Button>
          {active.lastCheckedAt && (
            <p className="text-xs text-slate-400">
              Последняя проверка: {formatTime(active.lastCheckedAt, merchant.timezone)} · проверок: {active.checkCount}
            </p>
          )}
        </div>
      )}
      {view.payments.length > 0 && (
        <details className="mt-3 text-xs">
          <summary className="cursor-pointer text-slate-500">Попытки оплаты ({view.payments.length})</summary>
          <ul className="mt-2 space-y-1">
            {view.payments.map((x) => (
              <li key={x.id} className="flex flex-wrap items-center gap-2">
                <PaymentStateBadge state={x.attemptState} /> {formatMoney(x.amountMinor)}
                {x.externalPaymentId && <span className="font-mono">{x.externalPaymentId}</span>}
                {x.error && <span className="text-rose-700">{x.error}</span>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </Card>
  );
}

function DeliveryCard({ view }: { view: PromiseView }) {
  const { promise: p, merchant } = view;
  // Only orders that really entered fulfillment: an explicit demo order or a confirmed (SUCCEEDED) payment.
  // AWAITING_HUMAN after a payment mismatch is not a delivery.
  const inFulfillment = p.paymentMode === "DEMO_NO_PAYMENT" || view.payments.some((x) => x.attemptState === "SUCCEEDED");
  if (!inFulfillment) return null;
  if (!["PAID", "FULFILLMENT_MONITORING", "AT_RISK", "RECOVERY_PROPOSED", "AWAITING_HUMAN", "FULFILLED", "FAILED"].includes(p.status)) return null;
  const late = Boolean(p.deadlineAt) && Date.parse(p.delivery.etaIso) > Date.parse(p.deadlineAt!);
  return (
    <Card title="Контроль исполнения" actions={<SourceBadge source="SIMULATED">курьер: демо-адаптер</SourceBadge>}>
      <dl className="grid gap-2 text-sm sm:grid-cols-3">
        <div>
          <dt className="text-xs text-slate-500">Служба</dt>
          <dd className="font-medium">{p.delivery.provider}</dd>
        </div>
        <div>
          <dt className="text-xs text-slate-500">{p.delivery.deliveredAt ? "Доставлено" : "Прогноз ETA"}</dt>
          <dd className={cx("font-medium", late && !p.delivery.deliveredAt && "text-rose-700")}>{formatDateTime(p.delivery.deliveredAt ?? p.delivery.etaIso, merchant.timezone)}</dd>
        </div>
        <div>
          <dt className="text-xs text-slate-500">Rescue-бюджет</dt>
          <dd className="font-medium">
            {formatMoney(p.rescueSpentMinor)} из {formatMoney(merchant.rescueBudgetMinor)}
          </dd>
        </div>
      </dl>
      <p className="mt-2 text-xs text-slate-500">Доставка в демо — симуляция (SIMULATED): реальной интеграции со службой доставки нет. «Исполнено» ставится только по событию «доставлено».</p>
    </Card>
  );
}

function ActionsCard({
  view,
  busy,
  onDecide,
  onRefundDecide,
}: {
  view: PromiseView;
  busy: string | null;
  onDecide: (actionId: string, d: "approve" | "reject") => void;
  onRefundDecide: (refundId: string, d: "approve" | "reject") => void;
}) {
  if (view.actions.length === 0) return null;
  const tz = view.merchant.timezone;
  return (
    <Card title="Решения агента и Policy Engine">
      <div className="space-y-3">
        {view.actions.map((a) => {
          const prop = a.proposal as ProposalView;
          const verdict = a.policyVerdict as { decision?: string; summary?: string } | null;
          const selected = prop.options?.find((o) => o.id === prop.selectedOptionId) ?? null;
          const approveBlocked = !selected
            ? "Ни один вариант не прошёл правила — одобрять нечего. Отклоните предложение: заказ останется под угрозой, можно запустить подбор заново или подтвердить доставку."
            : selected.verdict?.decision === "REJECT"
              ? "Выбранный вариант запрещён политикой или не спасает срок — его нельзя одобрить. Отклоните предложение."
              : selected.verdict?.decision === "REQUIRE_BUYER_CONSENT"
                ? "Вариант меняет товар или цену — нужно новое согласие покупателя, сотрудник не может одобрить его сам. Отклоните предложение."
                : null;
          return (
            <div key={a.id} className={cx("rounded-lg border p-3", a.status === "AWAITING_HUMAN" ? "border-violet-300 bg-violet-50/40" : "border-slate-200")}>
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <span className="font-semibold">{a.actionType === "recovery" ? "Спасение срока" : a.actionType === "refund" ? "Возврат" : a.actionType}</span>
                <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px]">{a.status}</span>
                {a.decision && <span className="rounded bg-indigo-50 px-1.5 py-0.5 text-[11px] text-indigo-800">{a.decision}</span>}
                <span className="ml-auto text-xs text-slate-400">{formatDateTime(a.createdAt, tz)}</span>
              </div>
              {verdict?.summary && <p className="mt-1 text-sm text-slate-700">{verdict.summary}</p>}
              {prop.options && (
                <ul className="mt-2 space-y-2">
                  {prop.options.map((o) => (
                    <li key={o.id} className={cx("rounded border bg-white px-2 py-1.5 text-xs", o.id === prop.selectedOptionId ? "border-indigo-300" : "border-slate-200")}>
                      <div className="flex flex-wrap items-center gap-2">
                        <b>{o.label}</b>
                        <span>ETA {formatDateTime(o.etaIso, tz)}</span>
                        <span>+{formatMoney(o.extraCostMinor)}</span>
                        {o.verdict && <span className="rounded bg-slate-100 px-1">{o.verdict.decision}</span>}
                        {o.id === prop.selectedOptionId && <span className="text-indigo-700">← выбран</span>}
                      </div>
                      {o.verdict && (
                        <ul className="mt-1 grid gap-0.5 sm:grid-cols-2">
                          {o.verdict.checks.map((c, i) => (
                            <li key={i} className={c.pass ? "text-emerald-700" : "text-rose-700"}>
                              {c.pass ? "✓" : "✗"} {c.detail}
                            </li>
                          ))}
                        </ul>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {prop.llm && (
                <p className="mt-2 text-xs text-slate-700">
                  <SourceBadge source="LLM">рекомендация</SourceBadge> {prop.llm.reason}
                </p>
              )}
              {prop.llmNote && <p className="mt-1 text-xs text-amber-700">{prop.llmNote}</p>}
              {a.actionType === "refund" && prop.amountMinor !== undefined && (
                <p className="mt-1 text-sm">
                  {formatMoney(prop.amountMinor)} — «{prop.reason}»
                </p>
              )}
              {a.status === "AWAITING_HUMAN" && view.asStaff && a.actionType === "recovery" && (
                <div className="mt-3 space-y-2">
                  <div className="flex flex-wrap gap-2">
                    {!approveBlocked && (
                      <Button onClick={() => onDecide(a.id, "approve")} loading={busy === "rec-approve"} disabled={busy !== null}>
                        Одобрить вариант
                      </Button>
                    )}
                    <Button variant="secondary" onClick={() => onDecide(a.id, "reject")} loading={busy === "rec-reject"} disabled={busy !== null}>
                      Отклонить
                    </Button>
                  </div>
                  {approveBlocked ? (
                    <p className="text-xs text-amber-700">{approveBlocked}</p>
                  ) : (
                    <p className="text-xs text-slate-500">При одобрении Policy Engine перепроверит вариант на текущий момент: если срок уже не спасти, применение будет отклонено.</p>
                  )}
                </div>
              )}
              {a.status === "AWAITING_HUMAN" && view.asStaff && a.actionType === "refund" && prop.refundId && (
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button
                    onClick={() => {
                      if (confirm(`Одобрить возврат ${formatMoney(prop.amountMinor ?? 0)}? Будет вызван create_refund через MCP ЮKassa, если он доступен.`)) onRefundDecide(prop.refundId!, "approve");
                    }}
                    loading={busy === "ref-approve"}
                    disabled={busy !== null}
                  >
                    Одобрить возврат
                  </Button>
                  <Button variant="secondary" onClick={() => onRefundDecide(prop.refundId!, "reject")} loading={busy === "ref-reject"} disabled={busy !== null}>
                    Отклонить
                  </Button>
                </div>
              )}
              {a.status === "AWAITING_HUMAN" && !view.asStaff && <p className="mt-2 text-xs text-violet-700">Ждёт решения сотрудника магазина.</p>}
            </div>
          );
        })}
      </div>
    </Card>
  );
}

export function RefundCard({ view, busy, onRequest }: { view: PromiseView; busy: string | null; onRequest: (amountMinor: number, reason: string) => void }) {
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const r = view.refundable;
  if (!r.paymentId && view.refunds.length === 0) return null;
  const parsed = amount.trim() === "" ? r.availableMinor : Math.round(Number(amount.replace(",", ".")) * 100);
  const valid = Number.isFinite(parsed) && parsed > 0 && parsed <= r.availableMinor && reason.trim().length >= 3;
  return (
    <Card title="Возвраты" actions={<SourceBadge source="HUMAN">только с одобрения сотрудника</SourceBadge>}>
      <p className="text-sm text-slate-600">
        Оплачено {formatMoney(r.paidMinor)}, в возвратах {formatMoney(r.refundedMinor)}, доступно {formatMoney(r.availableMinor)}.
      </p>
      {view.refunds.length > 0 && (
        <ul className="mt-2 space-y-1 text-sm">
          {view.refunds.map((x) => (
            <li key={x.id} className="flex flex-wrap gap-2">
              <span className="rounded bg-slate-100 px-1.5 text-xs">{REFUND_STATE_LABEL[x.state] ?? x.state}</span> {formatMoney(x.amountMinor)} — {x.reason}
              {x.externalRefundId && <span className="font-mono text-xs">{x.externalRefundId}</span>}
              {x.error && <span className="text-xs text-amber-700">{x.error}</span>}
            </li>
          ))}
        </ul>
      )}
      {r.inProgress && (
        <div className="mt-3">
          <Notice tone="info">Предыдущий возврат ещё обрабатывается — новый запрос можно отправить после решения сотрудника или сверки с ЮKassa.</Notice>
        </div>
      )}
      {r.availableMinor > 0 && (
        <form
          className="mt-3 grid gap-2 sm:grid-cols-[140px_1fr_auto]"
          onSubmit={(e) => {
            e.preventDefault();
            if (valid) onRequest(parsed, reason.trim());
          }}
        >
          <input className="input" inputMode="decimal" placeholder={`${r.availableMinor / 100} ₽`} value={amount} onChange={(e) => setAmount(e.target.value)} aria-label="Сумма возврата, ₽" />
          <input className="input" placeholder="Причина" value={reason} onChange={(e) => setReason(e.target.value)} aria-label="Причина возврата" />
          <Button type="submit" variant="secondary" loading={busy === "refund"} disabled={!valid || busy !== null}>
            Запросить возврат
          </Button>
        </form>
      )}
    </Card>
  );
}

export function StaffPanel({
  view,
  busy,
  hasPendingAction,
  error,
  onDelay,
  onDelivered,
  onResolve,
  onCheckPayment,
}: {
  view: PromiseView;
  busy: string | null;
  hasPendingAction: boolean;
  /** Error of the last staff payment decision (409 PAYMENT_EXISTS, PAYMENT_MISMATCH, FOREIGN_PAYMENT, …). */
  error: string | null;
  onDelay: (altExtraCostMinor: number) => void;
  onDelivered: () => void;
  onResolve: (body: StaffPaymentBody) => void;
  onCheckPayment: () => void;
}) {
  const [extId, setExtId] = useState("");
  const s = view.promise.status;
  // Same statuses the server accepts for delay / delivered events: AT_RISK is not a dead end.
  const monitoring = s === "FULFILLMENT_MONITORING" || s === "AT_RISK";
  const attempt = view.payments.find((x) => x.active) ?? null;
  const options = staffPaymentOptions(s, attempt);
  return (
    <Card title="Панель сотрудника" actions={<SourceBadge source="HUMAN">staff</SourceBadge>}>
      <div className="space-y-3 text-sm">
        <div>
          <div className="mb-1 text-xs font-semibold text-slate-500">Сложный кейс: задержка курьера (SIMULATED)</div>
          {s === "AT_RISK" && <p className="mb-1 text-xs text-rose-700">Заказ под угрозой: можно снова запустить подбор спасения или подтвердить доставку.</p>}
          {monitoring ? (
            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" onClick={() => onDelay(45_000)} loading={busy === "delay-45000"} disabled={busy !== null}>
                Задержка · экспресс +450 ₽
              </Button>
              <Button variant="secondary" onClick={() => onDelay(65_000)} loading={busy === "delay-65000"} disabled={busy !== null}>
                Задержка · экспресс +650 ₽
              </Button>
              <Button variant="secondary" onClick={onDelivered} loading={busy === "delivered"} disabled={busy !== null}>
                Событие «доставлено»
              </Button>
            </div>
          ) : s === "AWAITING_HUMAN" && hasPendingAction ? (
            <p className="text-xs text-slate-500">Сначала примите решение по предложению агента — после этого снова будут доступны задержка и событие «доставлено».</p>
          ) : (
            <p className="text-xs text-slate-500">Доступно, когда заказ на контроле исполнения или под угрозой (после оплаты или демо-заказа).</p>
          )}
          <p className="mt-1 text-xs text-slate-500">Лимит rescue-бюджета {formatMoney(view.merchant.rescueBudgetMinor)}: доплату в лимите агент применит сам, сверх лимита — эскалация сотруднику.</p>
        </div>
        {hasPendingAction && <Notice tone="info">Есть решение, ожидающее сотрудника — см. блок «Решения агента».</Notice>}
        {attempt && options && (
          <div className="rounded-lg border border-rose-200 bg-rose-50 p-2">
            <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-rose-800">
              Сверка платежа: <PaymentStateBadge state={attempt.attemptState} />
            </div>
            {attempt.externalPaymentId && (
              <p className="mt-1 text-xs text-rose-800">
                Платёж в ЮKassa: <span className="font-mono">{attempt.externalPaymentId}</span>
                {attempt.providerStatus && <> · статус {attempt.providerStatus}</>}
              </p>
            )}
            {attempt.error && <p className="mt-1 text-xs text-rose-800">{attempt.error}</p>}
            <p className="mt-1 text-xs text-rose-800">
              {options.checkCreating
                ? "Запрос create_payment ещё выполняется. Если ответ так и не придёт, проверка переведёт попытку в сверку (или закроет её, если запрос не отправлялся). Повтор create_payment заблокирован."
                : options.cancelMismatch
                  ? "Платёж в ЮKassa не совпадает с согласованными условиями — «Оплачено» не ставится, ссылка покупателю не показана. Повтор create_payment заблокирован."
                  : attempt.attemptState === "MANUAL_REVIEW"
                    ? "Сверка нашла несколько платежей с кодом этого обещания. Найдите нужный в ЛК ЮKassa и укажите его ID — сервер проверит его через get_payment. «Платёж не создан» недоступно: платежи в ЮKassa существуют."
                    : "Проверьте платёж в ЛК ЮKassa или через список платежей get_payments (Mission Control). Повтор create_payment заблокирован."}
            </p>
            <ErrorBox error={error} />
            <div className="mt-2 flex flex-wrap gap-2">
              {options.checkCreating && (
                <Button variant="secondary" onClick={onCheckPayment} loading={busy === "staff-check"} disabled={busy !== null}>
                  Проверить попытку оплаты
                </Button>
              )}
              {options.cancelMismatch && (
                <Button
                  variant="secondary"
                  onClick={() => {
                    if (
                      confirm(
                        `Обещание будет отменено, повторная оплата заблокирована. Платёж ${attempt.externalPaymentId ?? ""} не совпадает с условиями — если деньги списаны, оформите возврат в ЛК ЮKassa. Продолжить?`,
                      )
                    )
                      onResolve({ type: "cancel_mismatch" });
                  }}
                  loading={busy === "staff-cancel_mismatch"}
                  disabled={busy !== null}
                >
                  Отменить обещание (платёж не совпадает с условиями)
                </Button>
              )}
              {options.confirmNotCreated && (
                <Button
                  variant="secondary"
                  onClick={() => {
                    if (confirm("Подтвердить, что платёж в ЮKassa НЕ был создан? Блокировка снимется, покупатель сможет оплатить заново.")) onResolve({ type: "confirm_not_created" });
                  }}
                  loading={busy === "staff-confirm_not_created"}
                  disabled={busy !== null}
                >
                  Платёж не создан
                </Button>
              )}
              {options.adopt && (
                <>
                  <input
                    className="input max-w-[220px]"
                    placeholder={attempt.externalPaymentId ?? "ID платежа ЮKassa"}
                    value={extId}
                    onChange={(e) => setExtId(e.target.value)}
                    aria-label="ID платежа ЮKassa"
                  />
                  <Button variant="secondary" onClick={() => onResolve({ type: "adopt", externalPaymentId: extId.trim() })} loading={busy === "staff-adopt"} disabled={busy !== null || extId.trim().length < 8}>
                    Привязать платёж
                  </Button>
                </>
              )}
            </div>
          </div>
        )}
        <Link href="/merchant" className="text-xs text-indigo-700 hover:underline">
          ← Mission Control
        </Link>
      </div>
    </Card>
  );
}

function TimelineCard({ view, tz }: { view: PromiseView; tz: string }) {
  return (
    <Card title="Таймлайн">
      {view.timeline.length === 0 ? (
        <Empty>Событий пока нет</Empty>
      ) : (
        <ol className="space-y-3 border-l border-slate-200 pl-4">
          {view.timeline.map((e) => (
            <li key={e.id} className="text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <SourceBadge source={e.source} />
                <span className="text-xs text-slate-400">{formatTime(e.occurredAt, tz)}</span>
                <span className="text-xs text-slate-500">{e.actor}</span>
              </div>
              <div className="mt-0.5 text-slate-800">{e.title}</div>
            </li>
          ))}
        </ol>
      )}
    </Card>
  );
}

function TraceCard({ view, tz }: { view: PromiseView; tz: string }) {
  if (view.agentRuns.length === 0 && view.mcpTraces.length === 0) return null;
  return (
    <Card title="Трассы LLM и MCP">
      <div className="space-y-2 text-xs">
        {view.agentRuns.map((r) => (
          <details key={r.id} className="rounded border border-slate-200 p-2">
            <summary className="cursor-pointer">
              <SourceBadge source="LLM">{r.kind}</SourceBadge> {r.provider}/{r.model} · {r.status} · {r.latencyMs ?? "—"} мс · {formatTime(r.createdAt, tz)}
            </summary>
            <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap rounded bg-slate-50 p-2">{JSON.stringify(r.output ?? r.error, null, 2)}</pre>
          </details>
        ))}
        {view.mcpTraces.map((t) => (
          <details key={t.id} className="rounded border border-slate-200 p-2">
            <summary className="cursor-pointer">
              <SourceBadge source="LIVE_MCP">{t.tool ?? t.operation}</SourceBadge> {t.ok ? "ok" : "ошибка"} · {t.durationMs} мс · {formatTime(t.createdAt, tz)}
            </summary>
            <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap rounded bg-slate-50 p-2">{JSON.stringify({ args: t.args, result: t.result, error: t.error }, null, 2)}</pre>
          </details>
        ))}
      </div>
    </Card>
  );
}
