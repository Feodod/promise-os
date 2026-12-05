import { describe, expect, it } from "vitest";
import { amountValueToMinor, assertMinor, formatMoney, majorToMinor, minorToAmountValue, multiplyMinor, sumMinor } from "@/lib/domain/money";

describe("money: integer minor units only", () => {
  it("majorToMinor avoids float errors", () => {
    expect(majorToMinor(0.1 + 0.2)).toBe(30);
    expect(majorToMinor(19.99)).toBe(1999);
    expect(majorToMinor(4000)).toBe(400_000);
    expect(majorToMinor(1.1)).toBe(110);
    expect(majorToMinor(0)).toBe(0);
    expect(majorToMinor(3500.5)).toBe(350_050);
    expect(Number.isInteger(majorToMinor(1234.56))).toBe(true);
    expect(majorToMinor(1234.56)).toBe(123_456);
  });

  it("majorToMinor rejects negative / non-finite", () => {
    expect(() => majorToMinor(-1)).toThrow();
    expect(() => majorToMinor(Number.NaN)).toThrow();
    expect(() => majorToMinor(Number.POSITIVE_INFINITY)).toThrow();
  });

  it("minorToAmountValue formats the YooKassa amount.value string", () => {
    expect(minorToAmountValue(350_000)).toBe("3500.00");
    expect(minorToAmountValue(350_050)).toBe("3500.50");
    expect(minorToAmountValue(7)).toBe("0.07");
    expect(minorToAmountValue(0)).toBe("0.00");
    expect(minorToAmountValue(45_000)).toBe("450.00");
    expect(() => minorToAmountValue(-1)).toThrow();
    expect(() => minorToAmountValue(1.5)).toThrow();
  });

  it("amountValueToMinor parses without float math", () => {
    expect(amountValueToMinor("3500.00")).toBe(350_000);
    expect(amountValueToMinor("3500")).toBe(350_000);
    expect(amountValueToMinor("3500.5")).toBe(350_050);
    expect(amountValueToMinor("0.07")).toBe(7);
    expect(amountValueToMinor(" 10.10 ")).toBe(1010);
    expect(amountValueToMinor("0.29")).toBe(29); // 0.29 * 100 = 28.999999999999996 in floats
    expect(amountValueToMinor("1234567.89")).toBe(123_456_789);
  });

  it("amountValueToMinor rejects malformed strings", () => {
    for (const bad of ["", "abc", "-1.00", "1e3", "3,50", "3500.000", "1.2.3", ".50", "NaN", "Infinity", "12 00", "+5"]) {
      expect(() => amountValueToMinor(bad), bad).toThrow();
    }
  });

  it("roundtrips minor → value → minor", () => {
    for (const v of [0, 1, 9, 10, 99, 100, 101, 45_000, 350_000, 999_999_99]) {
      expect(amountValueToMinor(minorToAmountValue(v))).toBe(v);
    }
  });

  it("sumMinor / multiplyMinor / assertMinor", () => {
    expect(sumMinor([350_000, 49_000, 1])).toBe(399_001);
    expect(sumMinor([])).toBe(0);
    expect(() => sumMinor([1, -1])).toThrow();
    expect(multiplyMinor(350_000, 3)).toBe(1_050_000);
    expect(() => multiplyMinor(100, 0)).toThrow();
    expect(() => multiplyMinor(100, 1.5)).toThrow();
    expect(() => assertMinor(0.5)).toThrow();
    expect(() => assertMinor(Number.MAX_SAFE_INTEGER + 1)).toThrow();
  });

  it("formatMoney renders rubles", () => {
    expect(formatMoney(350_000).replace(/\s/g, " ")).toBe("3 500 ₽");
    expect(formatMoney(45_050).replace(/\s/g, " ")).toBe("450,5 ₽");
    expect(formatMoney(100, "USD")).toBe("1 USD");
  });
});
