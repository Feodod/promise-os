import { handle, ok, requireStaff, currentTenant } from "@/lib/server/context";
import { experiments } from "@/lib/server/repo";
import { compareModes } from "@/lib/domain/analytics";

export const METHODOLOGY = [
  "Оба режима работают на одном каталоге, с одинаковыми ценами, остатками, доставкой и одним платёжным сервисом (MCP ЮKassa).",
  "Сессия начинается с открытия страницы: каталога (обычный магазин) или чата (PROMISE.OS). Засчитываются только сессии, где покупатель сделал хотя бы одно действие.",
  "Сессия обычного магазина продолжается до оформления заказа или 30 минут без действий; после этого начинается новая.",
  "«Предложение» — первый показ конкретного товара с ценой: карточка товара в каталоге или варианты от ассистента.",
  "Действие — клик/ввод покупателя: категория, поиск, фильтр, карточка, корзина, доставка, оформление, сообщение, выбор варианта, согласие, оплата.",
  "Время до оплаты — до события get_payment = succeeded.",
  "Показаны N, медиана и среднее. Малые выборки демо-прогонов не доказывают uplift.",
];

export async function GET() {
  return handle(async () => {
    await requireStaff();
    const merchant = await currentTenant();
    return ok({ ...compareModes(experiments.list(merchant.id)), dataLabel: "TEST DATA", methodology: METHODOLOGY });
  });
}
