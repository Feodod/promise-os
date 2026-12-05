"use client";

import { useEffect, useState } from "react";
import { Button, cx } from "@/components/ui";
import { formatMoney } from "@/lib/client/format";
import { attributeTags, maxQty, type ShopItem, type AttrValue } from "./shop-types";

const TONE: Record<"neutral" | "ok" | "warn", string> = {
  neutral: "bg-slate-100 text-slate-700",
  ok: "bg-emerald-50 text-emerald-800 ring-1 ring-emerald-200",
  warn: "bg-amber-50 text-amber-900 ring-1 ring-amber-200",
};

export function AttributeTags({ attributes, limit }: { attributes: Record<string, AttrValue>; limit?: number }) {
  const tags = attributeTags(attributes);
  const shown = limit ? tags.slice(0, limit) : tags;
  if (tags.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-1">
      {shown.map((t) => (
        <li key={t.key} className={cx("rounded px-1.5 py-0.5 text-[11px] leading-tight", TONE[t.tone])}>
          {t.text}
        </li>
      ))}
      {limit && tags.length > limit && <li className="px-1 py-0.5 text-[11px] text-slate-500">+{tags.length - limit}</li>}
    </ul>
  );
}

export function StockLabel({ stock }: { stock: number }) {
  if (stock <= 0) return <span className="text-xs font-medium text-rose-700">Нет в наличии</span>;
  if (stock <= 3) return <span className="text-xs font-medium text-amber-700">Осталось {stock} шт.</span>;
  return <span className="text-xs text-emerald-700">В наличии: {stock} шт.</span>;
}

function Placeholder({ item, className }: { item: ShopItem; className?: string }) {
  return (
    <div aria-hidden className={cx("flex items-center justify-center rounded-lg bg-gradient-to-br from-indigo-50 to-slate-100 font-black text-indigo-300", className)}>
      {item.name.replace(/[^A-Za-zА-Яа-яЁё]/g, "").slice(0, 1) || "?"}
    </div>
  );
}

export function ProductCard({ item, inCart, onOpen, onAdd }: { item: ShopItem; inCart: number; onOpen: () => void; onAdd: () => void }) {
  const max = maxQty(item);
  const canAdd = max > 0 && inCart < max;
  return (
    <article className="flex flex-col rounded-xl border border-slate-200 bg-white p-3 shadow-sm">
      <button type="button" onClick={onOpen} className="text-left" aria-label={`Подробнее: ${item.name}`}>
        <Placeholder item={item} className="h-28 text-4xl" />
        <div className="mt-2 text-xs text-slate-500">{item.category}</div>
        <h3 className="font-semibold text-slate-900 hover:text-indigo-700">{item.name}</h3>
      </button>
      <p className="mt-1 line-clamp-2 text-xs text-slate-600">{item.description}</p>
      <div className="mt-2">
        <AttributeTags attributes={item.attributes} limit={3} />
      </div>
      <div className="mt-auto pt-3">
        <div className="flex items-end justify-between gap-2">
          <div className="text-lg font-bold text-slate-900">{formatMoney(item.priceMinor, item.currency)}</div>
          <StockLabel stock={item.stock} />
        </div>
        <div className="mt-2 flex gap-2">
          <Button variant="secondary" className="flex-1" onClick={onOpen}>
            Подробнее
          </Button>
          <Button className="flex-1" disabled={!canAdd} onClick={onAdd} title={max === 0 ? "Нет в наличии" : !canAdd ? "В корзине максимум доступного" : undefined}>
            {max === 0 ? "Нет в наличии" : inCart > 0 ? `В корзине: ${inCart}` : "В корзину"}
          </Button>
        </div>
        {inCart > 0 && canAdd && <div className="mt-1 text-center text-[11px] text-slate-500">Нажмите ещё раз, чтобы добавить +1</div>}
      </div>
    </article>
  );
}

export function ProductModal({ item, inCart, onAdd, onClose }: { item: ShopItem; inCart: number; onAdd: (qty: number) => void; onClose: () => void }) {
  const available = Math.max(0, maxQty(item) - inCart);
  const [qty, setQty] = useState(1);
  const safeQty = Math.min(Math.max(1, qty), Math.max(1, available));

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-40 flex items-end justify-center bg-slate-900/40 p-0 sm:items-center sm:p-4" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="product-title"
        className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-t-2xl bg-white p-5 shadow-xl sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="text-xs text-slate-500">{item.category}</div>
            <h2 id="product-title" className="text-xl font-bold text-slate-900">
              {item.name}
            </h2>
          </div>
          <button type="button" autoFocus onClick={onClose} className="rounded-md px-2 py-1 text-sm text-slate-500 hover:bg-slate-100" aria-label="Закрыть">
            ✕
          </button>
        </div>
        <Placeholder item={item} className="mt-3 h-40 text-6xl" />
        <p className="mt-3 text-sm text-slate-700">{item.description}</p>
        <div className="mt-3">
          <div className="label">Характеристики</div>
          {Object.keys(item.attributes).length > 0 ? <AttributeTags attributes={item.attributes} /> : <div className="text-xs text-slate-500">Магазин не указал характеристики.</div>}
        </div>
        <div className="mt-4 flex items-end justify-between gap-2">
          <div className="text-2xl font-bold text-slate-900">{formatMoney(item.priceMinor, item.currency)}</div>
          <StockLabel stock={item.stock} />
        </div>
        <div className="mt-1 text-[11px] text-slate-400">Артикул: {item.sku}</div>

        {item.stock <= 0 ? (
          <div className="mt-4 rounded-lg bg-slate-100 px-3 py-2 text-sm text-slate-600">Товара нет в наличии — добавить в корзину нельзя.</div>
        ) : available === 0 ? (
          <div className="mt-4 rounded-lg bg-slate-100 px-3 py-2 text-sm text-slate-600">В корзине уже {inCart} шт. — это максимум доступного количества.</div>
        ) : (
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <div className="flex items-center rounded-lg ring-1 ring-slate-300">
              <button type="button" className="px-3 py-2 text-sm disabled:text-slate-300" disabled={safeQty <= 1} onClick={() => setQty(safeQty - 1)} aria-label="Меньше">
                −
              </button>
              <span className="min-w-8 text-center text-sm font-semibold" aria-live="polite">
                {safeQty}
              </span>
              <button type="button" className="px-3 py-2 text-sm disabled:text-slate-300" disabled={safeQty >= available} onClick={() => setQty(safeQty + 1)} aria-label="Больше">
                +
              </button>
            </div>
            <Button className="flex-1" onClick={() => onAdd(safeQty)}>
              Добавить в корзину · {formatMoney(item.priceMinor * safeQty, item.currency)}
            </Button>
            {inCart > 0 && <div className="w-full text-xs text-slate-500">Уже в корзине: {inCart} шт.</div>}
          </div>
        )}
      </div>
    </div>
  );
}
