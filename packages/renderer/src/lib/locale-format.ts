/**
 * Cached locale formatters. `Date#toLocaleString` and `Number#toLocaleString` build a new
 * `Intl` formatter on every call, which shows up when long run timelines and history lists render.
 * These helpers give the same text, created once per set of options.
 */

const dateTimeFormats = new Map<string, Intl.DateTimeFormat>();
const numberFormats = new Map<string, Intl.NumberFormat>();

// A formatter keeps the time zone and locale it was created with, while the built-in methods follow
// a change of the system's. Checking costs one formatter, so it happens at most once a minute.
const ENVIRONMENT_CHECK_MS = 60_000;
let environment = "";
let environmentCheckedAt = Number.NEGATIVE_INFINITY;
const dropFormattersIfEnvironmentChanged = (): void => {
  const now = Date.now();
  // A clock set back also counts as due, so it cannot postpone the next check.
  if (now >= environmentCheckedAt && now - environmentCheckedAt < ENVIRONMENT_CHECK_MS) return;
  environmentCheckedAt = now;
  const { locale, timeZone } = new Intl.DateTimeFormat().resolvedOptions();
  const current = `${locale}|${timeZone}`;
  if (current === environment) return;
  environment = current;
  dateTimeFormats.clear();
  numberFormats.clear();
};

/** The formatter for these options in the user's locale, created once. */
export const dateTimeFormat = (options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat => {
  dropFormattersIfEnvironmentChanged();
  const key = JSON.stringify(options);
  let format = dateTimeFormats.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat(undefined, options);
    dateTimeFormats.set(key, format);
  }
  return format;
};

/** The number formatter for these options in the user's locale, created once. */
export const numberFormat = (options: Intl.NumberFormatOptions = {}): Intl.NumberFormat => {
  dropFormattersIfEnvironmentChanged();
  const key = JSON.stringify(options);
  let format = numberFormats.get(key);
  if (!format) {
    format = new Intl.NumberFormat(undefined, options);
    numberFormats.set(key, format);
  }
  return format;
};

// The options `toLocaleTimeString()`, `toLocaleDateString()` and `toLocaleString()` use without arguments.
const TIME: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "numeric", second: "numeric" };
const DATE: Intl.DateTimeFormatOptions = { year: "numeric", month: "numeric", day: "numeric" };
const DATE_TIME: Intl.DateTimeFormatOptions = { ...DATE, ...TIME };

/** Formats a date like `toLocale*String(undefined, options)`, including "Invalid Date" for a bad value. */
export const formatDate = (value: Date | string | number, options: Intl.DateTimeFormatOptions = DATE): string => {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? "Invalid Date" : dateTimeFormat(options).format(date);
};

/** Like `new Date(value).toLocaleTimeString()`. */
export const formatTime = (value: Date | string | number): string => formatDate(value, TIME);

/** Like `new Date(value).toLocaleString()`. */
export const formatDateTime = (value: Date | string | number): string => formatDate(value, DATE_TIME);

/** The date and time of a row in the run, chat and bookmark lists. */
export const LIST_DATE: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", year: "numeric" };
export const LIST_TIME: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit" };

/** Like `value.toLocaleString()` for a number. */
export const formatNumber = (value: number): string => numberFormat().format(value);
