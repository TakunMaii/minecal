/**
 * Recurrence expansion.
 *
 * Repeating tasks are stored as a rule, never as pre-generated rows. Occurrences
 * are produced on demand for whatever window is being displayed, which keeps the
 * database tiny and means changing a rule instantly changes the whole future.
 *
 * The subtle part is that a single occurrence can be modified without touching
 * the series: ticking it, dragging it to another day, or deleting just that day.
 * Those live in `TaskRecord.overrides`, keyed by the occurrence's *original*
 * day. `resolveOccurrence` folds them back in.
 */

import { addDays, addMonths, addYears, dayOfWeek, diffDays, daysInMonth, toUTC } from './date.ts';
import type { OccurrenceOverride, Recurrence } from './types.ts';

/** Hard ceiling on generated candidates, so a pathological rule cannot hang the UI. */
const MAX_CANDIDATES = 10_000;

/** Does `date` satisfy the narrowing parts of the rule (weekday/monthday/month)? */
function matches(rule: Recurrence, date: string): boolean {
  if (rule.freq === 'weekly' && rule.byWeekday && rule.byWeekday.length > 0) {
    if (!rule.byWeekday.includes(dayOfWeek(date))) return false;
  }
  if (rule.freq === 'monthly' && rule.byMonthDay && rule.byMonthDay.length > 0) {
    const dom = toUTC(date).getUTCDate();
    if (!rule.byMonthDay.includes(dom)) return false;
  }
  if (rule.freq === 'yearly' && rule.byMonth && rule.byMonth.length > 0) {
    const month = toUTC(date).getUTCMonth() + 1;
    if (!rule.byMonth.includes(month)) return false;
  }
  return true;
}

/**
 * All days on which `rule` fires, from `seriesStart` up to and including `until`
 * (either the rule's own end or the caller's window end), whichever is earlier.
 */
export function occurrencesUpTo(
  rule: Recurrence,
  seriesStart: string,
  windowEnd: string,
): string[] {
  const limit =
    rule.until && diffDays(rule.until, windowEnd) < 0 ? rule.until : windowEnd;
  if (diffDays(limit, seriesStart) < 0) return [];

  const out: string[] = [];
  const interval = Math.max(1, Math.floor(rule.interval) || 1);

  if (rule.freq === 'daily') {
    for (let i = 0; ; i++) {
      const day = addDays(seriesStart, i * interval);
      if (diffDays(day, limit) > 0 || out.length > MAX_CANDIDATES) break;
      if (matches(rule, day)) out.push(day);
    }
    return out;
  }

  if (rule.freq === 'weekly') {
    const weekdays =
      rule.byWeekday && rule.byWeekday.length > 0
        ? [...new Set(rule.byWeekday)].sort((a, b) => a - b)
        : [dayOfWeek(seriesStart)];
    // Anchor every period on the start of the series' own week so that an
    // interval of 2 means "every other week", not "every 14 days from a
    // mid-week start", which would drift.
    const anchor = addDays(seriesStart, -dayOfWeek(seriesStart));
    for (let week = 0; ; week++) {
      const weekStart = addDays(anchor, week * 7 * interval);
      if (diffDays(weekStart, limit) > 0 || out.length > MAX_CANDIDATES) break;
      for (const wd of weekdays) {
        const day = addDays(weekStart, wd);
        if (diffDays(day, seriesStart) < 0) continue;
        if (diffDays(day, limit) > 0) continue;
        out.push(day);
      }
    }
    return out.sort();
  }

  if (rule.freq === 'monthly') {
    const startDom = toUTC(seriesStart).getUTCDate();
    const days = rule.byMonthDay && rule.byMonthDay.length > 0 ? rule.byMonthDay : [startDom];
    for (let m = 0; ; m++) {
      const monthAnchor = addMonths(`${seriesStart.slice(0, 7)}-01`, m * interval);
      if (diffDays(monthAnchor, limit) > 0 || out.length > MAX_CANDIDATES) break;
      const last = daysInMonth(monthAnchor);
      for (const dom of days) {
        // Clamp so a rule on the 31st still fires in February, on the 28th/29th.
        const day = `${monthAnchor.slice(0, 7)}-${String(Math.min(dom, last)).padStart(2, '0')}`;
        if (diffDays(day, seriesStart) < 0) continue;
        if (diffDays(day, limit) > 0) continue;
        if (!matches(rule, day)) continue;
        out.push(day);
      }
    }
    return out.sort();
  }

  // yearly
  const startMonth = toUTC(seriesStart).getUTCMonth() + 1;
  const startDom = toUTC(seriesStart).getUTCDate();
  const months = rule.byMonth && rule.byMonth.length > 0 ? rule.byMonth : [startMonth];
  for (let y = 0; ; y++) {
    const yearAnchor = addYears(seriesStart, y * interval);
    if (diffDays(yearAnchor, limit) > 0 || out.length > MAX_CANDIDATES) break;
    for (const month of months) {
      const last = daysInMonth(`${yearAnchor.slice(0, 4)}-${String(month).padStart(2, '0')}-01`);
      const dom = Math.min(startDom, last);
      const day = `${yearAnchor.slice(0, 4)}-${String(month).padStart(2, '0')}-${String(dom).padStart(2, '0')}`;
      if (diffDays(day, seriesStart) < 0) continue;
      if (diffDays(day, limit) > 0) continue;
      if (!matches(rule, day)) continue;
      out.push(day);
    }
  }
  return out.sort();
}

/** Where one occurrence of a series actually belongs. */
export interface ResolvedOccurrence {
  /** The day the occurrence fires according to the rule. */
  occurrenceDate: string;
  /** The day it should be drawn on; differs when the user dragged it. */
  displayDate: string;
  /** True when this occurrence was dragged away from its original day. */
  moved: boolean;
  /** Tick state for this occurrence, falling back to the series default. */
  completed: boolean;
  /** True when this occurrence was excluded by the user. */
  skipped: boolean;
}

/**
 * Resolve a series into concrete occurrences for the window
 * `[windowStart, windowEnd]`.
 *
 * Occurrences dragged *into* the window from outside it are included, which is
 * why we scan a little wider than the window itself.
 */
export function resolveSeries(
  rule: Recurrence,
  seriesStart: string,
  seriesCompleted: boolean,
  overrides: Record<string, OccurrenceOverride>,
  windowStart: string,
  windowEnd: string,
): ResolvedOccurrence[] {
  // Dragged occurrences can move at most a bounded distance in practice, but to
  // be correct we look at every occurrence from the series start and filter by
  // the *display* date at the end.
  const scanEnd = windowEnd > seriesStart ? windowEnd : seriesStart;
  const all = occurrencesUpTo(rule, seriesStart, scanEnd);

  // Include any override that lives outside the scanned range but points inside
  // the window (a task dragged far into the future, for example).
  const extra: string[] = [];
  for (const [occDate, ov] of Object.entries(overrides)) {
    if (!ov) continue;
    const disp = ov.movedTo ?? occDate;
    if (diffDays(disp, windowStart) >= 0 && diffDays(disp, windowEnd) <= 0) {
      if (!all.includes(occDate)) extra.push(occDate);
    }
  }

  const out: ResolvedOccurrence[] = [];
  for (const occDate of [...all, ...extra]) {
    const ov = overrides[occDate];
    if (ov?.skipped) continue;
    const displayDate = ov?.movedTo ?? occDate;
    if (diffDays(displayDate, windowStart) < 0) continue;
    if (diffDays(displayDate, windowEnd) > 0) continue;
    out.push({
      occurrenceDate: occDate,
      displayDate,
      moved: ov?.movedTo !== undefined && ov.movedTo !== occDate,
      completed: ov?.completed ?? seriesCompleted,
      skipped: false,
    });
  }
  out.sort((a, b) => (a.displayDate < b.displayDate ? -1 : a.displayDate > b.displayDate ? 1 : 0));
  return out;
}

/** Human description of a rule, e.g. "Every 2 weeks on Mon, Wed". */
export function describeRecurrence(rule: Recurrence): string {
  const interval = Math.max(1, Math.floor(rule.interval) || 1);
  const every = interval === 1 ? 'Every' : `Every ${interval}`;
  const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  const unit =
    rule.freq === 'daily'
      ? interval === 1 ? 'day' : 'days'
      : rule.freq === 'weekly'
        ? interval === 1 ? 'week' : 'weeks'
        : rule.freq === 'monthly'
          ? interval === 1 ? 'month' : 'months'
          : interval === 1 ? 'year' : 'years';

  let text = `${every} ${unit}`;
  if (rule.freq === 'weekly' && rule.byWeekday && rule.byWeekday.length > 0) {
    const days = [...rule.byWeekday].sort((a, b) => a - b).map((d) => names[d]).join(', ');
    text += ` on ${days}`;
  }
  if (rule.freq === 'monthly' && rule.byMonthDay && rule.byMonthDay.length > 0) {
    text += ` on the ${rule.byMonthDay.join(', ')}`;
  }
  if (rule.until) text += `, until ${rule.until}`;
  return text;
}
