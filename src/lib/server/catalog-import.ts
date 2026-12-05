import "server-only";
import { CatalogItemInputSchema, type CatalogItemInput } from "@/lib/domain/schemas";
import { majorToMinor } from "@/lib/domain/money";
import { catalog, merchants, type Merchant } from "./repo";
import { tx } from "./db";

export type ImportRowError = { row: number; sku: string | null; errors: string[] };
export type ImportReport = {
  format: "csv" | "json";
  dryRun: boolean;
  total: number;
  valid: number;
  invalid: number;
  created: number;
  updated: number;
  errors: ImportRowError[];
  /** Categories of valid rows that the tenant config did not list; a real import adds them to config.categories. */
  newCategories: string[];
  preview: Array<{ sku: string; name: string; category: string; priceMinor: number; stock: number; active: boolean }>;
};

/** RFC-4180-ish CSV parser: quotes, escaped quotes, commas/semicolons, CRLF. */
export function parseCsv(text: string): Record<string, string>[] {
  const src = text.replace(/^﻿/, "");
  const firstLine = src.split(/\r?\n/, 1)[0] ?? "";
  const delim = (firstLine.match(/;/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? ";" : ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
      continue;
    }
    if (c === '"') quoted = true;
    else if (c === delim) {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  const nonEmpty = rows.filter((r) => r.some((x) => x.trim() !== ""));
  if (nonEmpty.length === 0) return [];
  const header = nonEmpty[0].map((h) => h.trim());
  return nonEmpty.slice(1).map((r) => Object.fromEntries(header.map((h, idx) => [h, (r[idx] ?? "").trim()])));
}

function rowsFrom(format: "csv" | "json", content: string): unknown[] {
  if (format === "csv") return parseCsv(content);
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error("JSON не разобран: проверьте синтаксис");
  }
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === "object" && Array.isArray((parsed as { items?: unknown }).items)) return (parsed as { items: unknown[] }).items;
  throw new Error("Ожидается массив товаров или объект { items: [...] }");
}

/**
 * Validates each row with the same schema as the API; invalid rows are reported and never written.
 * dryRun=true only validates. Valid rows are upserted by SKU in one transaction, and categories
 * not yet in the tenant config are appended to config.categories (reported as newCategories).
 */
export function importCatalog(merchant: Merchant, format: "csv" | "json", content: string, dryRun: boolean): ImportReport {
  let raw: unknown[];
  try {
    raw = rowsFrom(format, content);
  } catch (e) {
    return { format, dryRun, total: 0, valid: 0, invalid: 1, created: 0, updated: 0, errors: [{ row: 0, sku: null, errors: [(e as Error).message] }], newCategories: [], preview: [] };
  }
  const valid: CatalogItemInput[] = [];
  const errors: ImportRowError[] = [];
  const seen = new Set<string>();
  raw.forEach((r, idx) => {
    const res = CatalogItemInputSchema.safeParse(r);
    const sku = r && typeof r === "object" && "sku" in r ? String((r as { sku: unknown }).sku) : null;
    if (!res.success) {
      errors.push({ row: idx + 1, sku, errors: res.error.issues.map((i) => `${i.path.join(".") || "строка"}: ${i.message}`) });
      return;
    }
    if (res.data.currency !== merchant.currency) {
      errors.push({ row: idx + 1, sku, errors: [`currency: магазин работает в ${merchant.currency}`] });
      return;
    }
    if (seen.has(res.data.sku)) {
      errors.push({ row: idx + 1, sku, errors: ["sku: дубликат в файле"] });
      return;
    }
    seen.add(res.data.sku);
    valid.push(res.data);
  });
  // The AI assistant may only pick a category from config.categories, and search filters by exact category,
  // so a category that exists only in the catalog would make its items unreachable in AI mode.
  // (Dry-run validation may be called with a minimal merchant that has no config.)
  const known = merchant.config?.categories ?? [];
  const newCategories = [...new Set(valid.map((v) => v.category))].filter((c) => !known.includes(c));
  let created = 0;
  let updated = 0;
  const preview = valid.map((v) => ({ sku: v.sku, name: v.name, category: v.category, priceMinor: majorToMinor(v.price), stock: v.stock, active: v.active }));
  if (!dryRun && valid.length) {
    tx(() => {
      for (const v of valid) {
        if (catalog.getBySku(merchant.id, v.sku)) updated++;
        else created++;
        catalog.upsert(merchant.id, {
          sku: v.sku,
          name: v.name,
          description: v.description,
          category: v.category,
          priceMinor: majorToMinor(v.price),
          currency: v.currency,
          stock: v.stock,
          attributes: v.attributes,
          active: v.active,
        });
      }
      if (newCategories.length) {
        const current = merchants.get(merchant.id)?.config ?? merchant.config;
        const missing = newCategories.filter((c) => !current.categories.includes(c));
        if (missing.length) merchants.updateConfig(merchant.id, { ...current, categories: [...current.categories, ...missing] });
      }
    });
  }
  return { format, dryRun, total: raw.length, valid: valid.length, invalid: errors.length, created, updated, errors, newCategories, preview: preview.slice(0, 50) };
}
