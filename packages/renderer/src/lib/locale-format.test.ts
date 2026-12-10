import { describe, expect, it, vi } from "vitest";
import { APP_LOCALE } from "@buildwarden/shared";
import { dateTimeFormat, formatDate, formatDateTime, formatNumber, formatTime, LIST_DATE, LIST_TIME } from "./locale-format";

describe("locale formatting", () => {
  const value = "2026-03-04T05:06:07.000Z";
  const date = new Date(value);

  it("gives the same text as the built-in locale methods", () => {
    expect(formatTime(value)).toBe(date.toLocaleTimeString(APP_LOCALE));
    expect(formatDateTime(value)).toBe(date.toLocaleString(APP_LOCALE));
    expect(formatDate(value)).toBe(date.toLocaleDateString(APP_LOCALE));
    expect(formatDate(date, LIST_DATE)).toBe(date.toLocaleDateString(APP_LOCALE, LIST_DATE));
    expect(formatDate(date, LIST_TIME)).toBe(date.toLocaleTimeString(APP_LOCALE, LIST_TIME));
    expect(formatNumber(1234567.5)).toBe((1234567.5).toLocaleString(APP_LOCALE));
  });

  it("reuses one formatter per set of options", () => {
    expect(dateTimeFormat({ hour: "2-digit" })).toBe(dateTimeFormat({ hour: "2-digit" }));
  });

  it("follows a change of the system time zone within a minute", () => {
    const previousZone = process.env.TZ;
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
      const before = dateTimeFormat({ hour: "2-digit", minute: "2-digit" });
      // Node picks up a new TZ value at once, like a system time zone change in the app.
      process.env.TZ = before.resolvedOptions().timeZone === "Asia/Kolkata" ? "America/New_York" : "Asia/Kolkata";
      expect(dateTimeFormat({ hour: "2-digit", minute: "2-digit" })).toBe(before);
      vi.setSystemTime(Date.now() + 60_000);
      expect(formatDate(date, LIST_TIME)).toBe(date.toLocaleTimeString(APP_LOCALE, LIST_TIME));
      expect(dateTimeFormat({ hour: "2-digit", minute: "2-digit" })).not.toBe(before);
    } finally {
      vi.useRealTimers();
      if (previousZone === undefined) delete process.env.TZ;
      else process.env.TZ = previousZone;
    }
  });

  it("shows an invalid date like the built-in methods instead of throwing", () => {
    expect(formatTime("not a date")).toBe(new Date("not a date").toLocaleTimeString());
  });
});
