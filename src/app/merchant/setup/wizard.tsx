"use client";

import Link from "next/link";
import { useState, type ReactNode } from "react";
import { api } from "@/lib/client/api";
import { formatMoney } from "@/lib/client/format";
import type { AutonomousAction, MerchantPolicy } from "@/lib/domain/schemas";
import { Button, Card, Notice, SourceBadge, cx } from "@/components/ui";
import { ACTION_LABEL, ALL_ACTIONS, APPROVER_LABEL, ApiErrorView, IssueList, TIMEZONES, type FieldIssue } from "./shared";
import {
  EMPTY_DRAFT,
  PAYMENT_MODES,
  PAYMENT_SUBJECTS,
  TAX_SYSTEMS,
  VAT_CODES,
  buildBody,
  demoDraft,
  slugify,
  splitCategories,
  validateDeliveryAndPolicy,
  validateProfile,
  validateReceipt,
  type DeliveryDraft,
  type WizardDraft,
} from "./wizard-model";
import { CatalogImport, McpConnect } from "./step5";

const STEPS = ["Профиль", "Доставка и политика", "Чеки (54-ФЗ)", "Создание", "Каталог и MCP"] as const;

export function SetupWizard({ onTenantChanged }: { onTenantChanged: () => void }) {
  const [step, setStep] = useState(0);
  const [draft, setDraft] = useState<WizardDraft>(EMPTY_DRAFT);
  const [issues, setIssues] = useState<FieldIssue[]>([]);
  const [created, setCreated] = useState<{ id: string; name: string } | null>(null);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<unknown>(null);

  const set = <K extends keyof WizardDraft>(k: K, v: WizardDraft[K]) => setDraft((d) => ({ ...d, [k]: v }));

  const validators = [validateProfile, validateDeliveryAndPolicy, validateReceipt];

  function goTo(target: number) {
    if (created) {
      if (target === 4) setStep(4);
      return;
    }
    if (target <= step) {
      setIssues([]);
      setStep(target);
      return;
    }
    // Moving forward: every step in between must be valid.
    for (let s = step; s < target && s < 3; s++) {
      const found = validators[s](draft);
      if (found.length) {
        setIssues(found);
        setStep(s);
        return;
      }
    }
    setIssues([]);
    if (target <= 3) setStep(target);
  }

  async function create() {
    const { body, issues: found } = buildBody(draft);
    setIssues(found);
    if (!body) return;
    setCreating(true);
    setCreateError(null);
    try {
      const r = await api<{ id: string }>("/api/merchant/tenants", { body });
      setCreated({ id: r.id, name: body.name });
      setStep(4);
      onTenantChanged();
    } catch (e) {
      setCreateError(e);
    } finally {
      setCreating(false);
    }
  }

  function restart() {
    setDraft(EMPTY_DRAFT);
    setCreated(null);
    setCreateError(null);
    setIssues([]);
    setStep(0);
  }

  const preview = step === 3 ? buildBody(draft) : null;

  return (
    <Card
      title="Подключение нового магазина"
      actions={
        <div className="flex flex-wrap gap-2">
          {!created && (
            <Button
              variant="secondary"
              onClick={() => {
                setDraft(demoDraft());
                setIssues([]);
              }}
            >
              Заполнить демо-данными
            </Button>
          )}
          <Button variant="ghost" onClick={restart}>
            Начать заново
          </Button>
        </div>
      }
    >
      <p className="mb-4 text-sm text-slate-600">
        Новый магазин подключается только конфигурацией: профиль, доставка, политика агента, чеки, каталог и токен MCP ЮKassa. Код не меняется.
      </p>

      <ol className="mb-5 grid grid-cols-5 gap-1 sm:gap-2" aria-label="Шаги мастера">
        {STEPS.map((label, i) => {
          const done = created ? i < 4 : i < step;
          const active = i === step;
          const reachable = created ? i === 4 : i <= 3;
          return (
            <li key={label}>
              <button
                type="button"
                onClick={() => goTo(i)}
                disabled={!reachable}
                aria-current={active ? "step" : undefined}
                className={cx("flex w-full flex-col items-center gap-1 rounded-lg px-1 py-2 text-center text-xs transition disabled:cursor-not-allowed", active ? "bg-indigo-50" : "hover:bg-slate-50")}
              >
                <span
                  className={cx(
                    "flex h-7 w-7 items-center justify-center rounded-full text-xs font-semibold",
                    active ? "bg-indigo-600 text-white" : done ? "bg-emerald-500 text-white" : "bg-slate-200 text-slate-600",
                  )}
                >
                  {done ? "✓" : i + 1}
                </span>
                <span className={cx("hidden sm:block", active ? "font-semibold text-indigo-800" : "text-slate-600")}>{label}</span>
              </button>
            </li>
          );
        })}
      </ol>
      <div className="mb-4 h-1.5 overflow-hidden rounded-full bg-slate-100">
        <div className="h-full bg-indigo-500 transition-all" style={{ width: `${((created ? 5 : step) / 5) * 100}%` }} />
      </div>
      <h3 className="mb-3 text-sm font-semibold text-slate-800 sm:hidden">
        Шаг {step + 1}. {STEPS[step]}
      </h3>

      {step === 0 && <StepProfile draft={draft} set={set} />}
      {step === 1 && <StepDelivery draft={draft} set={set} />}
      {step === 2 && <StepReceipt draft={draft} set={set} />}
      {step === 3 && preview && (
        <StepCreate draft={draft} previewJson={preview.body ? JSON.stringify(preview.body, null, 2) : null} createError={createError} />
      )}
      {step === 4 && created && <StepCatalogMcp created={created} onChanged={onTenantChanged} />}

      {issues.length > 0 && (
        <div role="alert" className="mt-4 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">
          <div className="font-medium">Исправьте поля:</div>
          <IssueList issues={issues} />
        </div>
      )}

      {step < 4 && (
        <div className="mt-5 flex flex-wrap justify-between gap-2 border-t border-slate-100 pt-4">
          <Button variant="secondary" onClick={() => goTo(step - 1)} disabled={step === 0 || creating}>
            ← Назад
          </Button>
          {step < 3 ? (
            <Button onClick={() => goTo(step + 1)}>Далее →</Button>
          ) : (
            <Button onClick={() => void create()} loading={creating}>
              Создать магазин
            </Button>
          )}
        </div>
      )}
    </Card>
  );
}

type StepProps = { draft: WizardDraft; set: <K extends keyof WizardDraft>(k: K, v: WizardDraft[K]) => void };

function Field({ label, htmlFor, hint, children, className }: { label: string; htmlFor?: string; hint?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <div className={className}>
      <label className="label" htmlFor={htmlFor}>
        {label}
      </label>
      {children}
      {hint && <div className="mt-1 text-xs text-slate-500">{hint}</div>}
    </div>
  );
}

function StepProfile({ draft, set }: StepProps) {
  const cats = splitCategories(draft.categories);
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <Field label="Название магазина" htmlFor="w-name">
        <input id="w-name" className="input" value={draft.name} maxLength={80} onChange={(e) => set("name", e.target.value)} placeholder="Книжная лавка «Переплёт»" />
      </Field>
      <Field label="slug (идентификатор магазина)" htmlFor="w-slug" hint="Латиница в нижнем регистре, цифры и дефис, 3–40 символов. Изменить после создания нельзя.">
        <div className="flex gap-2">
          <input
            id="w-slug"
            className="input font-mono"
            value={draft.slug}
            maxLength={40}
            onChange={(e) => set("slug", e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ""))}
            placeholder="pereplet"
          />
          <Button type="button" variant="secondary" onClick={() => set("slug", slugify(draft.name))} disabled={!draft.name.trim()} className="shrink-0">
            Из названия
          </Button>
        </div>
      </Field>
      <Field label="Часовой пояс (IANA)" htmlFor="w-tz" hint="Сроки покупателя («к 18:00») считаются в этом поясе.">
        <input id="w-tz" className="input" list="w-tz-list" value={draft.timezone} onChange={(e) => set("timezone", e.target.value)} />
        <datalist id="w-tz-list">
          {TIMEZONES.map((tz) => (
            <option key={tz} value={tz} />
          ))}
        </datalist>
      </Field>
      <Field label="Тип бизнеса" htmlFor="w-bt">
        <input id="w-bt" className="input" value={draft.businessType} onChange={(e) => set("businessType", e.target.value)} placeholder="Книжный магазин с доставкой по городу" />
      </Field>
      <Field label="Приветствие AI-ассистента" htmlFor="w-greet" className="md:col-span-2">
        <textarea id="w-greet" className="input min-h-[64px]" value={draft.greeting} onChange={(e) => set("greeting", e.target.value)} placeholder="Расскажите, что ищете, к какому сроку и в какой бюджет…" />
      </Field>
      <Field
        label="Категории каталога (через запятую)"
        htmlFor="w-cats"
        hint={cats.length ? `Будет создано категорий: ${cats.length} — ${cats.join(" · ")}` : "Например: Книги, Подарочные наборы, Открытки"}
      >
        <input id="w-cats" className="input" value={draft.categories} onChange={(e) => set("categories", e.target.value)} />
      </Field>
      <Field label="Заметки для агента (тон и контекст, не правила)" htmlFor="w-notes" hint="Правила задаются политикой на шаге 2 — заметки агент использует только как контекст.">
        <input id="w-notes" className="input" value={draft.agentNotes} onChange={(e) => set("agentNotes", e.target.value)} placeholder="Подарочная упаковка бесплатна" />
      </Field>
    </div>
  );
}

function StepDelivery({ draft, set }: StepProps) {
  const updateRow = (i: number, patch: Partial<DeliveryDraft>) => set("delivery", draft.delivery.map((r, idx) => (idx === i ? { ...r, ...patch } : r)));
  const toggleAction = (a: AutonomousAction) =>
    set("allowedActions", draft.allowedActions.includes(a) ? draft.allowedActions.filter((x) => x !== a) : [...draft.allowedActions, a]);

  return (
    <div className="space-y-6">
      <section>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-slate-800">Способы доставки</h3>
          <Button
            type="button"
            variant="secondary"
            onClick={() => set("delivery", [...draft.delivery, { id: `option-${draft.delivery.length + 1}`, name: "", provider: "", etaMinutes: "120", priceRub: "0" }])}
          >
            + Добавить способ
          </Button>
        </div>
        <div className="space-y-3">
          {draft.delivery.map((r, i) => (
            <div key={i} className="grid gap-2 rounded-lg border border-slate-200 p-3 sm:grid-cols-2 lg:grid-cols-[1fr_1.4fr_1.4fr_0.8fr_0.8fr_auto] lg:items-end">
              <Field label="id" htmlFor={`d-id-${i}`}>
                <input id={`d-id-${i}`} className="input font-mono" value={r.id} onChange={(e) => updateRow(i, { id: e.target.value })} />
              </Field>
              <Field label="Название для покупателя" htmlFor={`d-name-${i}`}>
                <input id={`d-name-${i}`} className="input" value={r.name} onChange={(e) => updateRow(i, { name: e.target.value })} placeholder="Курьер, экспресс" />
              </Field>
              <Field label="Служба (provider)" htmlFor={`d-prov-${i}`}>
                <input id={`d-prov-${i}`} className="input" value={r.provider} onChange={(e) => updateRow(i, { provider: e.target.value })} placeholder="Demo Courier Express" />
              </Field>
              <Field label="Срок, мин" htmlFor={`d-eta-${i}`}>
                <input id={`d-eta-${i}`} className="input" inputMode="numeric" value={r.etaMinutes} onChange={(e) => updateRow(i, { etaMinutes: e.target.value })} />
              </Field>
              <Field label="Цена, ₽" htmlFor={`d-price-${i}`}>
                <input id={`d-price-${i}`} className="input" inputMode="decimal" value={r.priceRub} onChange={(e) => updateRow(i, { priceRub: e.target.value })} />
              </Field>
              <Button
                type="button"
                variant="ghost"
                onClick={() => set("delivery", draft.delivery.filter((_, idx) => idx !== i))}
                disabled={draft.delivery.length <= 1}
                title={draft.delivery.length <= 1 ? "Нужен хотя бы один способ доставки" : "Удалить способ"}
              >
                Удалить
              </Button>
            </div>
          ))}
        </div>
      </section>

      <section className="grid gap-4 md:grid-cols-2">
        <div className="space-y-3">
          <h3 className="text-sm font-semibold text-slate-800">Политика агента</h3>
          <Field label="Бюджет спасения обещания, ₽ на заказ" htmlFor="w-budget" hint="Сколько магазин готов доплатить, чтобы выполнить обещание (например, экспресс-курьер).">
            <input id="w-budget" className="input" inputMode="decimal" value={draft.rescueBudgetRub} onChange={(e) => set("rescueBudgetRub", e.target.value)} />
          </Field>
          <Field label="Кто одобряет план восстановления" htmlFor="w-approver">
            <select id="w-approver" className="input" value={draft.recoveryApprover} onChange={(e) => set("recoveryApprover", e.target.value as MerchantPolicy["recoveryApprover"])}>
              {(Object.keys(APPROVER_LABEL) as MerchantPolicy["recoveryApprover"][]).map((k) => (
                <option key={k} value={k}>
                  {k} — {APPROVER_LABEL[k]}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Минимальный запас между заказом и сроком, мин" htmlFor="w-lead" hint="Если до срока меньше — агент не обещает успеть.">
            <input id="w-lead" className="input" inputMode="numeric" value={draft.minLeadMinutes} onChange={(e) => set("minLeadMinutes", e.target.value)} />
          </Field>
        </div>
        <div className="space-y-2">
          <div className="label mt-7">Разрешённые автономные действия</div>
          {ALL_ACTIONS.map((a) => (
            <label key={a} className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-0.5" checked={draft.allowedActions.includes(a)} onChange={() => toggleAction(a)} />
              <span>
                {ACTION_LABEL[a]} <code className="text-xs text-slate-400">{a}</code>
              </span>
            </label>
          ))}
          <div className="label pt-2">Согласие покупателя</div>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-0.5" checked={draft.requireBuyerConsentForItemChange} onChange={(e) => set("requireBuyerConsentForItemChange", e.target.checked)} />
            Замена товара — только с согласия покупателя
          </label>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-0.5" checked={draft.requireBuyerConsentForPriceChange} onChange={(e) => set("requireBuyerConsentForPriceChange", e.target.checked)} />
            Изменение цены — только с согласия покупателя
          </label>
          <label className="flex items-start gap-2 text-sm text-slate-500">
            <input type="checkbox" className="mt-0.5" checked disabled readOnly />
            Возвраты всегда подтверждает сотрудник (refundsRequireHuman = true, не настраивается)
          </label>
        </div>
      </section>
    </div>
  );
}

function StepReceipt({ draft, set }: StepProps) {
  const r = draft.receipt;
  const upd = (patch: Partial<WizardDraft["receipt"]>) => set("receipt", { ...r, ...patch });
  return (
    <div className="space-y-4">
      <Notice tone="info">
        MCP-сервер ЮKassa на хакатоне по умолчанию <b>требует чек</b> (54-ФЗ) в каждом <code>create_payment</code>: без блока <code>receipt</code> платёж будет отклонён. PROMISE.OS
        собирает чек из этих настроек и контакта покупателя (почта или телефон). Значения кодов — из документации ЮKassa; уточните СНО и ставку НДС у бухгалтера.
      </Notice>
      <label className="flex items-center gap-2 text-sm font-medium">
        <input type="checkbox" checked={r.enabled} onChange={(e) => upd({ enabled: e.target.checked })} />
        Передавать чек при создании платежа
      </label>
      {!r.enabled && <Notice tone="warn">Чеки выключены: если магазин ЮKassa требует чеки (на хакатоне — да), создание платежа завершится ошибкой.</Notice>}
      <div className="grid gap-4 md:grid-cols-2">
        <Field label="Система налогообложения (tax_system_code)" htmlFor="w-tax">
          <select id="w-tax" className="input" value={r.taxSystemCode} onChange={(e) => upd({ taxSystemCode: e.target.value })}>
            {TAX_SYSTEMS.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Ставка НДС (vat_code)" htmlFor="w-vat">
          <select id="w-vat" className="input" value={r.vatCode} onChange={(e) => upd({ vatCode: e.target.value })}>
            {VAT_CODES.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Предмет расчёта (payment_subject)" htmlFor="w-subj">
          <select id="w-subj" className="input" value={r.paymentSubject} onChange={(e) => upd({ paymentSubject: e.target.value })}>
            {PAYMENT_SUBJECTS.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Способ расчёта (payment_mode)" htmlFor="w-mode">
          <select id="w-mode" className="input" value={r.paymentMode} onChange={(e) => upd({ paymentMode: e.target.value })}>
            {PAYMENT_MODES.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        </Field>
      </div>
    </div>
  );
}

function StepCreate({ draft, previewJson, createError }: { draft: WizardDraft; previewJson: string | null; createError: unknown }) {
  const cats = splitCategories(draft.categories);
  return (
    <div className="space-y-4">
      <div className="grid gap-3 text-sm sm:grid-cols-2">
        <Summary label="Магазин" value={`${draft.name || "—"} (${draft.slug || "—"})`} />
        <Summary label="Часовой пояс / валюта" value={`${draft.timezone} · RUB`} />
        <Summary label="Категории" value={cats.join(", ") || "—"} />
        <Summary
          label="Доставка"
          value={draft.delivery.map((d) => `${d.name || d.id}: ${d.etaMinutes} мин, ${previewMoney(d.priceRub)}`).join("; ")}
        />
        <Summary
          label="Политика"
          value={`бюджет ${previewMoney(draft.rescueBudgetRub)}, ${draft.recoveryApprover}, запас ${draft.minLeadMinutes} мин; действия: ${draft.allowedActions.join(", ") || "нет"}`}
        />
        <Summary label="Чеки" value={draft.receipt.enabled ? `да · СНО ${draft.receipt.taxSystemCode} · НДС ${draft.receipt.vatCode} · ${draft.receipt.paymentSubject} · ${draft.receipt.paymentMode}` : "выключены"} />
        <Summary label="Режимы" value="AI-ассистент + обычный магазин (для A/B-сравнения), демо-заказы без оплаты разрешены" />
      </div>
      <Notice tone="info">
        «Создать магазин» отправит <code>POST /api/merchant/tenants</code>. Сервер проверит данные теми же zod-схемами и переключит текущий магазин (cookie) на новый — дальше витрина,
        ассистент и Mission Control будут работать с ним.
      </Notice>
      {previewJson && (
        <details className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs">
          <summary className="cursor-pointer font-medium text-slate-700">Конфигурация (JSON), которая уйдёт на сервер</summary>
          <pre className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap break-all">{previewJson}</pre>
        </details>
      )}
      <ApiErrorView error={createError} />
    </div>
  );
}

function previewMoney(rub: string): string {
  const n = Number(rub.replace(",", "."));
  return Number.isFinite(n) && n >= 0 ? formatMoney(Math.round(n * 100)) : rub;
}

function Summary({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg bg-slate-50 px-3 py-2">
      <div className="text-xs text-slate-500">{label}</div>
      <div className="text-slate-800">{value}</div>
    </div>
  );
}

function StepCatalogMcp({ created, onChanged }: { created: { id: string; name: string }; onChanged: () => void }) {
  return (
    <div className="space-y-6">
      <Notice tone="ok">
        Магазин <b>{created.name}</b> (<code>{created.id}</code>) создан, текущий магазин переключён на него. Шапка сайта обновит название после перезагрузки страницы.
      </Notice>
      <CatalogImport onImported={onChanged} />
      <McpConnect onChanged={onChanged} />
      <section className="rounded-lg border border-slate-200 p-4">
        <h3 className="mb-2 flex items-center gap-2 text-sm font-semibold text-slate-800">
          Готово — проверьте магазин <SourceBadge source="LIVE_APP" />
        </h3>
        <div className="flex flex-wrap gap-2">
          <Link href="/shop" className="rounded-lg bg-white px-3 py-2 text-sm font-medium text-slate-800 ring-1 ring-slate-300 hover:bg-slate-50">
            Обычный магазин →
          </Link>
          <Link href="/assistant" className="rounded-lg bg-indigo-600 px-3 py-2 text-sm font-medium text-white hover:bg-indigo-700">
            AI-ассистент →
          </Link>
          <Link href="/merchant" className="rounded-lg bg-white px-3 py-2 text-sm font-medium text-slate-800 ring-1 ring-slate-300 hover:bg-slate-50">
            Mission Control →
          </Link>
        </div>
      </section>
    </div>
  );
}
