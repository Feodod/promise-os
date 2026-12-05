"use client";

import { Button, Card, Empty, ErrorBox, Spinner, cx } from "@/components/ui";
import { formatMoney } from "@/lib/client/format";
import { formatEta, maxQty, type Cart, type DeliveryOption, type ShopItem } from "./shop-types";

export type CartStage = "cart" | "checkout";

type Props = {
  cart: Cart;
  catalog: Map<string, ShopItem>;
  deliveryOptions: DeliveryOption[];
  stage: CartStage;
  saving: boolean;
  saveError: string | null;
  checkingOut: boolean;
  checkoutError: string | null;
  onRetrySave: () => void;
  onQty: (sku: string, qty: number) => void;
  onRemove: (sku: string) => void;
  onDelivery: (id: string) => void;
  onOpenCheckout: () => void;
  onBackToCart: () => void;
  onCheckout: () => void;
};

export function cartTotals(cart: Cart, catalog: Map<string, ShopItem>, deliveryOptions: DeliveryOption[]) {
  let goods = 0;
  let count = 0;
  for (const line of cart.items) {
    const item = catalog.get(line.sku);
    if (!item) continue;
    goods += item.priceMinor * line.quantity;
    count += line.quantity;
  }
  const delivery = deliveryOptions.find((d) => d.id === cart.deliveryOptionId) ?? null;
  return { goods, count, delivery, total: goods + (delivery?.priceMinor ?? 0) };
}

export function CartPanel(p: Props) {
  const { cart, catalog, deliveryOptions } = p;
  const totals = cartTotals(cart, catalog, deliveryOptions);
  const problems = cart.items.filter((l) => {
    const item = catalog.get(l.sku);
    return !item || l.quantity > maxQty(item);
  });
  const empty = cart.items.length === 0;
  const stage: CartStage = empty ? "cart" : p.stage;

  return (
    <Card
      title={stage === "cart" ? `Корзина${totals.count ? ` · ${totals.count} шт.` : ""}` : "Оформление заказа"}
      actions={
        p.saving ? (
          <span className="flex items-center gap-1 text-xs text-slate-500">
            <Spinner className="h-3 w-3" /> Сохраняем…
          </span>
        ) : !empty ? (
          <span className="text-xs text-emerald-700">Сохранено</span>
        ) : null
      }
    >
      <div className="space-y-3">
        <ErrorBox error={p.saveError} onRetry={p.onRetrySave} />

        {empty ? (
          <Empty>Корзина пуста. Добавьте товары из каталога.</Empty>
        ) : stage === "cart" ? (
          <>
            <ul className="divide-y divide-slate-100">
              {cart.items.map((line) => {
                const item = catalog.get(line.sku);
                if (!item) {
                  return (
                    <li key={line.sku} className="flex items-center justify-between gap-2 py-2 text-sm">
                      <span className="text-rose-700">Товар {line.sku} больше недоступен</span>
                      <Button variant="ghost" onClick={() => p.onRemove(line.sku)}>
                        Удалить
                      </Button>
                    </li>
                  );
                }
                const max = maxQty(item);
                const over = line.quantity > max;
                return (
                  <li key={line.sku} className="py-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="truncate text-sm font-medium text-slate-900">{item.name}</div>
                        <div className="text-xs text-slate-500">{formatMoney(item.priceMinor, item.currency)} за шт.</div>
                      </div>
                      <div className="text-right text-sm font-semibold text-slate-900">{formatMoney(item.priceMinor * line.quantity, item.currency)}</div>
                    </div>
                    <div className="mt-1 flex items-center justify-between gap-2">
                      <div className="flex items-center rounded-lg ring-1 ring-slate-300">
                        <button
                          type="button"
                          className="px-2.5 py-1 text-sm disabled:text-slate-300"
                          disabled={line.quantity <= 1}
                          onClick={() => p.onQty(line.sku, line.quantity - 1)}
                          aria-label={`Уменьшить количество: ${item.name}`}
                        >
                          −
                        </button>
                        <span className="min-w-7 text-center text-sm font-semibold">{line.quantity}</span>
                        <button
                          type="button"
                          className="px-2.5 py-1 text-sm disabled:text-slate-300"
                          disabled={line.quantity >= max}
                          onClick={() => p.onQty(line.sku, line.quantity + 1)}
                          aria-label={`Увеличить количество: ${item.name}`}
                        >
                          +
                        </button>
                      </div>
                      <button type="button" className="text-xs text-rose-700 hover:underline" onClick={() => p.onRemove(line.sku)}>
                        Удалить
                      </button>
                    </div>
                    {over && (
                      <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-amber-800">
                        {max === 0 ? "Товар закончился." : `Доступно только ${max} шт.`}
                        {max > 0 && (
                          <button type="button" className="font-semibold underline" onClick={() => p.onQty(line.sku, max)}>
                            Исправить
                          </button>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
            <div className="flex items-center justify-between border-t border-slate-200 pt-2 text-sm">
              <span className="text-slate-600">Товары</span>
              <span className="font-semibold">{formatMoney(totals.goods)}</span>
            </div>
            {problems.length > 0 && <div className="text-xs text-amber-800">Исправьте позиции, отмеченные выше, чтобы продолжить.</div>}
            <Button className="w-full" disabled={problems.length > 0 || p.saving || !!p.saveError} onClick={p.onOpenCheckout}>
              Перейти к оформлению
            </Button>
          </>
        ) : (
          <>
            <fieldset>
              <legend className="label">Способ доставки</legend>
              {deliveryOptions.length === 0 ? (
                <div className="text-sm text-rose-700">Магазин не настроил способы доставки — оформить заказ нельзя.</div>
              ) : (
                <div className="space-y-2">
                  {deliveryOptions.map((d) => {
                    const checked = cart.deliveryOptionId === d.id;
                    return (
                      <label
                        key={d.id}
                        className={cx("flex cursor-pointer items-start gap-2 rounded-lg border px-3 py-2 text-sm", checked ? "border-indigo-400 bg-indigo-50" : "border-slate-200 hover:bg-slate-50")}
                      >
                        <input type="radio" name="delivery" className="mt-1" checked={checked} onChange={() => p.onDelivery(d.id)} />
                        <span className="flex-1">
                          <span className="flex justify-between gap-2">
                            <span className="font-medium text-slate-900">{d.name}</span>
                            <span className="font-semibold">{d.priceMinor === 0 ? "Бесплатно" : formatMoney(d.priceMinor)}</span>
                          </span>
                          <span className="block text-xs text-slate-500">
                            {d.provider} · {formatEta(d.etaMinutes)}
                          </span>
                        </span>
                      </label>
                    );
                  })}
                </div>
              )}
            </fieldset>

            <dl className="space-y-1 border-t border-slate-200 pt-2 text-sm">
              <div className="flex justify-between">
                <dt className="text-slate-600">Товары ({totals.count} шт.)</dt>
                <dd>{formatMoney(totals.goods)}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-slate-600">Доставка</dt>
                <dd>{totals.delivery ? (totals.delivery.priceMinor === 0 ? "Бесплатно" : formatMoney(totals.delivery.priceMinor)) : "—"}</dd>
              </div>
              <div className="flex justify-between text-base font-bold">
                <dt>Итого</dt>
                <dd>{formatMoney(totals.total)}</dd>
              </div>
            </dl>

            <ErrorBox error={p.checkoutError} />
            {!cart.deliveryOptionId && <div className="text-xs text-slate-500">Выберите способ доставки, чтобы оформить заказ.</div>}
            <Button className="w-full" loading={p.checkingOut} disabled={!cart.deliveryOptionId || p.saving || !!p.saveError || problems.length > 0} onClick={p.onCheckout}>
              Оформить заказ · {formatMoney(totals.total)}
            </Button>
            <p className="text-[11px] text-slate-500">Дальше — карточка заказа: проверка условий, согласие и оплата.</p>
            <Button variant="ghost" className="w-full" disabled={p.checkingOut} onClick={p.onBackToCart}>
              ← Назад в корзину
            </Button>
          </>
        )}
      </div>
    </Card>
  );
}
