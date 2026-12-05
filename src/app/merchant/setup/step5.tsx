"use client";

import { useRef, useState, type ChangeEvent } from "react";
import { ApiClientError, api } from "@/lib/client/api";
import { formatDateTime, formatMoney } from "@/lib/client/format";
import { Button, Kpi, Notice, SourceBadge, cx } from "@/components/ui";
import type { ImportReport } from "@/lib/server/catalog-import";
import { ApiErrorView, type McpStatusResponse, type McpTokenResponse } from "./shared";
import type { Capabilities } from "@/lib/server/mcp/yookassa";

const MAX_CONTENT = 2_000_000;

export const SAMPLE_CSV = `sku,name,description,category,price,currency,stock,attributes,active
book-001,"Мастер и Маргарита","Роман М. Булгакова, твёрдый переплёт",Книги,690,RUB,12,"{""author"":""Булгаков"",""pages"":480,""cover"":""hard""}",true
book-002,"Маленький принц","Сказка А. де Сент-Экзюпери с иллюстрациями автора",Книги,450,RUB,20,"{""author"":""Сент-Экзюпери"",""age"":""6+""}",true
gift-001,"Набор «Книга и чай»","Книга на выбор, чай 100 г и открытка в крафтовой коробке",Подарочные наборы,1490,RUB,5,"{""wrap"":true,""weight_g"":650}",true
card-001,"Открытка «С днём рождения»","Двойная открытка с конвертом",Открытки,150.50,RUB,40,"{""size"":""A6""}",true
card-002,"Открытка «Спасибо»","Снята с продажи",Открытки,120,RUB,0,"{}",false
`;

export const SAMPLE_JSON = JSON.stringify(
  [
    { sku: "book-003", name: "Евгений Онегин", description: "Роман в стихах А. С. Пушкина", category: "Книги", price: 520, currency: "RUB", stock: 8, attributes: { author: "Пушкин", cover: "soft" }, active: true },
    { sku: "gift-002", name: "Набор «Книга и свеча»", description: "Книга, ароматическая свеча, открытка", category: "Подарочные наборы", price: 1890, stock: 3, attributes: { wrap: true } },
  ],
  null,
  2,
);

/** Catalog import (CSV/JSON) into the current tenant: dry run first, then upsert by SKU. */
export function CatalogImport({ onImported }: { onImported: () => void }) {
  const [format, setFormat] = useState<"csv" | "json">("csv");
  const [content, setContent] = useState("");
  const [fileName, setFileName] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"dry" | "real" | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [report, setReport] = useState<ImportReport | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  function onFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    setFileError(null);
    if (!file) return;
    if (file.size > MAX_CONTENT) {
      setFileError("Файл больше 2 МБ — разбейте каталог на части");
      return;
    }
    const lower = file.name.toLowerCase();
    if (lower.endsWith(".json")) setFormat("json");
    else if (lower.endsWith(".csv")) setFormat("csv");
    const reader = new FileReader();
    reader.onload = () => {
      setContent(typeof reader.result === "string" ? reader.result : "");
      setFileName(file.name);
      setReport(null);
    };
    reader.onerror = () => setFileError("Не удалось прочитать файл");
    reader.readAsText(file, "utf-8");
    e.target.value = "";
  }

  async function run(dryRun: boolean) {
    setBusy(dryRun ? "dry" : "real");
    setError(null);
    try {
      const r = await api<ImportReport>("/api/merchant/catalog/import", { body: { format, content, dryRun } });
      setReport(r);
      if (!dryRun && (r.created > 0 || r.updated > 0)) onImported();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  }

  const tooBig = content.length > MAX_CONTENT;

  return (
    <section className="space-y-3 rounded-lg border border-slate-200 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-slate-800">1. Каталог товаров</h3>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              setFormat("csv");
              setContent(SAMPLE_CSV);
              setFileName(null);
              setReport(null);
            }}
          >
            Вставить пример CSV
          </Button>
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              setFormat("json");
              setContent(SAMPLE_JSON);
              setFileName(null);
              setReport(null);
            }}
          >
            Пример JSON
          </Button>
        </div>
      </div>
      <p className="text-xs text-slate-500">
        Колонки: <code>sku,name,description,category,price,currency,stock,attributes,active</code>. Цена — в рублях (например 690 или 150.50), <code>attributes</code> — JSON-объект в
        кавычках (<code>{`"{""color"":""red""}"`}</code>), разделитель — запятая или точка с запятой. Товары с существующим SKU обновляются. Категории лучше брать из профиля магазина —
        по ним фильтрует витрина.
      </p>
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <label className="label" htmlFor="imp-format">
            Формат
          </label>
          <select id="imp-format" className="input w-auto" value={format} onChange={(e) => setFormat(e.target.value as "csv" | "json")}>
            <option value="csv">CSV</option>
            <option value="json">JSON (массив или {"{ items: [...] }"})</option>
          </select>
        </div>
        <div>
          <input ref={fileRef} type="file" accept=".csv,.json,text/csv,application/json" className="hidden" onChange={onFile} />
          <Button type="button" variant="secondary" onClick={() => fileRef.current?.click()}>
            Загрузить файл…
          </Button>
        </div>
        {fileName && <span className="text-xs text-slate-500">Файл: {fileName}</span>}
      </div>
      {fileError && <ApiErrorView error={new Error(fileError)} />}
      <textarea
        className="input min-h-[160px] font-mono text-xs"
        value={content}
        onChange={(e) => {
          setContent(e.target.value);
          setReport(null);
        }}
        placeholder="Вставьте CSV или JSON, загрузите файл или нажмите «Вставить пример CSV»"
        spellCheck={false}
      />
      {tooBig && <Notice tone="warn">Больше 2 млн символов — сервер не примет. Разбейте каталог на части.</Notice>}
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" onClick={() => void run(true)} loading={busy === "dry"} disabled={!content.trim() || tooBig || busy !== null}>
          Проверить (dry run)
        </Button>
        <Button onClick={() => void run(false)} loading={busy === "real"} disabled={!content.trim() || tooBig || busy !== null}>
          Импортировать
        </Button>
      </div>
      <ApiErrorView error={error} />
      {report && <ImportReportView report={report} />}
    </section>
  );
}

function ImportReportView({ report }: { report: ImportReport }) {
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {report.dryRun ? <SourceBadge source="TEST">DRY RUN — ничего не записано</SourceBadge> : <SourceBadge source="LIVE_APP">ЗАПИСАНО В КАТАЛОГ</SourceBadge>}
        {report.invalid > 0 && <span className="text-xs text-rose-700">Строки с ошибками не импортируются, остальные — да.</span>}
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
        <Kpi label="Всего строк" value={report.total} />
        <Kpi label="Валидных" value={<span className="text-emerald-700">{report.valid}</span>} />
        <Kpi label="С ошибками" value={<span className={report.invalid ? "text-rose-700" : undefined}>{report.invalid}</span>} />
        <Kpi label="Создано" value={report.created} hint={report.dryRun ? "dry run" : undefined} />
        <Kpi label="Обновлено" value={report.updated} hint={report.dryRun ? "dry run" : undefined} />
      </div>
      {report.newCategories.length > 0 && (
        <p className="text-sm text-slate-700">
          {report.dryRun ? "Новые категории будут добавлены в настройки магазина" : "Новые категории добавлены в настройки магазина"}
          {" (ИИ-ассистент ищет только по категориям из настроек)"}: {report.newCategories.map((c) => `«${c}»`).join(", ")}
        </p>
      )}
      {report.errors.length > 0 && (
        <div className="overflow-x-auto rounded-lg border border-rose-200">
          <table className="w-full min-w-[480px] text-left text-sm">
            <thead className="bg-rose-50 text-xs text-rose-800">
              <tr>
                <th className="px-2 py-1">Строка</th>
                <th className="px-2 py-1">SKU</th>
                <th className="px-2 py-1">Ошибки</th>
              </tr>
            </thead>
            <tbody>
              {report.errors.map((e, i) => (
                <tr key={i} className="border-t border-rose-100 align-top">
                  <td className="px-2 py-1">{e.row === 0 ? "файл" : e.row}</td>
                  <td className="px-2 py-1 font-mono text-xs">{e.sku ?? "—"}</td>
                  <td className="px-2 py-1 text-xs">
                    {e.errors.map((m, j) => (
                      <div key={j}>{m}</div>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {report.preview.length > 0 && (
        <div className="overflow-x-auto">
          <div className="mb-1 text-xs text-slate-500">Предпросмотр валидных строк{report.valid > report.preview.length ? ` (первые ${report.preview.length})` : ""}</div>
          <table className="w-full min-w-[480px] text-left text-sm">
            <thead className="text-xs text-slate-500">
              <tr>
                <th className="py-1 pr-2">SKU</th>
                <th className="py-1 pr-2">Название</th>
                <th className="py-1 pr-2">Категория</th>
                <th className="py-1 pr-2 text-right">Цена</th>
                <th className="py-1 pr-2 text-right">Остаток</th>
                <th className="py-1">Активен</th>
              </tr>
            </thead>
            <tbody>
              {report.preview.map((p) => (
                <tr key={p.sku} className={cx("border-t border-slate-100", !p.active && "text-slate-400")}>
                  <td className="py-1 pr-2 font-mono text-xs">{p.sku}</td>
                  <td className="py-1 pr-2">{p.name}</td>
                  <td className="py-1 pr-2">{p.category}</td>
                  <td className="py-1 pr-2 text-right whitespace-nowrap">{formatMoney(p.priceMinor)}</td>
                  <td className="py-1 pr-2 text-right">{p.stock}</td>
                  <td className="py-1">{p.active ? "да" : "нет"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** Stores the tenant's own MCP token (encrypted on the server) and runs tools/list discovery. */
export function McpConnect({ onChanged }: { onChanged: () => void }) {
  const [token, setToken] = useState("");
  const [gatewayId, setGatewayId] = useState("");
  const [busy, setBusy] = useState<"save" | "check" | "delete" | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [caps, setCaps] = useState<Capabilities | null>(null);
  const [tools, setTools] = useState<McpStatusResponse["tools"] | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  async function save() {
    setBusy("save");
    setError(null);
    setInfo(null);
    try {
      const r = await api<McpTokenResponse>("/api/merchant/mcp-token", { body: { token: token.trim(), gatewayId: gatewayId.trim() || undefined } });
      setCaps(r.capabilities);
      setToken("");
      setInfo("Токен сохранён в зашифрованном виде (AES-256-GCM) и в браузер больше не возвращается. Выполнено обнаружение инструментов.");
      onChanged();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  }

  async function check() {
    setBusy("check");
    setError(null);
    setInfo(null);
    try {
      const r = await api<McpStatusResponse>("/api/merchant/mcp-status?refresh=1");
      setCaps(r.capabilities);
      setTools(r.tools);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    if (!window.confirm("Отключить токен MCP у текущего магазина? Магазин перейдёт в режим DEMO / NO LIVE PAYMENT.")) return;
    setBusy("delete");
    setError(null);
    setInfo(null);
    try {
      await api<{ ok: boolean }>("/api/merchant/mcp-token", { method: "DELETE" });
      setCaps(null);
      setTools(null);
      setInfo("Токен удалён. Магазин работает в режиме DEMO / NO LIVE PAYMENT.");
      onChanged();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  }

  const noKey = error instanceof ApiClientError && error.code === "NO_ENCRYPTION_KEY";

  return (
    <section className="space-y-3 rounded-lg border border-slate-200 p-4">
      <h3 className="text-sm font-semibold text-slate-800">2. Подключение MCP ЮKassa</h3>
      <Notice tone="warn">
        Без токена магазин работает честно в режиме <b>DEMO / NO LIVE PAYMENT</b>: ассистент подбирает товары и формирует обещание, но реальный платёж через MCP ЮKassa не создаётся
        (заказ помечается как демо). С токеном платежи создаются через ваш MCP-сервер ЮKassa.
      </Notice>
      <div className="grid gap-3 md:grid-cols-[2fr_1fr]">
        <div>
          <label className="label" htmlFor="mcp-token">
            Токен MCP ЮKassa (Bearer)
          </label>
          <input
            id="mcp-token"
            type="password"
            autoComplete="off"
            className="input font-mono"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder="хранится зашифрованно, обратно не показывается"
          />
        </div>
        <div>
          <label className="label" htmlFor="mcp-gw">
            gatewayId (необязательно)
          </label>
          <input id="mcp-gw" className="input" value={gatewayId} maxLength={64} onChange={(e) => setGatewayId(e.target.value)} />
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => void save()} loading={busy === "save"} disabled={token.trim().length < 10 || busy !== null}>
          Сохранить токен
        </Button>
        <Button variant="secondary" onClick={() => void check()} loading={busy === "check"} disabled={busy !== null}>
          Проверить MCP
        </Button>
        <Button variant="ghost" onClick={() => void remove()} loading={busy === "delete"} disabled={busy !== null}>
          Отключить токен
        </Button>
      </div>
      {token.trim().length > 0 && token.trim().length < 10 && <p className="text-xs text-slate-500">Токен должен быть не короче 10 символов.</p>}
      {info && <Notice tone="ok">{info}</Notice>}
      {noKey ? (
        <Notice tone="warn">
          <b>На сервере не задан ENCRYPTION_KEY.</b> Токены магазинов хранятся только в зашифрованном виде, поэтому без ключа сохранить токен нельзя. Добавьте в серверный{" "}
          <code>.env</code> переменную <code>ENCRYPTION_KEY</code> (32 случайных байта: 64 hex-символа или base64, например <code>openssl rand -hex 32</code>) и перезапустите сервер. Пока ключа нет,
          магазин работает в режиме DEMO / NO LIVE PAYMENT.
        </Notice>
      ) : (
        <ApiErrorView error={error} />
      )}
      {caps && <CapabilitiesView caps={caps} tools={tools} />}
    </section>
  );
}

const CAP_LABELS: [keyof Capabilities, string][] = [
  ["liveCheckout", "Живая оплата (create_payment + get_payment)"],
  ["canCheckStatus", "Проверка статуса платежа"],
  ["canListPayments", "Список платежей"],
  ["canReadRefunds", "Чтение возвратов"],
  ["canCreateRefund", "Создание возврата (через сотрудника)"],
  ["canReadReceipts", "Чтение чеков"],
  ["canCreateInvoice", "Повторный счёт (create_invoice, возврат продаж)"],
  ["canReadInvoice", "Статус счёта (get_invoice)"],
];

function CapabilitiesView({ caps, tools }: { caps: Capabilities; tools: McpStatusResponse["tools"] | null }) {
  return (
    <div className="space-y-3 rounded-lg bg-slate-50 p-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        {caps.liveCheckout ? <SourceBadge source="LIVE_MCP" /> : <SourceBadge source="DEMO">DEMO / NO LIVE PAYMENT</SourceBadge>}
        <span>
          Статус: <b>{caps.status}</b>
        </span>
        <span className="text-xs text-slate-500">проверено: {formatDateTime(caps.lastCheckedAt)}</span>
      </div>
      {caps.message && <p className="text-sm text-slate-700">{caps.message}</p>}
      {caps.lastError && <p className="text-sm text-rose-700">Ошибка подключения: {caps.lastError}</p>}
      <ul className="grid gap-1 text-sm sm:grid-cols-2">
        {CAP_LABELS.map(([k, label]) => (
          <li key={k} className="flex items-center gap-2">
            <span className={cx("inline-block h-2.5 w-2.5 rounded-full", caps[k] ? "bg-emerald-500" : "bg-slate-300")} />
            {label}
          </li>
        ))}
      </ul>
      {tools && tools.length > 0 ? (
        <details open className="text-sm">
          <summary className="cursor-pointer font-medium text-slate-700">Инструменты MCP (tools/list): {tools.length}</summary>
          <ul className="mt-2 space-y-1">
            {tools.map((t) => (
              <li key={t.name} className="rounded bg-white px-2 py-1">
                <code className="font-semibold">{t.name}</code>
                {t.description && <span className="ml-2 text-xs text-slate-500">{t.description}</span>}
              </li>
            ))}
          </ul>
        </details>
      ) : caps.tools.length > 0 ? (
        <p className="text-xs text-slate-600">Инструменты: {caps.tools.join(", ")}</p>
      ) : (
        <p className="text-xs text-slate-500">Список инструментов пуст — нажмите «Проверить MCP» после сохранения токена.</p>
      )}
    </div>
  );
}
