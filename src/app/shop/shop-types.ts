export type AttrValue = string | number | boolean;

export type ShopItem = {
  sku: string;
  name: string;
  description: string;
  category: string;
  priceMinor: number;
  currency: string;
  stock: number;
  attributes: Record<string, AttrValue>;
};

export type DeliveryOption = {
  id: string;
  name: string;
  provider: string;
  etaMinutes: number;
  priceMinor: number;
};

export type CartLine = { sku: string; quantity: number };

export type Cart = { items: CartLine[]; deliveryOptionId: string | null };

export type ShopSession = {
  sessionId: string;
  merchant: { id: string; name: string; timezone: string; categories: string[] };
  items: ShopItem[];
  deliveryOptions: DeliveryOption[];
  cart: Cart;
};

export type ShopEventType = "category" | "search" | "filter" | "product_view" | "add_to_cart" | "cart_open" | "delivery_select" | "checkout_open";

/** Server-side limits of POST /api/shop/cart. */
export const MAX_LINE_QTY = 20;
export const MAX_LINES = 20;

export const EMPTY_CART: Cart = { items: [], deliveryOptionId: null };

/** Highest quantity of one SKU the buyer can put in the cart. */
export function maxQty(item: ShopItem): number {
  return Math.max(0, Math.min(item.stock, MAX_LINE_QTY));
}

export function formatEta(minutes: number): string {
  if (minutes < 60) return `≈ ${minutes} мин`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `≈ ${h} ч ${m} мин` : `≈ ${h} ч`;
}

type Tag = { key: string; text: string; tone: "neutral" | "ok" | "warn" };

const LABELS: Record<string, string> = {
  flowers: "Цветы",
  colors: "Цвет",
  size: "Размер",
  occasion: "Повод",
  servings: "Порций",
  pieces: "Штук в наборе",
  allergens: "Аллергены",
};

function ruNumber(v: number): string {
  return new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 }).format(v);
}

/** Human-readable tags for catalog attributes. Unknown keys are shown as "key: value" — nothing is hidden. */
export function attributeTags(attrs: Record<string, AttrValue>): Tag[] {
  const tags: Tag[] = [];
  for (const [key, value] of Object.entries(attrs)) {
    switch (key) {
      case "prepMinutes":
        tags.push({ key, text: `Готовность ≈ ${value} мин`, tone: "neutral" });
        break;
      case "weightKg":
        tags.push({ key, text: `Вес ${typeof value === "number" ? ruNumber(value) : value} кг`, tone: "neutral" });
        break;
      case "addon":
        if (value === true) tags.push({ key, text: "Дополнение к заказу", tone: "neutral" });
        break;
      case "containsNuts":
        tags.push(value === true ? { key, text: "Содержит орехи", tone: "warn" } : { key, text: "Без орехов", tone: "ok" });
        break;
      case "allergensVerified":
        tags.push(value === true ? { key, text: "Состав подтверждён", tone: "ok" } : { key, text: "Состав не подтверждён", tone: "warn" });
        break;
      case "allergens":
        tags.push({ key, text: `Аллергены: ${value}`, tone: "warn" });
        break;
      default: {
        const label = LABELS[key] ?? key;
        const text = typeof value === "boolean" ? (value ? "да" : "нет") : typeof value === "number" ? ruNumber(value) : value;
        tags.push({ key, text: `${label}: ${text}`, tone: "neutral" });
      }
    }
  }
  return tags;
}

export function searchText(item: ShopItem): string {
  return [item.name, item.description, item.category, ...Object.values(item.attributes).map(String)].join(" ").toLowerCase();
}
