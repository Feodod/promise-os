"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api } from "@/lib/client/api";
import { formatMoney } from "@/lib/client/format";
import type { AutonomousAction, MerchantPolicy } from "@/lib/domain/schemas";
import { Button, Card, Empty, Loading, Notice, SourceBadge, cx } from "@/components/ui";
import {
  ACTION_LABEL,
  ALL_ACTIONS,
  APPROVER_LABEL,
  ApiErrorView,
  IssueList,
  isAuthError,
  minorToRubInput,
  parseIntStrict,
  rubToMinor,
  type CatalogListResponse,
  type FieldIssue,
  type TenantSummary,
} from "./shared";

type PolicyDraft = {
  rescueBudgetRub: string;
  allowedActions: AutonomousAction[];
  recoveryApprover: MerchantPolicy["recoveryApprover"];
  minLeadMinutes: string;
  requireBuyerConsentForItemChange: boolean;
  requireBuyerConsentForPriceChange: boolean;
};

function draftFrom(p: MerchantPolicy): PolicyDraft {
  return {
    rescueBudgetRub: minorToRubInput(p.rescueBudgetMinor),
    allowedActions: [...p.allowedActions],
    recoveryApprover: p.recoveryApprover,
    minLeadMinutes: String(p.minLeadMinutes),
    requireBuyerConsentForItemChange: p.requireBuyerConsentForItemChange,
    requireBuyerConsentForPriceChange: p.requireBuyerConsentForPriceChange,
  };
}

/** Compact editor of the current tenant's policy: GET/PATCH /api/merchant/config. Shows that rules change without code. */
export function CurrentTenantEditor({ reloadKey }: { reloadKey: number }) {
  const [tenant, setTenant] = useState<TenantSummary | null>(null);
  const [draft, setDraft] = useState<PolicyDraft | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<unknown>(null);
  const [localIssues, setLocalIssues] = useState<FieldIssue[]>([]);
  const [savedAt, setSavedAt] = useState<string | null>(null);

  // Only sets state after the request settles, so it is safe to call from an effect.
  const fetchTenant = useCallback(
    () =>
      api<TenantSummary>("/api/merchant/config")
        .then(
          (t) => {
            setTenant(t);
            setDraft(draftFrom(t.policy));
            setLoadError(null);
          },
          (e: unknown) => setLoadError(e),
        )
        .finally(() => setLoading(false)),
    [],
  );

  useEffect(() => {
    void fetchTenant();
  }, [fetchTenant, reloadKey]);

  const load = () => {
    setLoading(true);
    setLoadError(null);
    void fetchTenant();
  };

  const dirty = tenant && draft ? JSON.stringify(draftFrom(tenant.policy)) !== JSON.stringify(draft) : false;

  async function save() {
    if (!tenant || !draft) return;
    const issues: FieldIssue[] = [];
    const budget = rubToMinor(draft.rescueBudgetRub);
    if (budget === null) issues.push({ path: "rescueBudget", message: "Бюджет спасения: неотрицательная сумма в рублях" });
    const lead = parseIntStrict(draft.minLeadMinutes);
    if (lead === null) issues.push({ path: "minLeadMinutes", message: "Минимальный запас: целое число минут ≥ 0" });
    setLocalIssues(issues);
    if (issues.length || budget === null || lead === null) return;
    const policy: MerchantPolicy = {
      rescueBudgetMinor: budget,
      allowedActions: ALL_ACTIONS.filter((a) => draft.allowedActions.includes(a)),
      requireBuyerConsentForItemChange: draft.requireBuyerConsentForItemChange,
      requireBuyerConsentForPriceChange: draft.requireBuyerConsentForPriceChange,
      recoveryApprover: draft.recoveryApprover,
      minLeadMinutes: lead,
      refundsRequireHuman: true,
    };
    setSaving(true);
    setSaveError(null);
    try {
      const t = await api<TenantSummary>("/api/merchant/config", { method: "PATCH", body: { policy } });
      setTenant(t);
      setDraft(draftFrom(t.policy));
      setSavedAt(new Date().toLocaleTimeString("ru-RU"));
    } catch (e) {
      setSaveError(e);
    } finally {
      setSaving(false);
    }
  }

  const toggleAction = (a: AutonomousAction) =>
    setDraft((d) => (d ? { ...d, allowedActions: d.allowedActions.includes(a) ? d.allowedActions.filter((x) => x !== a) : [...d.allowedActions, a] } : d));

  return (
    <Card
      title={
        <span className="flex flex-wrap items-center gap-2">
          Текущий магазин {tenant && <span className="font-normal text-slate-500">· {tenant.name}</span>}
          {tenant && (tenant.mcp.liveCheckout ? <SourceBadge source="LIVE_MCP" /> : <SourceBadge source="DEMO">DEMO / NO LIVE PAYMENT</SourceBadge>)}
        </span>
      }
      actions={
        <Button variant="secondary" onClick={() => void load()} loading={loading} disabled={saving}>
          Обновить
        </Button>
      }
    >
      {loading && !tenant ? (
        <Loading />
      ) : loadError ? (
        <ApiErrorView error={loadError} onRetry={() => void load()} />
      ) : tenant && draft ? (
        <div className="space-y-4">
          <div className="grid gap-2 text-sm sm:grid-cols-2 lg:grid-cols-4">
            <Info label="slug / id" value={<code>{tenant.slug}</code>} />
            <Info label="Часовой пояс" value={tenant.timezone} />
            <Info label="Тип бизнеса" value={tenant.config.businessType} />
            <Info
              label="MCP ЮKassa"
              value={
                <span>
                  {tenant.mcp.status}
                  {tenant.mcp.tokenMasked ? ` · токен ${tenant.mcp.tokenMasked}` : " · токена нет"}
                </span>
              }
            />
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-3">
              <div>
                <label className="label" htmlFor="cur-budget">
                  Бюджет спасения обещания, ₽ (на один заказ)
                </label>
                <input
                  id="cur-budget"
                  className="input"
                  inputMode="decimal"
                  value={draft.rescueBudgetRub}
                  onChange={(e) => setDraft({ ...draft, rescueBudgetRub: e.target.value })}
                />
              </div>
              <div>
                <label className="label" htmlFor="cur-approver">
                  Кто одобряет план восстановления
                </label>
                <select
                  id="cur-approver"
                  className="input"
                  value={draft.recoveryApprover}
                  onChange={(e) => setDraft({ ...draft, recoveryApprover: e.target.value as MerchantPolicy["recoveryApprover"] })}
                >
                  {(Object.keys(APPROVER_LABEL) as MerchantPolicy["recoveryApprover"][]).map((k) => (
                    <option key={k} value={k}>
                      {APPROVER_LABEL[k]}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="label" htmlFor="cur-lead">
                  Минимальный запас между заказом и сроком, мин
                </label>
                <input
                  id="cur-lead"
                  className="input"
                  inputMode="numeric"
                  value={draft.minLeadMinutes}
                  onChange={(e) => setDraft({ ...draft, minLeadMinutes: e.target.value })}
                />
              </div>
            </div>
            <div className="space-y-2">
              <div className="label">Что агент может делать сам</div>
              {ALL_ACTIONS.map((a) => (
                <label key={a} className="flex items-start gap-2 text-sm">
                  <input type="checkbox" className="mt-0.5" checked={draft.allowedActions.includes(a)} onChange={() => toggleAction(a)} />
                  <span>
                    {ACTION_LABEL[a]} <code className="text-xs text-slate-400">{a}</code>
                  </span>
                </label>
              ))}
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={draft.requireBuyerConsentForItemChange}
                  onChange={(e) => setDraft({ ...draft, requireBuyerConsentForItemChange: e.target.checked })}
                />
                Замена товара — только с согласия покупателя
              </label>
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={draft.requireBuyerConsentForPriceChange}
                  onChange={(e) => setDraft({ ...draft, requireBuyerConsentForPriceChange: e.target.checked })}
                />
                Изменение цены — только с согласия покупателя
              </label>
              <label className="flex items-start gap-2 text-sm text-slate-500">
                <input type="checkbox" className="mt-0.5" checked disabled readOnly />
                Возвраты — всегда через сотрудника (зафиксировано, не настраивается)
              </label>
            </div>
          </div>

          {localIssues.length > 0 && (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">
              <IssueList issues={localIssues} />
            </div>
          )}
          <ApiErrorView error={saveError} />
          <div className="flex flex-wrap items-center gap-3">
            <Button onClick={() => void save()} loading={saving} disabled={!dirty}>
              Сохранить политику
            </Button>
            <Button variant="ghost" onClick={() => setDraft(draftFrom(tenant.policy))} disabled={!dirty || saving}>
              Отменить изменения
            </Button>
            {savedAt && !dirty && <span className="text-xs text-emerald-700">Сохранено в {savedAt} — агент применит правила к следующим решениям, без деплоя.</span>}
          </div>
        </div>
      ) : null}
    </Card>
  );
}

function Info({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="rounded-lg bg-slate-50 px-3 py-2">
      <div className="text-xs text-slate-500">{label}</div>
      <div className="truncate font-medium text-slate-800">{value}</div>
    </div>
  );
}

/** Read-only list of the current tenant's catalog (GET /api/merchant/catalog). */
export function CatalogList({ reloadKey }: { reloadKey: number }) {
  const [items, setItems] = useState<CatalogListResponse["items"] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState(false);

  const fetchCatalog = useCallback(
    () =>
      api<CatalogListResponse>("/api/merchant/catalog")
        .then(
          (r) => {
            setItems(r.items);
            setError(null);
          },
          (e: unknown) => setError(e),
        )
        .finally(() => setLoading(false)),
    [],
  );

  useEffect(() => {
    void fetchCatalog();
  }, [fetchCatalog, reloadKey]);

  const load = () => {
    setLoading(true);
    setError(null);
    void fetchCatalog();
  };

  if (error && isAuthError(error)) return null; // the tenant editor above already shows the login notice

  return (
    <Card
      title={
        <span>
          Каталог текущего магазина {items && <span className="font-normal text-slate-500">· {items.length} SKU</span>}
        </span>
      }
      actions={
        <div className="flex gap-2">
          <Button variant="secondary" onClick={() => void load()} loading={loading}>
            Обновить
          </Button>
          <Button variant="ghost" onClick={() => setOpen((o) => !o)} disabled={!items || items.length === 0}>
            {open ? "Свернуть" : "Показать"}
          </Button>
        </div>
      }
    >
      {loading && !items ? (
        <Loading />
      ) : error ? (
        <ApiErrorView error={error} onRetry={() => void load()} />
      ) : !items || items.length === 0 ? (
        <Empty>Каталог пуст. Импортируйте товары на шаге 5 мастера ниже.</Empty>
      ) : !open ? (
        <p className="text-sm text-slate-500">
          {items.filter((i) => i.active).length} активных из {items.length}. Категории: {[...new Set(items.map((i) => i.category))].join(", ")}.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-left text-sm">
            <thead className="text-xs text-slate-500">
              <tr>
                <th className="py-1 pr-2">SKU</th>
                <th className="py-1 pr-2">Название</th>
                <th className="py-1 pr-2">Категория</th>
                <th className="py-1 pr-2 text-right">Цена</th>
                <th className="py-1 pr-2 text-right">Остаток</th>
                <th className="py-1 pr-2">Атрибуты</th>
                <th className="py-1">Статус</th>
              </tr>
            </thead>
            <tbody>
              {items.map((i) => (
                <tr key={i.id} className={cx("border-t border-slate-100", !i.active && "text-slate-400")}>
                  <td className="py-1 pr-2 font-mono text-xs">{i.sku}</td>
                  <td className="py-1 pr-2">{i.name}</td>
                  <td className="py-1 pr-2">{i.category}</td>
                  <td className="py-1 pr-2 text-right whitespace-nowrap">{formatMoney(i.priceMinor)}</td>
                  <td className="py-1 pr-2 text-right">{i.stock}</td>
                  <td className="max-w-[220px] truncate py-1 pr-2 text-xs text-slate-500" title={JSON.stringify(i.attributes)}>
                    {Object.entries(i.attributes)
                      .map(([k, v]) => `${k}: ${String(v)}`)
                      .join(", ") || "—"}
                  </td>
                  <td className="py-1 text-xs">{i.active ? "активен" : "скрыт"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {items && items.length > 0 && <div className="mt-3"><Notice tone="info">Каталог только для чтения: изменения — через импорт CSV/JSON (upsert по SKU).</Notice></div>}
    </Card>
  );
}
