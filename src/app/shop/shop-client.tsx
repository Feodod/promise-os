"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useEffectEvent, useMemo, useRef, useState, type FormEvent } from "react";
import { Button, Empty, ErrorBox, Loading, Notice, cx } from "@/components/ui";
import { ApiClientError, api, errorText } from "@/lib/client/api";
import { formatMoney } from "@/lib/client/format";
import { CartPanel, cartTotals, type CartStage } from "./cart-panel";
import { ProductCard, ProductModal } from "./product-parts";
import { EMPTY_CART, MAX_LINES, maxQty, searchText, type Cart, type ShopEventType, type ShopItem, type ShopSession } from "./shop-types";

/** Parses a ruble amount typed by the buyer. "" → null (no bound); invalid → NaN. */
function parseRubToMinor(value: string): number | null {
  const v = value.trim().replace(/\s/g, "").replace(",", ".");
  if (!v) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : Number.NaN;
}

function checkoutErrorText(e: unknown): string {
  if (e instanceof ApiClientError) {
    if (e.code === "CART_EMPTY") return "Корзина пуста — добавьте товар из каталога.";
    if (e.code === "DELIVERY_REQUIRED") return "Выберите способ доставки.";
  }
  return errorText(e);
}

export function ShopClient() {
  const router = useRouter();

  // Session / catalog
  const [session, setSession] = useState<ShopSession | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Catalog navigation
  const [category, setCategory] = useState<string | null>(null);
  const [searchInput, setSearchInput] = useState("");
  const [query, setQuery] = useState("");
  const [priceFrom, setPriceFrom] = useState("");
  const [priceTo, setPriceTo] = useState("");
  const [inStockOnly, setInStockOnly] = useState(false);
  const [openSku, setOpenSku] = useState<string | null>(null);

  // Cart
  const [cart, setCart] = useState<Cart>(EMPTY_CART);
  const [stage, setStage] = useState<CartStage>("cart");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [checkingOut, setCheckingOut] = useState(false);
  const [checkoutError, setCheckoutError] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);

  const latestCart = useRef<Cart>(EMPTY_CART);
  const saveSeq = useRef(0);
  const saveChain = useRef<Promise<boolean>>(Promise.resolve(true));
  const lastSearch = useRef("");
  const lastPriceFilter = useRef("");
  const cartRef = useRef<HTMLDivElement>(null);

  const sessionId = session?.sessionId ?? null;

  function applySession(d: ShopSession) {
    saveSeq.current += 1; // drop any in-flight save from a previous session
    saveChain.current = Promise.resolve(true);
    latestCart.current = d.cart;
    lastSearch.current = "";
    lastPriceFilter.current = "";
    setSession(d);
    setCart(d.cart);
    setStage("cart");
    setSaving(false);
    setSaveError(null);
    setCheckoutError(null);
    setCategory(null);
    setSearchInput("");
    setQuery("");
    setPriceFrom("");
    setPriceTo("");
    setInStockOnly(false);
    setOpenSku(null);
    setLoadError(null);
  }

  const onSessionLoaded = useEffectEvent(applySession);
  useEffect(() => {
    let cancelled = false;
    api<ShopSession>("/api/shop/session")
      .then((d) => {
        if (!cancelled) onSessionLoaded(d);
      })
      .catch((e: unknown) => {
        if (!cancelled) setLoadError(errorText(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function reloadSession(fresh: boolean) {
    if (fresh && latestCart.current.items.length > 0 && !window.confirm("Начать новую покупку? Текущая корзина останется в прошлой сессии.")) return;
    setLoading(true);
    setLoadError(null);
    try {
      applySession(await api<ShopSession>(`/api/shop/session${fresh ? "?new=1" : ""}`));
    } catch (e) {
      setLoadError(errorText(e));
    } finally {
      setLoading(false);
    }
  }

  /** Analytics: one call per real buyer action. Failures never block shopping. */
  function track(type: ShopEventType, detail?: string) {
    if (!sessionId) return;
    api("/api/shop/event", { body: { sessionId, type, ...(detail ? { detail: detail.slice(0, 120) } : {}) } }).catch(() => undefined);
  }

  // ---------- cart persistence ----------
  /** Applies a cart change locally and persists it. Saves are serialized; superseded saves are skipped. */
  function persist(next: Cart) {
    if (!sessionId) return;
    latestCart.current = next;
    setCart(next);
    setSaving(true);
    setSaveError(null);
    setCheckoutError(null);
    const seq = ++saveSeq.current;
    const sid = sessionId;
    saveChain.current = saveChain.current.then(async () => {
      if (seq !== saveSeq.current) return true; // a newer state will be saved right after
      try {
        const saved = await api<Cart>("/api/shop/cart", { body: { sessionId: sid, items: next.items, deliveryOptionId: next.deliveryOptionId } });
        if (seq === saveSeq.current) {
          latestCart.current = saved;
          setCart(saved);
          setSaving(false);
        }
        return true;
      } catch (e) {
        if (seq === saveSeq.current) {
          setSaveError(`Корзина не сохранена: ${errorText(e)}`);
          setSaving(false);
        }
        return false;
      }
    });
  }

  function addToCart(item: ShopItem, qty: number) {
    const current = latestCart.current;
    const existing = current.items.find((l) => l.sku === item.sku);
    const have = existing?.quantity ?? 0;
    const nextQty = Math.min(maxQty(item), have + qty);
    if (nextQty <= have) return;
    if (!existing && current.items.length >= MAX_LINES) {
      setSaveError(`В корзине может быть не больше ${MAX_LINES} разных товаров.`);
      return;
    }
    const items = existing ? current.items.map((l) => (l.sku === item.sku ? { ...l, quantity: nextQty } : l)) : [...current.items, { sku: item.sku, quantity: nextQty }];
    persist({ ...current, items });
    track("add_to_cart", item.sku);
    setFlash(`«${item.name}» в корзине: ${nextQty} шт.`);
  }

  function setQty(sku: string, qty: number) {
    const current = latestCart.current;
    const item = session?.items.find((i) => i.sku === sku);
    const clamped = Math.max(1, Math.min(qty, item ? Math.max(1, maxQty(item)) : qty));
    persist({ ...current, items: current.items.map((l) => (l.sku === sku ? { ...l, quantity: clamped } : l)) });
  }

  function removeLine(sku: string) {
    const current = latestCart.current;
    persist({ ...current, items: current.items.filter((l) => l.sku !== sku) });
  }

  function selectDelivery(id: string) {
    if (latestCart.current.deliveryOptionId === id) return;
    persist({ ...latestCart.current, deliveryOptionId: id });
    track("delivery_select", id);
  }

  function openCheckout() {
    setStage("checkout");
    setCheckoutError(null);
    track("checkout_open");
    cartRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function openCart() {
    track("cart_open");
    cartRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  async function checkout() {
    if (!sessionId) return;
    setCheckingOut(true);
    setCheckoutError(null);
    const saved = await saveChain.current;
    if (!saved) {
      setCheckoutError("Корзина не сохранилась на сервере. Нажмите «Повторить» в корзине и попробуйте снова.");
      setCheckingOut(false);
      return;
    }
    try {
      const r = await api<{ promiseId: string }>("/api/shop/checkout", { body: { sessionId } });
      router.push(`/promise/${encodeURIComponent(r.promiseId)}`);
    } catch (e) {
      setCheckoutError(checkoutErrorText(e));
      setCheckingOut(false);
    }
  }

  // ---------- flash message ----------
  useEffect(() => {
    if (!flash) return;
    const t = setTimeout(() => setFlash(null), 2500);
    return () => clearTimeout(t);
  }, [flash]);

  // ---------- search (debounced commit) ----------
  function commitSearch(value: string) {
    const q = value.trim();
    setQuery(q);
    if (q && q.toLowerCase() !== lastSearch.current) {
      lastSearch.current = q.toLowerCase();
      track("search", q);
    }
    if (!q) lastSearch.current = "";
  }
  const onSearchSettled = useEffectEvent(commitSearch);
  useEffect(() => {
    const t = setTimeout(() => onSearchSettled(searchInput), 600);
    return () => clearTimeout(t);
  }, [searchInput]);

  function onSearchSubmit(e: FormEvent) {
    e.preventDefault();
    commitSearch(searchInput);
  }

  // ---------- filters ----------
  const minMinor = parseRubToMinor(priceFrom);
  const maxMinor = parseRubToMinor(priceTo);
  const priceInvalid = Number.isNaN(minMinor) || Number.isNaN(maxMinor) || (minMinor !== null && maxMinor !== null && minMinor > maxMinor);

  function commitPriceFilter() {
    if (priceInvalid) return;
    const detail = minMinor === null && maxMinor === null ? "" : `price:${minMinor ?? 0}-${maxMinor ?? "inf"}`;
    if (detail === lastPriceFilter.current) return;
    lastPriceFilter.current = detail;
    track("filter", detail || "price:any");
  }

  function toggleInStock(v: boolean) {
    setInStockOnly(v);
    track("filter", v ? "in_stock:on" : "in_stock:off");
  }

  function selectCategory(c: string | null) {
    if (c === category) return;
    setCategory(c);
    track("category", c ?? "all");
  }

  const filtersActive = category !== null || query !== "" || searchInput !== "" || priceFrom !== "" || priceTo !== "" || inStockOnly;
  function resetFilters() {
    setCategory(null);
    setSearchInput("");
    setQuery("");
    setPriceFrom("");
    setPriceTo("");
    setInStockOnly(false);
    lastSearch.current = "";
    lastPriceFilter.current = "";
    track("filter", "reset");
  }

  const visible = useMemo(() => {
    if (!session) return [];
    const q = query.toLowerCase();
    return session.items.filter((i) => {
      if (category && i.category !== category) return false;
      if (inStockOnly && i.stock <= 0) return false;
      if (!priceInvalid) {
        if (minMinor !== null && i.priceMinor < minMinor) return false;
        if (maxMinor !== null && i.priceMinor > maxMinor) return false;
      }
      if (q && !searchText(i).includes(q)) return false;
      return true;
    });
  }, [session, query, category, inStockOnly, minMinor, maxMinor, priceInvalid]);

  const catalogMap = useMemo(() => new Map((session?.items ?? []).map((i) => [i.sku, i])), [session]);
  const categories = useMemo(() => {
    if (!session) return [];
    const used = new Set(session.items.map((i) => i.category));
    return [...session.merchant.categories.filter((c) => used.has(c)), ...[...used].filter((c) => !session.merchant.categories.includes(c))];
  }, [session]);

  const qtyInCart = (sku: string) => cart.items.find((l) => l.sku === sku)?.quantity ?? 0;
  const openItem = openSku ? (catalogMap.get(openSku) ?? null) : null;
  const totals = cartTotals(cart, catalogMap, session?.deliveryOptions ?? []);

  function openProduct(item: ShopItem) {
    setOpenSku(item.sku);
    track("product_view", item.sku);
  }

  // ---------- render ----------
  const compareNote = (
    <Notice>
      Режим сравнения: обычный каталог. Тот же каталог, цены и оплата, что у{" "}
      <Link href="/assistant" className="font-semibold underline">
        AI-ассистента
      </Link>
      .
    </Notice>
  );

  if (loading && !session) {
    return (
      <div className="space-y-4">
        {compareNote}
        <Loading label="Загружаем каталог…" />
      </div>
    );
  }

  if (!session) {
    return (
      <div className="space-y-4">
        {compareNote}
        <ErrorBox error={loadError ?? "Не удалось загрузить каталог"} onRetry={() => reloadSession(false)} />
      </div>
    );
  }

  return (
    <div className="space-y-4 pb-24 lg:pb-0">
      {compareNote}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">{session.merchant.name}</h1>
          <p className="text-sm text-slate-500">Каталог магазина · обычное оформление заказа</p>
        </div>
        <Button variant="secondary" loading={loading} onClick={() => reloadSession(true)}>
          Начать новую покупку
        </Button>
      </div>
      <ErrorBox error={loadError} onRetry={() => reloadSession(false)} />

      <section className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm" aria-label="Поиск и фильтры">
        <form onSubmit={onSearchSubmit} className="flex gap-2" role="search">
          <label htmlFor="shop-search" className="sr-only">
            Поиск по каталогу
          </label>
          <input
            id="shop-search"
            type="search"
            className="input"
            placeholder="Поиск: название, состав, цвет, повод…"
            value={searchInput}
            maxLength={100}
            onChange={(e) => setSearchInput(e.target.value)}
            onBlur={() => commitSearch(searchInput)}
          />
          <Button type="submit">Найти</Button>
        </form>

        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Категории">
          {[null, ...categories].map((c) => (
            <button
              key={c ?? "__all"}
              type="button"
              aria-pressed={category === c}
              onClick={() => selectCategory(c)}
              className={cx("rounded-full px-3 py-1 text-sm ring-1", category === c ? "bg-indigo-600 text-white ring-indigo-600" : "bg-white text-slate-700 ring-slate-300 hover:bg-slate-50")}
            >
              {c ?? "Все"}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-end gap-3">
          <div className="w-28">
            <label className="label" htmlFor="price-from">
              Цена от, ₽
            </label>
            <input
              id="price-from"
              className="input"
              inputMode="decimal"
              placeholder="0"
              value={priceFrom}
              onChange={(e) => setPriceFrom(e.target.value)}
              onBlur={commitPriceFilter}
              onKeyDown={(e) => e.key === "Enter" && commitPriceFilter()}
            />
          </div>
          <div className="w-28">
            <label className="label" htmlFor="price-to">
              Цена до, ₽
            </label>
            <input
              id="price-to"
              className="input"
              inputMode="decimal"
              placeholder="любая"
              value={priceTo}
              onChange={(e) => setPriceTo(e.target.value)}
              onBlur={commitPriceFilter}
              onKeyDown={(e) => e.key === "Enter" && commitPriceFilter()}
            />
          </div>
          <label className="flex items-center gap-2 pb-2 text-sm text-slate-700">
            <input type="checkbox" checked={inStockOnly} onChange={(e) => toggleInStock(e.target.checked)} />
            Только в наличии
          </label>
          {filtersActive && (
            <Button variant="ghost" className="mb-0.5" onClick={resetFilters}>
              Сбросить фильтры
            </Button>
          )}
        </div>
        {priceInvalid && <div className="text-xs text-rose-700">Проверьте диапазон цен: числа от 0, «от» не больше «до». Фильтр по цене не применён.</div>}
      </section>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_340px]">
        <section aria-label="Товары" className="space-y-2">
          <div className="text-sm text-slate-500">
            {visible.length === session.items.length ? `Товаров: ${visible.length}` : `Найдено: ${visible.length} из ${session.items.length}`}
          </div>
          {session.items.length === 0 ? (
            <Empty>В каталоге магазина пока нет товаров.</Empty>
          ) : visible.length === 0 ? (
            <Empty>
              <div>По заданным условиям ничего не найдено.</div>
              <button type="button" className="mt-2 font-semibold text-indigo-700 underline" onClick={resetFilters}>
                Сбросить фильтры
              </button>
            </Empty>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {visible.map((item) => (
                <ProductCard key={item.sku} item={item} inCart={qtyInCart(item.sku)} onOpen={() => openProduct(item)} onAdd={() => addToCart(item, 1)} />
              ))}
            </div>
          )}
        </section>

        <aside ref={cartRef} className="scroll-mt-20 lg:sticky lg:top-20 lg:self-start" aria-label="Корзина">
          <CartPanel
            cart={cart}
            catalog={catalogMap}
            deliveryOptions={session.deliveryOptions}
            stage={stage}
            saving={saving}
            saveError={saveError}
            checkingOut={checkingOut}
            checkoutError={checkoutError}
            onRetrySave={() => persist(latestCart.current)}
            onQty={setQty}
            onRemove={removeLine}
            onDelivery={selectDelivery}
            onOpenCheckout={openCheckout}
            onBackToCart={() => setStage("cart")}
            onCheckout={checkout}
          />
        </aside>
      </div>

      {flash && (
        <div role="status" className="fixed bottom-20 left-1/2 z-30 -translate-x-1/2 rounded-lg bg-slate-900 px-4 py-2 text-sm text-white shadow-lg lg:bottom-6">
          {flash}
        </div>
      )}

      {totals.count > 0 && (
        <div className="fixed inset-x-0 bottom-0 z-30 border-t border-slate-200 bg-white/95 px-4 py-3 backdrop-blur lg:hidden">
          <div className="mx-auto flex max-w-6xl items-center justify-between gap-3">
            <div className="text-sm">
              <div className="font-semibold text-slate-900">{formatMoney(totals.goods)}</div>
              <div className="text-xs text-slate-500">{totals.count} шт. в корзине</div>
            </div>
            <Button onClick={openCart}>Открыть корзину</Button>
          </div>
        </div>
      )}

      {openItem && (
        <ProductModal
          key={openItem.sku}
          item={openItem}
          inCart={qtyInCart(openItem.sku)}
          onClose={() => setOpenSku(null)}
          onAdd={(qty) => {
            addToCart(openItem, qty);
            setOpenSku(null);
          }}
        />
      )}
    </div>
  );
}
