import { describe, expect, it } from "vitest";
import { importCatalog, parseCsv } from "@/lib/server/catalog-import";
import type { Merchant } from "@/lib/server/repo";

// Dry-run validation only needs the tenant currency; no database access happens.
const merchant = { id: "unit-merchant", currency: "RUB" } as Merchant;

describe("parseCsv", () => {
  it("comma-delimited with quotes, escaped quotes and embedded commas/newlines", () => {
    const csv = 'sku,name,description,price\r\nb-1,"Букет ""Классика""","Розы, эвкалипт\nи лента",3500\r\nb-2,Простой,,100\r\n';
    expect(parseCsv(csv)).toEqual([
      { sku: "b-1", name: 'Букет "Классика"', description: "Розы, эвкалипт\nи лента", price: "3500" },
      { sku: "b-2", name: "Простой", description: "", price: "100" },
    ]);
  });

  it("detects semicolons (Excel RU export) and keeps commas inside values", () => {
    const csv = "sku;name;price;description\nb-1;Букет;3500,50;Розы, тюльпаны\n";
    expect(parseCsv(csv)).toEqual([{ sku: "b-1", name: "Букет", price: "3500,50", description: "Розы, тюльпаны" }]);
  });

  it("strips BOM, trims headers/values, skips blank lines, pads missing cells", () => {
    const csv = "﻿ sku , name ,price\n\n a , b \n\nc\n";
    expect(parseCsv(csv)).toEqual([
      { sku: "a", name: "b", price: "" },
      { sku: "c", name: "", price: "" },
    ]);
  });

  it("handles a last line without newline and empty input", () => {
    expect(parseCsv("a,b\n1,2")).toEqual([{ a: "1", b: "2" }]);
    expect(parseCsv("")).toEqual([]);
    expect(parseCsv("a,b\n")).toEqual([]);
  });
});

describe("importCatalog (dry run) schema validation", () => {
  it("valid rows pass with prices converted to minor units", () => {
    const csv = 'sku;name;category;price;stock;attributes;active\nrose-1;Розы;Букеты;3500.50;5;"{""prepMinutes"":30}";да\nrose-2;Тюльпаны;Букеты;1200;0;;false\n';
    const r = importCatalog(merchant, "csv", csv, true);
    expect(r.errors).toEqual([]);
    expect(r).toMatchObject({ format: "csv", dryRun: true, total: 2, valid: 2, invalid: 0, created: 0, updated: 0 });
    expect(r.preview).toEqual([
      { sku: "rose-1", name: "Розы", category: "Букеты", priceMinor: 350_050, stock: 5, active: true },
      { sku: "rose-2", name: "Тюльпаны", category: "Букеты", priceMinor: 120_000, stock: 0, active: false },
    ]);
  });

  it("invalid rows are reported per row and never counted as valid", () => {
    const csv = [
      "sku,name,category,price,stock,currency,attributes",
      "ok-1,Норм,Букеты,100,1,RUB,",
      "bad sku!,Плохой SKU,Букеты,100,1,RUB,",
      "neg-price,Минус,Букеты,-5,1,RUB,",
      "no-stock,Без остатка,Букеты,100,-1,RUB,",
      "usd,Доллары,Букеты,100,1,USD,",
      "ok-1,Дубликат,Букеты,100,1,RUB,",
      "attrs,Плохие атрибуты,Букеты,100,1,RUB,not-json",
      ",Без SKU,Букеты,100,1,RUB,",
    ].join("\n");
    const r = importCatalog(merchant, "csv", csv, true);
    expect(r.total).toBe(8);
    expect(r.valid).toBe(1);
    expect(r.invalid).toBe(7);
    const byRow = new Map(r.errors.map((e) => [e.row, e.errors.join(" | ")]));
    expect(byRow.get(2)).toMatch(/sku/);
    expect(byRow.get(3)).toMatch(/price/);
    expect(byRow.get(4)).toMatch(/stock/);
    expect(byRow.get(5)).toMatch(/currency/);
    expect(byRow.get(6)).toMatch(/дубликат/);
    expect(byRow.get(7)).toMatch(/attributes/);
    expect(byRow.get(8)).toMatch(/sku/);
  });

  it("unknown columns are rejected (strict schema)", () => {
    const r = importCatalog(merchant, "csv", "sku,name,category,price,stock,discount\na,b,c,1,1,50\n", true);
    expect(r.valid).toBe(0);
    expect(r.errors[0].errors.join(" ")).toMatch(/discount|Unrecognized|unrecognized/i);
  });

  it("JSON input: array or { items }, and broken JSON is reported", () => {
    const items = [{ sku: "j-1", name: "JSON", category: "Букеты", price: 10, stock: 1 }];
    expect(importCatalog(merchant, "json", JSON.stringify(items), true).valid).toBe(1);
    expect(importCatalog(merchant, "json", JSON.stringify({ items }), true).valid).toBe(1);
    const broken = importCatalog(merchant, "json", "{nope", true);
    expect(broken.valid).toBe(0);
    expect(broken.errors[0].errors[0]).toMatch(/JSON/);
    const wrongShape = importCatalog(merchant, "json", JSON.stringify({ foo: 1 }), true);
    expect(wrongShape.errors[0].errors[0]).toMatch(/массив/);
  });
});
