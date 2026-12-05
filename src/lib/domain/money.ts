/**
 * Money is always stored and computed as integer minor units (kopecks).
 * JS floats are never used for amounts.
 */

export type Minor = number;

export function assertMinor(value: number, label = "amount"): Minor {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative safe integer in minor units`);
  }
  return value;
}

/** Convert a major-unit number provided by a person/LLM (e.g. 4000 ₽) to minor units. */
export function majorToMinor(major: number): Minor {
  if (!Number.isFinite(major) || major < 0) throw new Error("invalid major amount");
  // Round via string to avoid 0.1 + 0.2 style errors.
  const [intPart, fracPart = ""] = major.toFixed(2).split(".");
  return assertMinor(Number(intPart) * 100 + Number(fracPart.padEnd(2, "0").slice(0, 2)));
}

/** Format minor units as the YooKassa `amount.value` string, e.g. 350000 -> "3500.00". */
export function minorToAmountValue(minor: Minor): string {
  assertMinor(minor);
  const rub = Math.floor(minor / 100);
  const kop = minor % 100;
  return `${rub}.${kop.toString().padStart(2, "0")}`;
}

/** Parse a YooKassa `amount.value` string ("3500.00") to minor units without float math. */
export function amountValueToMinor(value: string): Minor {
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!m) throw new Error(`invalid amount.value: ${value}`);
  return assertMinor(Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0")));
}

export function sumMinor(values: Minor[]): Minor {
  return values.reduce((acc, v) => assertMinor(acc + assertMinor(v)), 0);
}

export function multiplyMinor(unit: Minor, quantity: number): Minor {
  if (!Number.isSafeInteger(quantity) || quantity <= 0) throw new Error("quantity must be a positive integer");
  return assertMinor(unit * quantity);
}

const rubFormatter = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2, minimumFractionDigits: 0 });

export function formatMoney(minor: Minor, currency = "RUB"): string {
  const major = rubFormatter.format(minor / 100);
  return currency === "RUB" ? `${major} ₽` : `${major} ${currency}`;
}
