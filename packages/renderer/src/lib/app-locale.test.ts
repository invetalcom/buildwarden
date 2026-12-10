import { describe, expect, it } from "vitest";
import { englishLocale } from "@buildwarden/shared";

describe("englishLocale", () => {
  it("keeps the region of an English system", () => {
    expect(["en", "en-US", "en-GB"].map(englishLocale)).toEqual(["en", "en-US", "en-GB"]);
  });

  it("formats in English on a system in another language", () => {
    const locale = englishLocale("de-DE");
    expect(new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 }).format(3_900_000)).toBe("3.9M");
    expect(new Date(2026, 11, 9, 15, 4).toLocaleString(locale, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }))
      .toBe("Wed, 9 Dec, 15:04");
  });
});
