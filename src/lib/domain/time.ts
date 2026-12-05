/** Timezone helpers without external deps. Deadlines are stored as UTC ISO + tenant timezone. */

function partsInZone(date: Date, timeZone: string) {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const p = Object.fromEntries(fmt.formatToParts(date).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, min: +p.minute, s: +p.second };
}

/** Offset (ms) of `timeZone` from UTC at the given instant. */
function zoneOffsetMs(date: Date, timeZone: string): number {
  const p = partsInZone(date, timeZone);
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** Convert local wall-clock "YYYY-MM-DD" + "HH:MM" in `timeZone` into a UTC ISO string. */
export function localToUtcIso(localDate: string, localTime: string, timeZone: string): string | null {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(localDate);
  const tm = /^(\d{1,2}):(\d{2})$/.exec(localTime);
  if (!dm || !tm) return null;
  const [y, mo, d] = [+dm[1], +dm[2], +dm[3]];
  const [h, mi] = [+tm[1], +tm[2]];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  // Two iterations handle DST boundaries.
  let ts = guess - zoneOffsetMs(new Date(guess), timeZone);
  ts = guess - zoneOffsetMs(new Date(ts), timeZone);
  return new Date(ts).toISOString();
}

export function nowInZone(timeZone: string, now = new Date()): { date: string; time: string; weekday: string } {
  const p = partsInZone(now, timeZone);
  const weekday = new Intl.DateTimeFormat("ru-RU", { timeZone, weekday: "long" }).format(now);
  return {
    date: `${p.y}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`,
    time: `${String(p.h).padStart(2, "0")}:${String(p.min).padStart(2, "0")}`,
    weekday,
  };
}

export function formatLocal(iso: string | null | undefined, timeZone: string, withDate = true): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return new Intl.DateTimeFormat("ru-RU", {
    timeZone,
    ...(withDate ? { day: "numeric", month: "long" } : {}),
    hour: "2-digit",
    minute: "2-digit",
  }).format(d);
}

export function addMinutes(iso: string, minutes: number): string {
  return new Date(Date.parse(iso) + minutes * 60_000).toISOString();
}
