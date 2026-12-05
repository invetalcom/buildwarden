import { describe, expect, it } from "vitest";
import { dateTimeFormat, formatDate, formatDateTime, formatNumber, formatTime, LIST_DATE, LIST_TIME } from "./locale-format";

describe("locale formatting", () => {
  const value = "2026-03-04T05:06:07.000Z";
  const date = new Date(value);

  it("gives the same text as the built-in locale methods", () => {
    expect(formatTime(value)).toBe(date.toLocaleTimeString());
    expect(formatDateTime(value)).toBe(date.toLocaleString());
    expect(formatDate(value)).toBe(date.toLocaleDateString());
    expect(formatDate(date, LIST_DATE)).toBe(date.toLocaleDateString(undefined, LIST_DATE));
    expect(formatDate(date, LIST_TIME)).toBe(date.toLocaleTimeString(undefined, LIST_TIME));
    expect(formatNumber(1234567.5)).toBe((1234567.5).toLocaleString());
  });

  it("reuses one formatter per set of options", () => {
    expect(dateTimeFormat({ hour: "2-digit" })).toBe(dateTimeFormat({ hour: "2-digit" }));
  });

  it("shows an invalid date like the built-in methods instead of throwing", () => {
    expect(formatTime("not a date")).toBe(new Date("not a date").toLocaleTimeString());
  });
});
