/**
 * Calendar-day utilities.
 *
 * Every date in MineCal is a *local calendar day* rendered as `YYYY-MM-DD` and
 * carries no timezone. Internally we do all day arithmetic on UTC-anchored
 * Date objects, so a DST transition can never shift a task onto the wrong day —
 * a very common source of bugs in calendar software.
 */

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True when `v` is a well-formed, real calendar day in `YYYY-MM-DD` form. */
export function isDateString(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  const m = DATE_RE.exec(v);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  // Reject impossible days such as 2026-02-30.
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return (
    dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d
  );
}

/** Parse a calendar day into a UTC-midnight Date. Throws on malformed input. */
export function toUTC(date: string): Date {
  const m = DATE_RE.exec(date);
  if (!m) throw new Error(`toUTC: not a calendar day: ${date}`);
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
}

/** Render a UTC-anchored Date back to a calendar day. */
export function fromUTC(d: Date): string {
  const y = d.getUTCFullYear().toString().padStart(4, '0');
  const mo = (d.getUTCMonth() + 1).toString().padStart(2, '0');
  const da = d.getUTCDate().toString().padStart(2, '0');
  return `${y}-${mo}-${da}`;
}

/** Shift a calendar day by `n` days (negative moves backwards). */
export function addDays(date: string, n: number): string {
  const d = toUTC(date);
  d.setUTCDate(d.getUTCDate() + n);
  return fromUTC(d);
}

/** Shift a calendar day by `n` whole weeks. */
export function addWeeks(date: string, n: number): string {
  return addDays(date, n * 7);
}

/**
 * ISO-8601 week number (weeks start Monday; week 1 contains the first Thursday).
 *
 * Used for the week badge in the header. Computed on the UTC-anchored day so it
 * does not drift with the viewer's timezone.
 */
export function weekNumber(date: string): number {
  const d = toUTC(date);
  // Move to the Thursday of this week; its year is the ISO week-year.
  const dow = (d.getUTCDay() + 6) % 7; // Monday = 0
  d.setUTCDate(d.getUTCDate() - dow + 3);
  const isoYear = d.getUTCFullYear();
  const firstThursday = new Date(Date.UTC(isoYear, 0, 4));
  const firstDow = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - firstDow + 3);
  const diff = d.getTime() - firstThursday.getTime();
  return 1 + Math.round(diff / (7 * 86_400_000));
}

/** Signed whole-day difference `a - b`. */
export function diffDays(a: string, b: string): number {
  return Math.round((toUTC(a).getTime() - toUTC(b).getTime()) / 86_400_000);
}

/** Day of week, 0 = Sunday … 6 = Saturday. */
export function dayOfWeek(date: string): number {
  return toUTC(date).getUTCDay();
}

/** The calendar day "today" in the user's *local* timezone. */
export function todayString(now: Date = new Date()): string {
  const y = now.getFullYear().toString().padStart(4, '0');
  const mo = (now.getMonth() + 1).toString().padStart(2, '0');
  const d = now.getDate().toString().padStart(2, '0');
  return `${y}-${mo}-${d}`;
}

/** The calendar day of a specific instant, in the user's local timezone. */
export function localDay(instant: Date): string {
  return todayString(instant);
}

/** Start of the week containing `date`. `weekStartsOn`: 0 = Sunday, 1 = Monday. */
export function startOfWeek(date: string, weekStartsOn: number): string {
  const dow = dayOfWeek(date);
  const delta = (dow - weekStartsOn + 7) % 7;
  return addDays(date, -delta);
}

/** The `count` days beginning at the start of the week containing `date`. */
export function weekDays(date: string, weekStartsOn: number, count = 7): string[] {
  const start = startOfWeek(date, weekStartsOn);
  const out: string[] = [];
  for (let i = 0; i < count; i++) out.push(addDays(start, i));
  return out;
}

/** Inclusive list of calendar days from `from` to `to`. */
export function eachDay(from: string, to: string): string[] {
  const out: string[] = [];
  const total = diffDays(to, from);
  for (let i = 0; i <= total; i++) out.push(addDays(from, i));
  return out;
}

/** Shift by whole months, clamping the day to the target month's length. */
export function addMonths(date: string, n: number): string {
  const d = toUTC(date);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + n);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return fromUTC(d);
}

/** Shift by whole years, clamping 29 Feb to 28 Feb in non-leap years. */
export function addYears(date: string, n: number): string {
  const d = toUTC(date);
  const month = d.getUTCMonth();
  const day = d.getUTCDate();
  const year = d.getUTCFullYear() + n;
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return fromUTC(new Date(Date.UTC(year, month, Math.min(day, last))));
}

/** Number of days in the month containing `date`. */
export function daysInMonth(date: string): number {
  const d = toUTC(date);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
}

/** `YYYY-MM` key for the month containing `date`. */
export function monthKey(date: string): string {
  return date.slice(0, 7);
}

/** First calendar day of the month containing `date`. */
export function startOfMonth(date: string): string {
  return `${monthKey(date)}-01`;
}

/** Human label such as "November 2026", capitalised like Tweek's header. */
const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
export function monthLabel(date: string): string {
  const d = toUTC(date);
  return `${MONTH_NAMES[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/**
 * Weekday names, indexed by `dayOfWeek` — so index 0 is **Sunday**.
 *
 * The indexing matters and was once wrong: these arrays used to start at Monday
 * while `dayOfWeek` returns JavaScript's 0-for-Sunday, and the two were mixed
 * freely. Label lookup therefore shifted by a day whenever the week started on
 * Sunday, and the month grid's headings were shifted by a day whenever it started
 * on Monday. Keeping one convention — the same one `Date` uses — makes that class
 * of mistake impossible.
 */
export const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const WEEKDAY_NARROW = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

/** Short weekday label for a calendar day. */
export function weekdayLabel(date: string): string {
  return WEEKDAY_SHORT[dayOfWeek(date)] ?? '';
}

/**
 * The weekday headings for a week, in display order.
 *
 * Derived from `weekStartsOn` rather than from a hard-coded array, so the heading
 * over a column always names the same weekday that the column actually contains.
 */
export function weekdayHeadings(weekStartsOn: number, short = true): string[] {
  const names = short ? WEEKDAY_SHORT : WEEKDAY_NARROW;
  const out: string[] = [];
  for (let i = 0; i < 7; i++) {
    out.push(names[(weekStartsOn + i) % 7] ?? '');
  }
  return out;
}
