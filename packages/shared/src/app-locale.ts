/**
 * The locale for every date and number the app shows. Its text is English, so a system in another
 * language must not mix "9. Dez. 2026" or "3,9 Mio." into it. An English system keeps its own region;
 * any other gets day-first dates and a 24-hour clock, which is what most of them use.
 */
export const englishLocale = (systemLocale: string): string =>
  /^en(-|$)/i.test(systemLocale) ? systemLocale : "en-IE";

export const APP_LOCALE = englishLocale(new Intl.DateTimeFormat().resolvedOptions().locale);
