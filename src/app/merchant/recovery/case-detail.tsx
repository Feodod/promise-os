"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, errorText } from "@/lib/client/api";
import { formatDateTime, formatMoney } from "@/lib/client/format";
import { Button, Card, Empty, ErrorBox, Loading, Notice, SourceBadge, cx } from "@/components/ui";
import { JsonDetails } from "../_components/json-details";
import { CaseSourceBadge, StateBadge } from "./badges";
import {
  ACTION_LABEL,
  QUESTION_KIND_LABEL,
  QUESTION_LABEL,
  REASON_LABEL,
  STATE_LABEL,
  canDismiss,
  formatUsd,
  isDemoCase,
  pct,
  readDecision,
  readEvents,
  readPlan,
  sortedProbabilities,
  type AnswerView,
  type CaseDetail,
  type DecisionView,
  type PlanView,
  type RecoveryCapabilities,
  type RecoveryCaseView,
  type RecoveryEventView,
  type ResolveBody,
} from "./model";

type ActionResponse = { case: RecoveryCaseView; events?: unknown };
type ActionName = "analyze" | "approve" | "dismiss" | "refresh" | "resolve";

const EVENT_SOURCE_LABEL: Record<string, string> = {
  LIVE_MCP: "LIVE MCP",
  LIVE_APP: "LIVE APP",
  LLM: "LLM",
  SIMULATED: "SIMULATED",
  HUMAN: "HUMAN",
  DEMO: "DEMO",
};

const ORDER_QUESTIONS = ["reason", "wants_to_buy", "asked_not_to_contact", "urgency"];

function isSafeHttpUrl(u: string | null): u is string {
  if (!u) return false;
  try {
    return new URL(u).protocol === "https:";
  } catch {
    return false;
  }
}

export function CaseDetailPanel({ listCase, onChanged }: { listCase: RecoveryCaseView; capabilities: RecoveryCapabilities; onChanged: () => Promise<void> }) {
  const [detail, setDetail] = useState<CaseDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [adoptId, setAdoptId] = useState("");
  const seq = useRef(0);
  const id = listCase.id;

  const loadDetail = useCallback((): Promise<void> => {
    const my = ++seq.current;
    return api<{ case: RecoveryCaseView; events: unknown; statePreview?: string | null }>(`/api/merchant/recovery/${encodeURIComponent(id)}`).then(
      (res) => {
        if (my !== seq.current) return;
        setDetail({ case: res.case, events: readEvents(res.events), statePreview: typeof res.statePreview === "string" ? res.statePreview : null });
        setLoadError(null);
      },
      (e: unknown) => {
        if (my !== seq.current) return;
        setLoadError(errorText(e));
      },
    );
  }, [id]);

  // Reload whenever the case changes on the server (the list polls every 15 s).
  useEffect(() => {
    void loadDetail();
  }, [loadDetail, listCase.updatedAt]);

  const c = detail?.case ?? listCase;
  const plan = readPlan(c.plan);
  const decision = readDecision(c.decision, c.engine);
  const code = c.promiseCode ?? c.externalPaymentId ?? c.id;

  async function run(action: ActionName, body: Record<string, unknown> = {}, confirmText?: string) {
    if (confirmText && !window.confirm(confirmText)) return;
    const key = action + (typeof body.type === "string" ? body.type : "");
    setBusy(key);
    setError(null);
    setResult(null);
    try {
      const res = await api<ActionResponse>(`/api/merchant/recovery/${encodeURIComponent(id)}/${action}`, { body });
      seq.current++; // drop any in-flight detail load: this response is newer
      setDetail((d) => ({ case: res.case, events: res.events !== undefined ? readEvents(res.events) : (d?.events ?? []), statePreview: d?.statePreview ?? null }));
      setResult(resultText(action, res.case));
      if (action === "resolve") setAdoptId("");
    } catch (e) {
      setError(errorText(e));
    } finally {
      // Also after an error: a failed analyze / approve still writes events or changes the case on the server.
      await onChanged().catch(() => undefined);
      await loadDetail();
      setBusy(null);
    }
  }

  const amountText = plan?.newAmountMinor != null ? formatMoney(plan.newAmountMinor, c.currency) : formatMoney(c.amountMinor, c.currency);
  const approveConfirm =
    `Выставить счёт по заказу ${code} на ${amountText}?\n\n` +
    `Будет вызван РЕАЛЬНЫЙ инструмент MCP ЮKassa create_invoice. Сумма${plan && plan.discountPercent > 0 ? ` и скидка ${plan.discountPercent}%` : ""} рассчитаны кодом по правилам магазина из условий исходного заказа.\n\n` +
    `Отправка ссылки покупателю — SIMULATED (интеграции с мессенджером нет).`;
  const dismissable = canDismiss(c);
  const anyAction = c.canAnalyze || c.canApprove || c.canRefresh || c.canResolve || dismissable;

  return (
    <div className="space-y-4">
      <Card>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-lg font-bold text-slate-900">{code}</span>
              <StateBadge state={c.state} />
              <CaseSourceBadge source={c.source} />
              {isDemoCase(c) && <SourceBadge source="DEMO">DEMO-заказ</SourceBadge>}
            </div>
            <div className="mt-1 text-sm text-slate-700">{c.description || "—"}</div>
            <div className="mt-1 flex flex-wrap gap-x-3 text-xs text-slate-500">
              <span>Найден {formatDateTime(c.createdAt)}</span>
              <span>Обновлён {formatDateTime(c.updatedAt)}</span>
              {c.externalPaymentId && <span className="font-mono">платёж {c.externalPaymentId}</span>}
              {c.promiseId && (
                <Link href={`/promise/${c.promiseId}`} className="font-medium text-indigo-700 hover:underline">
                  Карточка заказа →
                </Link>
              )}
            </div>
          </div>
          <div className="text-right">
            <div className="text-xs text-slate-500">Сумма заказа</div>
            <div className="text-xl font-bold text-slate-900">{formatMoney(c.amountMinor, c.currency)}</div>
          </div>
        </div>

        {c.error && <div className="mt-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">{c.error}</div>}
        {c.source === "PROVIDER" && !c.promiseId && (
          <div className="mt-3">
            <Notice tone="info">Платёж из ЮKassa не сопоставлен с заказом PROMISE.OS: переписки с покупателем нет, модель видит только историю оплаты.</Notice>
          </div>
        )}

        <div className="mt-4 border-t border-slate-100 pt-3">
          {result && (
            <div className="mb-2">
              <Notice tone="ok">{result}</Notice>
            </div>
          )}
          <ErrorBox error={error} />
          {anyAction ? (
            <div className="mt-2 flex flex-wrap gap-2">
              {c.canAnalyze && (
                <Button variant={c.canApprove ? "secondary" : "primary"} loading={busy === "analyze"} disabled={busy !== null} onClick={() => run("analyze")}>
                  {decision ? "Проанализировать заново" : "Анализировать"}
                </Button>
              )}
              {c.canApprove && (
                <Button variant="primary" loading={busy === "approve"} disabled={busy !== null} onClick={() => run("approve", {}, approveConfirm)}>
                  Выставить счёт · {amountText}
                </Button>
              )}
              {c.canRefresh && (
                <Button variant="secondary" loading={busy === "refresh"} disabled={busy !== null} onClick={() => run("refresh")}>
                  Проверить оплату
                </Button>
              )}
              {dismissable && (
                <Button
                  variant="ghost"
                  loading={busy === "dismiss"}
                  disabled={busy !== null}
                  onClick={() => run("dismiss", {}, `Закрыть заказ ${code} без контакта с покупателем?\n\nАгент больше не будет предлагать по нему счёт.`)}
                >
                  Не беспокоить
                </Button>
              )}
            </div>
          ) : (
            <div className="text-xs text-slate-500">Для этого состояния действий нет.</div>
          )}
          {c.blockedReason && <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">{c.blockedReason}</div>}
          {c.canResolve && c.state === "ESCALATED" && <ReleaseLockBlock c={c} busy={busy} onResolve={(b, confirmText) => run("resolve", b, confirmText)} />}
          {c.canResolve && c.state !== "ESCALATED" && <ResolveBlock busy={busy} adoptId={adoptId} setAdoptId={setAdoptId} onResolve={(b, confirmText) => run("resolve", b, confirmText)} />}
        </div>
      </Card>

      <InvoiceCard c={c} />

      <div className="grid gap-4 xl:grid-cols-2">
        <DecisionCard decision={decision} />
        <PlanCard plan={plan} c={c} />
      </div>

      <Card title="Что увидела модель" actions={<span className="text-[11px] text-slate-500">PII (почта, телефон, адрес) замаскированы</span>}>
        {loadError && !detail ? (
          <ErrorBox error={`Не удалось загрузить детали: ${loadError}`} onRetry={() => void loadDetail()} />
        ) : !detail ? (
          <Loading label="Загрузка контекста…" />
        ) : detail.statePreview ? (
          <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-slate-900 p-3 font-mono text-[11px] leading-relaxed text-slate-100">{detail.statePreview}</pre>
        ) : (
          <Empty>Контекст будет сформирован при анализе.</Empty>
        )}
      </Card>

      <Timeline events={detail?.events ?? []} loading={!detail && !loadError} />
    </div>
  );
}

function resultText(action: ActionName, c: RecoveryCaseView): string {
  const plan = readPlan(c.plan);
  switch (action) {
    case "analyze":
      return plan ? `Анализ готов: ${ACTION_LABEL[plan.action] ?? plan.action}. ${plan.summary}` : "Анализ готов.";
    case "approve":
      return c.state === "INVOICE_SENT" ? "Счёт создан в ЮKassa. Отправка ссылки покупателю — SIMULATED." : `Состояние: ${STATE_LABEL[c.state] ?? c.state}${c.error ? ` — ${c.error}` : ""}`;
    case "refresh":
      return c.state === "RECOVERED" ? "Оплата подтверждена через get_invoice + get_payment. Продажа возвращена." : `Оплаты пока нет (счёт: ${c.invoiceStatus ?? "—"}).`;
    case "dismiss":
      return "Заказ закрыт: покупателя не беспокоим.";
    case "resolve":
      return `Сверка выполнена. Состояние: ${STATE_LABEL[c.state] ?? c.state}.`;
  }
}

function ReleaseLockBlock({ c, busy, onResolve }: { c: RecoveryCaseView; busy: string | null; onResolve: (b: ResolveBody, confirmText?: string) => void }) {
  return (
    <div className="mt-3 rounded-lg border border-orange-200 bg-orange-50/60 p-3 text-sm">
      <div className="font-medium text-orange-900">Счёт заблокирован до решения сотрудника</div>
      <p className="mt-1 text-xs text-orange-900/80">
        Счёт{c.invoiceId ? <span className="font-mono"> {c.invoiceId}</span> : null} не совпал с ожидаемым или оплачен с расхождением. Пока блокировка стоит, по заказу нельзя выставить новый счёт, начать обычную оплату или отменить заказ. Отмените счёт в личном кабинете ЮKassa (или верните деньги покупателю), затем снимите блокировку — сервер проверит счёт через get_invoice.
      </p>
      <div className="mt-2">
        <Button
          variant="secondary"
          loading={busy === "resolverelease_lock"}
          disabled={busy !== null}
          onClick={() =>
            onResolve(
              { type: "release_lock" },
              "Снять блокировку счёта?\n\nСервер проверит через get_invoice, что счёт больше нельзя оплатить. Если счёт был оплачен — подтвердите, что деньги возвращены покупателю или заказ решён вручную.",
            )
          }
        >
          Счёт отменён / деньги возвращены — снять блокировку
        </Button>
      </div>
    </div>
  );
}

function ResolveBlock({
  busy,
  adoptId,
  setAdoptId,
  onResolve,
}: {
  busy: string | null;
  adoptId: string;
  setAdoptId: (v: string) => void;
  onResolve: (b: ResolveBody, confirmText?: string) => void;
}) {
  const trimmed = adoptId.trim();
  return (
    <div className="mt-3 rounded-lg border border-rose-200 bg-rose-50/60 p-3 text-sm">
      <div className="font-medium text-rose-900">Ответ на create_invoice не получен</div>
      <p className="mt-1 text-xs text-rose-900/80">
        Повторный вызов не делается, чтобы не выставить покупателю два счёта. Проверьте личный кабинет ЮKassa и выберите один из вариантов.
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button
          variant="secondary"
          loading={busy === "resolveconfirm_not_created"}
          disabled={busy !== null}
          onClick={() =>
            onResolve(
              { type: "confirm_not_created" },
              "Подтвердить, что счёт НЕ был создан в ЮKassa?\n\nСначала проверьте личный кабинет ЮKassa. После подтверждения по заказу можно будет выставить новый счёт.",
            )
          }
        >
          Счёт не создан
        </Button>
        <form
          className="flex flex-1 flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (trimmed.length >= 8) onResolve({ type: "adopt", invoiceId: trimmed });
          }}
        >
          <input className="input w-64 flex-1 font-mono text-xs" placeholder="ID счёта из ЛК ЮKassa" aria-label="ID счёта в ЮKassa" value={adoptId} onChange={(e) => setAdoptId(e.target.value)} maxLength={64} />
          <Button type="submit" variant="secondary" loading={busy === "resolveadopt"} disabled={busy !== null || trimmed.length < 8}>
            Сопоставить (get_invoice)
          </Button>
        </form>
      </div>
    </div>
  );
}

function InvoiceCard({ c }: { c: RecoveryCaseView }) {
  if (!c.invoiceId && !["INVOICE_CREATING", "INVOICE_SENT", "RECOVERED", "INVOICE_EXPIRED", "OUTCOME_UNKNOWN", "INVOICE_FAILED"].includes(c.state)) return null;
  return (
    <Card
      title={
        <span className="flex flex-wrap items-center gap-2">
          Повторный счёт <SourceBadge source="LIVE_MCP">create_invoice / get_invoice</SourceBadge>
        </span>
      }
    >
      {!c.invoiceId ? (
        <div className="text-sm text-slate-600">
          {c.state === "INVOICE_CREATING" ? "Запрос create_invoice отправлен, ждём ответ ЮKassa…" : c.state === "OUTCOME_UNKNOWN" ? "Неизвестно, создан ли счёт — нужна сверка (см. выше)." : "Счёт не создан."}
        </div>
      ) : (
        <div className="space-y-3 text-sm">
          <dl className="grid grid-cols-1 gap-x-6 gap-y-1 sm:grid-cols-2">
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">ID счёта</dt>
              <dd className="break-all font-mono text-xs text-slate-800">{c.invoiceId}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">Статус в ЮKassa</dt>
              <dd className="font-medium">{c.invoiceStatus ?? "—"}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">Сумма счёта</dt>
              <dd className="font-medium">{c.invoiceAmountMinor != null ? formatMoney(c.invoiceAmountMinor, c.currency) : "—"}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">Ссылка «отправлена»</dt>
              <dd className="text-right">{c.sentAt ? formatDateTime(c.sentAt) : "—"}</dd>
            </div>
            {c.invoiceExpiresAt && (
              <div className="flex justify-between gap-2">
                <dt className="text-slate-500">Действует до</dt>
                <dd className="text-right">{formatDateTime(c.invoiceExpiresAt)}</dd>
              </div>
            )}
            {typeof c.invoiceCount === "number" && (
              <div className="flex justify-between gap-2">
                <dt className="text-slate-500">Повторных счетов по заказу</dt>
                <dd className="text-right">{c.invoiceCount}</dd>
              </div>
            )}
            {c.recoveredPaymentId && (
              <div className="flex justify-between gap-2 sm:col-span-2">
                <dt className="text-slate-500">Оплата (get_payment)</dt>
                <dd className="break-all font-mono text-xs text-emerald-800">{c.recoveredPaymentId}</dd>
              </div>
            )}
          </dl>
          {isSafeHttpUrl(c.invoiceUrl) && (
            <div className="flex flex-wrap items-center gap-2">
              <a href={c.invoiceUrl} target="_blank" rel="noopener noreferrer" className="inline-flex rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-700">
                Открыть страницу оплаты ЮKassa ↗
              </a>
              <span className="break-all font-mono text-[11px] text-slate-500">{c.invoiceUrl}</span>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-amber-900">
            <SourceBadge source="SIMULATED" /> Покупателю ссылка «отправлена» имитационно: интеграции с мессенджером/почтой нет. В демо ссылку можно открыть здесь.
          </div>
          {c.state === "RECOVERED" && (
            <Notice tone="ok">Оплата подтверждена: get_invoice показал succeeded, get_payment подтвердил платёж на сумму счёта.</Notice>
          )}
        </div>
      )}
    </Card>
  );
}

function ProbBar({ label, p, strong, tone = "fuchsia" }: { label: string; p: number; strong?: boolean; tone?: "fuchsia" | "sky" }) {
  const fill = tone === "sky" ? (strong ? "bg-sky-600" : "bg-sky-300") : strong ? "bg-fuchsia-600" : "bg-fuchsia-300";
  return (
    <div className="flex items-center gap-2 text-xs">
      <span className={cx("w-36 shrink-0 truncate", strong ? "font-semibold text-slate-900" : "text-slate-600")} title={label}>
        {label}
      </span>
      <div className="h-2 flex-1 overflow-hidden rounded-full bg-slate-100" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(p * 100)} aria-label={label}>
        <div className={cx("h-2 rounded-full", fill)} style={{ width: `${Math.max(0, Math.min(100, p * 100))}%` }} />
      </div>
      <span className="w-10 shrink-0 text-right tabular-nums text-slate-700">{pct(p)}</span>
    </div>
  );
}

function AnswerBlock({ qid, a }: { qid: string; a: AnswerView }) {
  return (
    <div className="rounded-lg border border-slate-100 p-2.5">
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium text-slate-900">{QUESTION_LABEL[qid] ?? qid}</span>
        <span className="flex items-center gap-1.5 text-[11px] text-slate-500">
          <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono">{QUESTION_KIND_LABEL[a.kind]}</span>
          {a.kind !== "noul" && a.confidence !== null && <span>уверенность {pct(a.confidence)}</span>}
        </span>
      </div>
      {a.kind === "choice" && (
        <div className="space-y-1">
          {sortedProbabilities(a.probabilities).map(([k, p]) => (
            <ProbBar key={k} label={REASON_LABEL[k] ?? k} p={p} strong={k === a.choice} />
          ))}
          {Object.keys(a.probabilities).length === 0 && <div className="text-xs text-slate-600">Ответ: {REASON_LABEL[a.choice] ?? a.choice}</div>}
        </div>
      )}
      {a.kind === "noul" && <ProbBar label={a.noul >= 0.5 ? "скорее да" : "скорее нет"} p={a.noul} strong tone="sky" />}
      {a.kind === "score" && (
        <div className="space-y-1">
          <div className="text-xs text-slate-600">
            Ожидаемое значение: <b>{a.score.toLocaleString("ru-RU", { maximumFractionDigits: 1 })}</b> из 5
          </div>
          {Object.entries(a.probabilities)
            .sort((x, y) => Number(x[0]) - Number(y[0]))
            .map(([k, p]) => (
              <ProbBar key={k} label={`${k}`} p={p} strong={Math.round(a.score) === Number(k)} tone="sky" />
            ))}
        </div>
      )}
    </div>
  );
}

function DecisionCard({ decision }: { decision: DecisionView | null }) {
  const ids = decision ? [...ORDER_QUESTIONS.filter((q) => decision.answers[q]), ...Object.keys(decision.answers).filter((q) => !ORDER_QUESTIONS.includes(q))] : [];
  return (
    <Card
      title={
        <span className="flex flex-wrap items-center gap-2">
          Ответы модели <SourceBadge source="LLM">только вероятности</SourceBadge>
        </span>
      }
    >
      {!decision || ids.length === 0 ? (
        <Empty>Модель ещё не анализировала этот заказ.</Empty>
      ) : (
        <div className="space-y-2">
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-slate-500">
            {decision.engine && (
              <span>
                {decision.engine.label} · <span className="font-mono">{decision.engine.model}</span>
              </span>
            )}
            <span>{decision.latencyMs !== null ? `${decision.latencyMs.toLocaleString("ru-RU")} мс` : "время —"}</span>
            <span>
              токены: {decision.usage.inputTokens ?? "—"} вход / {decision.usage.outputTokens ?? "—"} выход
            </span>
            {decision.cost && <span title={decision.cost.basis}>стоимость: {formatUsd(decision.cost.usd)}</span>}
          </div>
          {decision.cost?.basis && <div className="text-[11px] text-slate-500">Основа расчёта стоимости: {decision.cost.basis}</div>}
          {ids.map((q) => (
            <AnswerBlock key={q} qid={q} a={decision.answers[q]} />
          ))}
        </div>
      )}
    </Card>
  );
}

function PlanCard({ plan, c }: { plan: PlanView | null; c: RecoveryCaseView }) {
  return (
    <Card
      title={
        <span className="flex flex-wrap items-center gap-2">
          Решение по правилам <SourceBadge source="LIVE_APP">код, не модель</SourceBadge>
        </span>
      }
    >
      {!plan ? (
        <Empty>Решение появится после анализа.</Empty>
      ) : (
        <div className="space-y-3">
          <div className="rounded-lg border border-indigo-200 bg-indigo-50/60 p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-base font-semibold text-indigo-900">{ACTION_LABEL[plan.action] ?? plan.action}</span>
              {plan.requiresHuman && <SourceBadge source="HUMAN">нужен сотрудник</SourceBadge>}
            </div>
            {(plan.action === "REISSUE_INVOICE" || plan.action === "REISSUE_WITH_DISCOUNT") && (
              <div className="mt-1 text-sm text-slate-800">
                {plan.discountPercent > 0 ? (
                  <>
                    Скидка {plan.discountPercent}%: <span className="text-slate-500 line-through">{formatMoney(c.amountMinor, c.currency)}</span>{" "}
                    <b>{plan.newAmountMinor != null ? formatMoney(plan.newAmountMinor, c.currency) : "—"}</b>
                  </>
                ) : (
                  <>
                    Сумма счёта: <b>{formatMoney(plan.newAmountMinor ?? c.amountMinor, c.currency)}</b> (как в исходном заказе)
                  </>
                )}
              </div>
            )}
            {plan.summary && <div className="mt-1 text-xs text-slate-600">{plan.summary}</div>}
          </div>
          {plan.checks.length > 0 && (
            <ul className="space-y-1 text-xs">
              {plan.checks.map((ch) => {
                // "Скидка" is informational: not passing only means the invoice keeps the full amount.
                const info = ch.id === "discount" && !ch.passed;
                return (
                <li key={ch.id} className={cx("flex gap-1.5", ch.passed ? "text-emerald-800" : info ? "text-slate-600" : "text-rose-800")}>
                  <span aria-hidden className="w-3 shrink-0">
                    {ch.passed ? "✓" : info ? "–" : "✕"}
                  </span>
                  <span>
                    <span className="font-medium">{ch.label}</span>
                    {ch.detail && <span className="text-slate-600">: {ch.detail}</span>}
                  </span>
                </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </Card>
  );
}

function Timeline({ events, loading }: { events: RecoveryEventView[]; loading: boolean }) {
  const rows = [...events].sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  return (
    <Card title="История заказа">
      {loading ? (
        <Loading label="Загрузка событий…" />
      ) : rows.length === 0 ? (
        <Empty>Событий пока нет.</Empty>
      ) : (
        <ol className="max-h-[28rem] space-y-2 overflow-y-auto pr-1">
          {rows.map((e) => (
            <li key={e.id} className="rounded-lg border border-slate-100 p-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <SourceBadge source={e.source}>{EVENT_SOURCE_LABEL[e.source] ?? e.source}</SourceBadge>
                <span className="text-xs text-slate-500">{formatDateTime(e.createdAt)}</span>
                <span className="text-[11px] text-slate-400">{e.eventType}</span>
              </div>
              <div className="mt-1 text-sm text-slate-800">{e.title}</div>
              {e.metadata && Object.keys(e.metadata).length > 0 && <JsonDetails label="Детали" value={e.metadata} />}
            </li>
          ))}
        </ol>
      )}
    </Card>
  );
}
