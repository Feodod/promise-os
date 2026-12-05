import { describe, expect, it } from "vitest";
import { addMinutes, localToUtcIso, nowInZone } from "@/lib/domain/time";

describe("time: localToUtcIso", () => {
  it("Europe/Moscow is UTC+3 all year (no DST)", () => {
    expect(localToUtcIso("2026-12-05", "19:00", "Europe/Moscow")).toBe("2026-12-05T16:00:00.000Z");
    expect(localToUtcIso("2026-07-01", "19:00", "Europe/Moscow")).toBe("2026-07-01T16:00:00.000Z");
    expect(localToUtcIso("2026-12-05", "9:05", "Europe/Moscow")).toBe("2026-12-05T06:05:00.000Z");
  });

  it("crosses the date line backwards correctly", () => {
    expect(localToUtcIso("2026-12-06", "01:30", "Europe/Moscow")).toBe("2026-12-05T22:30:00.000Z");
    expect(localToUtcIso("2027-01-01", "00:00", "Europe/Moscow")).toBe("2026-12-31T21:00:00.000Z");
  });

  it("handles a DST zone on both sides of the switch", () => {
    expect(localToUtcIso("2026-01-15", "12:00", "America/New_York")).toBe("2026-01-15T17:00:00.000Z");
    expect(localToUtcIso("2026-07-15", "12:00", "America/New_York")).toBe("2026-07-15T16:00:00.000Z");
    expect(localToUtcIso("2026-12-05", "19:00", "Asia/Yekaterinburg")).toBe("2026-12-05T14:00:00.000Z");
  });

  it("rejects malformed input", () => {
    expect(localToUtcIso("05.12.2026", "19:00", "Europe/Moscow")).toBeNull();
    expect(localToUtcIso("2026-12-05", "19", "Europe/Moscow")).toBeNull();
    expect(localToUtcIso("2026-13-05", "19:00", "Europe/Moscow")).toBeNull();
    expect(localToUtcIso("2026-12-32", "19:00", "Europe/Moscow")).toBeNull();
    expect(localToUtcIso("2026-12-05", "24:00", "Europe/Moscow")).toBeNull();
    expect(localToUtcIso("2026-12-05", "19:60", "Europe/Moscow")).toBeNull();
  });

  it("nowInZone / addMinutes", () => {
    const now = new Date("2026-12-05T21:30:00.000Z");
    expect(nowInZone("Europe/Moscow", now)).toMatchObject({ date: "2026-12-06", time: "00:30" });
    expect(addMinutes("2026-12-05T16:00:00.000Z", 45)).toBe("2026-12-05T16:45:00.000Z");
    expect(addMinutes("2026-12-05T16:00:00.000Z", -15)).toBe("2026-12-05T15:45:00.000Z");
  });
});
