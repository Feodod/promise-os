"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiClientError, api, errorText } from "@/lib/client/api";
import { formatMoney, formatTime } from "@/lib/client/format";
import { Button, Card, Empty, ErrorBox, Kpi, Loading, Notice, SourceBadge, cx } from "@/components/ui";
import { LoginForm } from "../_components/login-form";
import { CaseDetailPanel } from "./case-detail";
import { CaseSourceBadge, StateBadge } from "./badges";
import {
  REASON_LABEL,
  ageMinutes,
  engineBadge,
  formatAge,
  isDemoCase,
  policyRows,
  readPlan,
  readScan,
  ACTION_LABEL,
  type RecoveryCapabilities,
  type RecoveryCaseView,
  type RecoveryOverview,
} from "./model";

const REFRESH_MS = 15_000;
type Auth = "checking" | "login" | "ok";

function CapabilityBadges({ caps }: { caps: RecoveryCapabilities }) {
  if (!caps.configured) return <SourceBadge source="DEMO">MCP ЮKassa не настроен</SourceBadge>;
  const tool = (name: string, ok: boolean) => (
    <SourceBadge key={name} source={ok ? "LIVE_MCP" : "ERROR"}>
      {ok ? "✓" : "✕"} {name}
    </SourceBadge>
  );
  return (
    <>
      <SourceBadge source={caps.status === "HEALTHY" ? "LIVE_MCP" : "ERROR"}>MCP: {caps.status}</SourceBadge>
      {tool("get_payments", caps.canListPayments)}
      {tool("create_invoice", caps.canCreateInvoice)}
      {tool("get_invoice", caps.canReadInvoice)}
    </>
  );
}

export function RecoveryClient() {
  const [auth, setAuth] = useState<Auth>("checking");
  const [data, setData] = useState<RecoveryOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scanResult, setScanResult] = useState<{ text: string; note: string | null } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const seq = useRef(0);

  /** Fetch the list. Stale responses (an older request finishing after a newer one) are dropped. */
  const load = useCallback((): Promise<void> => {
    const my = ++seq.current;
    return api<RecoveryOverview>("/api/merchant/recovery").then(
      (res) => {
        if (my !== seq.current) return;
        setData(res);
        setAuth("ok");
        setError(null);
        setUpdatedAt(new Date().toISOString());
        setNow(Date.now());
      },
      (e: unknown) => {
        if (my !== seq.current) return;
        if (e instanceof ApiClientError && (e.status === 401 || e.status === 403)) {
          setAuth("login");
          setData(null);
          return;
        }
        setError(errorText(e));
      },
    );
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (auth !== "ok") return;
    const tick = () => {
      if (document.visibilityState === "visible") void load();
    };
    const id = window.setInterval(tick, REFRESH_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [auth, load]);

  async function scan() {
    setScanning(true);
    setError(null);
    setScanResult(null);
    try {
      const res = await api<Partial<RecoveryOverview> & Record<string, unknown>>("/api/merchant/recovery/scan", { body: {} });
      const s = readScan(res);
      if (s) {
        const provider = s.providerChecked ? "платежи ЮKassa проверены через get_payments" : "платежи ЮKassa не проверялись";
        setScanResult({ text: `Найдено новых: ${s.created}, уже в работе: ${s.existing}; ${provider}.`, note: s.providerNote });
      } else {
        setScanResult({ text: "Поиск завершён.", note: null });
      }
      await load();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setScanning(false);
    }
  }

  if (auth === "login") return <LoginForm onLoggedIn={() => load()} />;

  if (!data) {
    return error ? (
      <div className="py-8">
        <ErrorBox error={`Не удалось загрузить модуль возврата продаж: ${error}`} onRetry={() => void load()} />
      </div>
    ) : (
      <Loading label="Загрузка незавершённых заказов…" />
    );
  }

  const { cases, engine, capabilities, policy } = data;
  const eb = engineBadge(engine);
  const count = (pred: (c: RecoveryCaseView) => boolean) => cases.filter(pred).length;
  const recovered = cases.filter((c) => c.state === "RECOVERED");
  const recoveredSum = recovered.reduce((s, c) => s + (c.invoiceAmountMinor ?? c.amountMinor), 0);
  const openSum = cases.filter((c) => !["RECOVERED", "CLOSED_NO_CONTACT", "DISMISSED", "INVOICE_EXPIRED"].includes(c.state)).reduce((s, c) => s + c.amountMinor, 0);
  // Default to the first case; a selection that disappeared (tenant switch, list change) falls back too.
  const selected = cases.find((c) => c.id === selectedId) ?? cases[0] ?? null;
  const policyEnabled = policy ? policy.enabled !== false : true;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="text-xs font-semibold uppercase tracking-wider text-indigo-600">Mission Control · Возврат продаж</div>
          <h1 className="text-2xl font-bold text-slate-900">Незавершённые заказы</h1>
          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-slate-500">
            <SourceBadge source={eb.source}>{eb.text}</SourceBadge>
            <CapabilityBadges caps={capabilities} />
            <span>· обновлено {formatTime(updatedAt)} (авто каждые 15 с)</span>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link href="/merchant/recovery/eval" className="inline-flex items-center rounded-lg px-3 py-2 text-sm font-medium text-indigo-700 hover:bg-indigo-50">
            Оценка моделей
          </Link>
          <Link href="/merchant" className="inline-flex items-center rounded-lg px-3 py-2 text-sm font-medium text-indigo-700 hover:bg-indigo-50">
            Mission Control
          </Link>
          <Button loading={scanning} onClick={scan}>
            Найти неоплаченные заказы
          </Button>
        </div>
      </div>

      <Notice tone="info">
        <div className="space-y-1">
          <div>
            <b>Как это работает.</b> Агент находит неоплаченные заказы (локальные одобренные обещания и платежи ЮKassa через <code>get_payments</code>). Модель читает переписку и
            историю оплат и отвечает только вероятностями: почему не купили, хочет ли покупатель купить, просил ли не беспокоить. Действие, скидку и сумму определяет{" "}
            <b>код по правилам магазина</b> — модель не может их изменить. Счёт создаётся через MCP ЮKassa <code>create_invoice</code>, оплата подтверждается только по{" "}
            <code>get_invoice</code> + <code>get_payment</code>.
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <SourceBadge source="SIMULATED" /> Отправка ссылки покупателю имитируется: интеграции с мессенджером/почтой нет.
          </div>
        </div>
      </Notice>

      {engine.status === "NOT_CONFIGURED" && (
        <Notice tone="warn">
          Движок решений «{engine.label}» не подключён — анализ заказов недоступен. Поиск заказов и проверка оплаты работают.
        </Notice>
      )}
      {capabilities.configured && !capabilities.canCreateInvoice && (
        <Notice tone="warn">
          Инструмента <code>create_invoice</code> нет в MCP ЮKassa — выставить повторный счёт нельзя. Анализ и решения работают; фиктивные счета не создаются.
        </Notice>
      )}
      {!capabilities.configured && (
        <Notice tone="warn">
          MCP ЮKassa для этого магазина не настроен: ищем только локальные заказы, счёт выставить нельзя.{" "}
          <Link href="/merchant/setup" className="font-medium underline">
            Подключить
          </Link>
        </Notice>
      )}
      {!policyEnabled && <Notice tone="warn">Модуль возврата продаж выключен в правилах магазина: агент никому не пишет (действие «Подождать»).</Notice>}

      {scanResult && (
        <Notice tone="ok">
          {scanResult.text}
          {scanResult.note && <div className="mt-1 text-xs">{scanResult.note}</div>}
        </Notice>
      )}
      <ErrorBox error={error} onRetry={() => void load()} />

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        <Kpi label="Незавершённых заказов" value={cases.length} hint={`в работе на ${formatMoney(openSum)}`} />
        <Kpi label="Ждут одобрения" value={<span className={count((c) => c.canApprove) > 0 ? "text-violet-700" : undefined}>{count((c) => c.canApprove)}</span>} hint="счёт выставит сотрудник" />
        <Kpi label="Счёт выставлен" value={count((c) => c.state === "INVOICE_SENT" || c.state === "INVOICE_CREATING")} />
        <Kpi label="Переданы менеджеру" value={count((c) => c.state === "ESCALATED")} />
        <Kpi label="Возвращено продаж" value={<span className="text-emerald-700">{recovered.length}</span>} hint={recovered.length ? `${formatMoney(recoveredSum)} · подтверждено get_payment` : "подтверждение только через get_payment"} />
      </div>

      <div className="grid gap-6 lg:grid-cols-5">
        <div className="space-y-6 lg:col-span-2">
          <CasesList cases={cases} selectedId={selected?.id ?? null} onSelect={setSelectedId} now={now} />
          <PolicyCard policy={policy} />
        </div>
        <div className="lg:col-span-3">
          {selected ? (
            <CaseDetailPanel key={selected.id} listCase={selected} capabilities={capabilities} onChanged={load} />
          ) : (
            <Card title="Детали заказа">
              <Empty>Выберите заказ слева или нажмите «Найти неоплаченные заказы».</Empty>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}

function CasesList({ cases, selectedId, onSelect, now }: { cases: RecoveryCaseView[]; selectedId: string | null; onSelect: (id: string) => void; now: number }) {
  return (
    <Card title={<span className="flex items-center gap-2">Заказы без оплаты {cases.length > 0 && <span className="rounded-full bg-slate-200 px-2 py-0.5 text-xs font-bold text-slate-700">{cases.length}</span>}</span>}>
      {cases.length === 0 ? (
        <Empty>Пока ничего не найдено. Нажмите «Найти неоплаченные заказы» — агент проверит заказы магазина и платежи в ЮKassa.</Empty>
      ) : (
        <ul className="-mx-2 max-h-[40rem] space-y-1 overflow-y-auto px-2">
          {cases.map((c) => {
            const plan = readPlan(c.plan);
            const age = ageMinutes(c.orderCreatedAt ?? c.createdAt, now);
            const active = c.id === selectedId;
            return (
              <li key={c.id}>
                <button
                  type="button"
                  onClick={() => onSelect(c.id)}
                  aria-current={active ? "true" : undefined}
                  className={cx("w-full rounded-lg border p-2.5 text-left transition", active ? "border-indigo-400 bg-indigo-50/70 ring-1 ring-indigo-300" : "border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50")}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-sm font-semibold text-slate-900">{c.promiseCode ?? (c.externalPaymentId ? `${c.externalPaymentId.slice(0, 10)}…` : "—")}</span>
                      <CaseSourceBadge source={c.source} />
                      {isDemoCase(c) && <SourceBadge source="DEMO" />}
                    </span>
                    <span className="text-sm font-semibold text-slate-900">{formatMoney(c.amountMinor, c.currency)}</span>
                  </div>
                  <div className="mt-1 truncate text-xs text-slate-600" title={c.description}>
                    {c.description || "—"}
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs">
                    <StateBadge state={c.state} />
                    {c.reason && <span className="rounded-full bg-fuchsia-50 px-2 py-0.5 text-fuchsia-800 ring-1 ring-fuchsia-200">{REASON_LABEL[c.reason] ?? c.reason}</span>}
                    {plan && <span className="text-slate-500">→ {ACTION_LABEL[plan.action] ?? plan.action}</span>}
                    <span className="ml-auto text-slate-500">{age !== null ? (c.orderCreatedAt ? `заказ ${formatAge(age)} назад` : `найден ${formatAge(age)} назад`) : ""}</span>
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

function PolicyCard({ policy }: { policy: Record<string, unknown> | null }) {
  const rows = policyRows(policy);
  return (
    <Card title="Правила магазина" actions={<SourceBadge source="LIVE_APP">Policy Engine</SourceBadge>}>
      {rows.length === 0 ? (
        <Empty>Правила не получены.</Empty>
      ) : (
        <>
          <dl className="grid grid-cols-1 gap-x-4 gap-y-1 text-xs sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2">
            {rows.map((r) => (
              <div key={r.label} className="flex justify-between gap-2 border-b border-slate-100 py-1">
                <dt className="text-slate-500">{r.label}</dt>
                <dd className="text-right font-medium text-slate-800">{r.value}</dd>
              </div>
            ))}
          </dl>
          <p className="mt-2 text-[11px] text-slate-500">Эти правила проверяет код, а не модель. Скидка и сумма считаются из условий исходного заказа. Правила задаются в конфигурации магазина (раздел salesRecovery).</p>
        </>
      )}
    </Card>
  );
}
