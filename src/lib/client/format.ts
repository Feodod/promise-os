export { formatMoney } from "@/lib/domain/money";

export function formatDateTime(iso: string | null | undefined, timeZone = "Europe/Moscow"): string {
  if (!iso) return "—";
  return new Intl.DateTimeFormat("ru-RU", { timeZone, day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(iso));
}

export function formatTime(iso: string | null | undefined, timeZone = "Europe/Moscow"): string {
  if (!iso) return "—";
  return new Intl.DateTimeFormat("ru-RU", { timeZone, hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(new Date(iso));
}
