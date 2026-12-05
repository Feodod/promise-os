import type { Metadata } from "next";
import { ShopClient } from "./shop-client";

export const metadata: Metadata = {
  title: "Обычный магазин — PROMISE.OS",
  description: "Обычный каталог: категории, поиск, фильтры, корзина и оформление заказа.",
};

export default function ShopPage() {
  return <ShopClient />;
}
