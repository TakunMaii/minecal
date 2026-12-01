/**
 * View models.
 *
 * Turns the replica's flat record set into the structure the week view draws:
 * seven day columns, each holding ordered rows, with recurring tasks expanded
 * and their per-occurrence overrides applied.
 *
 * Kept out of the components so the same derivation can be reused by the month
 * view, the search results and the notification scheduler — and so it can be
 * unit tested without rendering anything.
 */

import {
  addDays,
  addMonths,
  daysInMonth,
  dayOfWeek,
  diffDays,
  monthKey,
  monthLabel,
  resolveSeries,
  startOfMonth,
  startOfWeek,
  type Replica,
  type TaskColor,
  type TaskRecord,
  type OccurrenceOverride,
} from '@minecal/shared';

/** One drawn row. A recurring task contributes one row per occurrence. */
export interface TaskRow {
  /** The task record this row came from. */
  taskId: string;
  title: string;
  notes: string;
  completed: boolean;
  time: string | null;
  color: TaskColor | null;
  /** The day this row is drawn on. */
  date: string;
  /**
   * The occurrence's original day, for a recurring task. Equal to `date` for a
   * one-off task. This is the key an override is written against.
   */
  occurrenceDate: string;
  /** True when this row is one occurrence of a repeating series. */
  recurring: boolean;
  /** True when the user dragged this occurrence off its original day. */
  moved: boolean;
  sortOrder: number;
  /** Id of the checklist parent, used to find subtasks. */
  subtaskCount: number;
  subtaskDone: number;
  hasNotes: boolean;
  /** Stable key for React, unique per drawn row. */
  key: string;
}

/** A day column. */
export interface DayColumn {
  date: string;
  /** True for Saturday and Sunday. */
  weekend: boolean;
  isToday: boolean;
  rows: TaskRow[];
}

/** A day whose tasks all come from recurring series or manual entry. */
export interface WeekView {
  days: DayColumn[];
  /** Undated tasks, in manual order. */
  someday: TaskRow[];
  start: string;
  end: string;
}

/** Counts of finished and outstanding checklist items for a task. */
function subtaskProgress(replica: Replica, taskId: string): { total: number; done: number } {
  let total = 0;
  let done = 0;
  for (const sub of replica.subtasks.values()) {
    if (sub.fields.deletedAt !== null) continue;
    if (sub.fields.parentId !== taskId) continue;
    total += 1;
    if (sub.fields.completed) done += 1;
  }
  return { total, done };
}

/** Build a row from a task that is not part of a series. */
function rowForTask(replica: Replica, task: TaskRecord, date: string): TaskRow {
  const progress = subtaskProgress(replica, task.id);
  return {
    taskId: task.id,
    title: task.fields.title,
    notes: task.fields.notes,
    completed: task.fields.completed,
    time: task.fields.time,
    color: task.fields.color,
    date,
    occurrenceDate: date,
    recurring: false,
    moved: false,
    sortOrder: task.fields.sortOrder,
    subtaskCount: progress.total,
    subtaskDone: progress.done,
    hasNotes: task.fields.notes.trim().length > 0,
    key: task.id,
  };
}

/** Build a row from one occurrence of a repeating task. */
function rowForOccurrence(
  replica: Replica,
  task: TaskRecord,
  occ: { occurrenceDate: string; displayDate: string; moved: boolean; completed: boolean },
): TaskRow {
  const progress = subtaskProgress(replica, task.id);
  return {
    taskId: task.id,
    title: task.fields.title,
    notes: task.fields.notes,
    // A ticked occurrence overrides the series default.
    completed: occ.completed,
    time: task.fields.time,
    color: task.fields.color,
    date: occ.displayDate,
    occurrenceDate: occ.occurrenceDate,
    recurring: true,
    moved: occ.moved,
    sortOrder: task.fields.sortOrder,
    subtaskCount: progress.total,
    subtaskDone: progress.done,
    hasNotes: task.fields.notes.trim().length > 0,
    // The same task is drawn on many days, so the key must include the day.
    key: `${task.id}:${occ.occurrenceDate}`,
  };
}

/** True when `date` falls on a Saturday or Sunday. */
export function isWeekend(date: string): boolean {
  const dow = dayOfWeek(date);
  return dow === 0 || dow === 6;
}

/**
 * Build the full week view for `days`.
 *
 * Recurring series are expanded across a slightly wider window than the visible
 * week (see `resolveSeries`) so an occurrence dragged in from an adjacent week
 * still appears.
 */
export function buildWeekView(
  replica: Replica,
  days: string[],
  today: string,
  options: { showSomeday?: boolean } = {},
): WeekView {
  const start = days[0] ?? today;
  const end = days[days.length - 1] ?? today;

  // Bucket rows by the day they are drawn on.
  const byDate = new Map<string, TaskRow[]>();
  for (const day of days) byDate.set(day, []);

  const someday: TaskRow[] = [];

  for (const task of replica.tasks.values()) {
    if (task.fields.deletedAt !== null) continue;

    const rule = task.fields.recurrence;
    if (rule) {
      // Expand the series across a window padded by a week on each side so that
      // an occurrence dragged across a week boundary is still found.
      const resolved = resolveSeries(
        rule,
        task.fields.date ?? start,
        task.fields.completed,
        task.overrides,
        start,
        end,
      );
      for (const occ of resolved) {
        const row = rowForOccurrence(replica, task, occ);
        const bucket = byDate.get(row.date);
        if (bucket) bucket.push(row);
        // Occurrences dragged outside the visible week are simply not drawn; the
        // wider scan in resolveSeries is what lets them be found when they land
        // back inside.
      }
      continue;
    }

    if (task.fields.date === null) {
      if (options.showSomeday !== false) someday.push(rowForTask(replica, task, ''));
      continue;
    }

    const bucket = byDate.get(task.fields.date);
    if (bucket) bucket.push(rowForTask(replica, task, task.fields.date));
  }

  /**
   * Order rows within a day: untimed first in manual order, then timed by clock
   * time. This mirrors Tweek's "sort timed tasks" behaviour, which keeps timed
   * items together at the top while leaving everything else where the user put
   * it.
   */
  const orderRows = (rows: TaskRow[]): TaskRow[] =>
    rows.sort((a, b) => {
      if (a.time && b.time) {
        if (a.time !== b.time) return a.time < b.time ? -1 : 1;
        return a.sortOrder - b.sortOrder;
      }
      if (a.time && !b.time) return -1;
      if (!a.time && b.time) return 1;
      return a.sortOrder - b.sortOrder;
    });

  const columns: DayColumn[] = days.map((date) => ({
    date,
    // Derived from the date itself, not from the column's position.
    //
    // `index >= 5` looks right for a Monday-first week and is wrong everywhere
    // else: with a Sunday-first week it marked *Friday* as a weekend, and when a
    // month grid asks for 42 days it marked 37 of them. The weekday is a property
    // of the date, so it is read from the date.
    weekend: isWeekend(date),
    isToday: date === today,
    rows: orderRows(byDate.get(date) ?? []),
  }));

  return {
    days: columns,
    someday: someday.sort((a, b) => a.sortOrder - b.sortOrder),
    start,
    end,
  };
}

/** Every task matching `query`, for the search overlay. */
export interface SearchHit {
  taskId: string;
  title: string;
  notes: string;
  date: string | null;
  time: string | null;
  color: TaskColor | null;
  completed: boolean;
  recurring: boolean;
}

export function searchTasks(replica: Replica, query: string, limit = 50): SearchHit[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return [];

  const hits: SearchHit[] = [];
  for (const task of replica.tasks.values()) {
    if (task.fields.deletedAt !== null) continue;
    const haystack = `${task.fields.title}\n${task.fields.notes}`.toLowerCase();
    if (!haystack.includes(needle)) continue;
    hits.push({
      taskId: task.id,
      title: task.fields.title,
      notes: task.fields.notes,
      date: task.fields.date,
      time: task.fields.time,
      color: task.fields.color,
      completed: task.fields.completed,
      recurring: task.fields.recurrence !== null,
    });
    if (hits.length >= limit) break;
  }

  // Prefer open tasks, then order by how soon they are due.
  return hits.sort((a, b) => {
    if (a.completed !== b.completed) return a.completed ? 1 : -1;
    if (a.date === null && b.date === null) return a.title.localeCompare(b.title);
    if (a.date === null) return 1;
    if (b.date === null) return -1;
    return a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
  });
}

/** A task paired with the overrides relevant to a specific drawn row. */
export interface ResolvedRow {
  task: TaskRecord;
  row: TaskRow;
  override: OccurrenceOverride | undefined;
}

/**
 * Look up the record behind a drawn row, plus the occurrence override that
 * applies to it. Used by the task card and by every mutation.
 */
export function resolveRow(replica: Replica, row: TaskRow): ResolvedRow | null {
  const task = replica.tasks.get(row.taskId);
  if (!task) return null;
  const override = row.recurring ? task.overrides[row.occurrenceDate] : undefined;
  return { task, row, override };
}

/**
 * The tasks of one day, excluding recurring occurrences, in the order they are
 * drawn. Used when computing a drop position, where only manual rows matter.
 */
export function movableRows(rows: TaskRow[]): TaskRow[] {
  return rows.filter((r) => !r.recurring);
}

/** Where a row sits relative to `today`, for the "overdue" treatment. */
export function isOverdue(row: TaskRow, today: string): boolean {
  if (row.completed) return false;
  if (row.date.length === 0) return false;
  return diffDays(row.date, today) < 0;
}

// ---------------------------------------------------------------------------
// Month and year views
// ---------------------------------------------------------------------------

/** One cell in a month grid: a day, possibly from an adjacent month. */
export interface MonthDayCell {
  date: string;
  /** False for the leading/trailing days that pad the grid to whole weeks. */
  inMonth: boolean;
  isToday: boolean;
  weekend: boolean;
  rows: TaskRow[];
}

/** A month laid out as whole weeks, so every row has seven cells. */
export interface MonthView {
  /** `YYYY-MM`. */
  month: string;
  /** Human label, e.g. "December 2026". */
  label: string;
  /** Six weeks of seven cells. Always six, so the grid height never jumps. */
  weeks: MonthDayCell[][];
}

/** A month reduced to per-day task counts, for the year view. */
export interface YearMonthSummary {
  /** `YYYY-MM`. */
  month: string;
  /** Short label, e.g. "Dec". */
  label: string;
  /** Live (non-deleted) tasks per calendar day in this month. */
  counts: Map<string, number>;
  /** Total live tasks with a date in this month. */
  total: number;
}

export interface YearView {
  year: number;
  months: YearMonthSummary[];
  /** Total dated tasks across the year. */
  total: number;
}

const MONTH_SHORT = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];

/**
 * Build a month grid.
 *
 * The grid is padded to whole weeks with the neighbouring months' days, which is
 * what makes it read as a calendar rather than a ragged block. It is always six
 * weeks tall, even when four would suffice, so switching months never changes the
 * layout height.
 */
export function buildMonthView(
  replica: Replica,
  month: string,
  today: string,
  weekStartsOn: number,
  options: { showSomeday?: boolean } = {},
): MonthView {
  const first = startOfMonth(`${month}-01`);
  const gridStart = startOfWeek(first, weekStartsOn);
  const total = 42; // six weeks
  const days: string[] = [];
  for (let i = 0; i < total; i++) days.push(addDays(gridStart, i));

  // Reuse the week builder for the actual bucketing, so recurring tasks, their
  // overrides, and ordering all behave identically across every view. There is
  // one implementation of "which tasks belong to this day".
  const built = buildWeekView(replica, days, today, options);

  const weeks: MonthDayCell[][] = [];
  for (let w = 0; w < 6; w++) {
    const row: MonthDayCell[] = [];
    for (let d = 0; d < 7; d++) {
      const column = built.days[w * 7 + d];
      if (!column) continue;
      row.push({
        date: column.date,
        inMonth: monthKey(column.date) === month,
        isToday: column.isToday,
        weekend: column.weekend,
        rows: column.rows,
      });
    }
    weeks.push(row);
  }

  return { month, label: monthLabel(first), weeks };
}

/**
 * Build a year overview.
 *
 * Each day is reduced to a *count* rather than its task text. A year is 365 cells
 * on screen at once; rendering titles in them would be unreadable at any font
 * size, and the useful information at that zoom is how busy each day is. Clicking
 * a month opens it, where the titles are legible.
 */
export function buildYearView(replica: Replica, year: number): YearView {
  const months: YearMonthSummary[] = [];

  // Count dated tasks directly, rather than building twelve month grids: this is
  // O(tasks) instead of O(365) bucket lookups, and none of the ordering or
  // recurrence-override machinery is needed for a count.
  const countsByDate = new Map<string, number>();
  for (const task of replica.tasks.values()) {
    if (task.fields.deletedAt !== null) continue;

    const rule = task.fields.recurrence;
    if (rule && task.fields.date) {
      // Expand the series across the whole year so a weekly task counts in every
      // month it appears in.
      const yearStart = `${year}-01-01`;
      const yearEnd = `${year}-12-31`;
      const occurrences = resolveSeries(
        rule,
        task.fields.date,
        task.fields.completed,
        task.overrides,
        yearStart,
        yearEnd,
      );
      for (const occ of occurrences) {
        countsByDate.set(occ.displayDate, (countsByDate.get(occ.displayDate) ?? 0) + 1);
      }
      continue;
    }

    const date = task.fields.date;
    if (!date) continue;
    countsByDate.set(date, (countsByDate.get(date) ?? 0) + 1);
  }

  let yearTotal = 0;
  for (let m = 1; m <= 12; m++) {
    const key = `${year}-${String(m).padStart(2, '0')}`;
    const daysInThisMonth = daysInMonth(`${key}-01`);
    const counts = new Map<string, number>();
    let total = 0;
    for (let d = 1; d <= daysInThisMonth; d++) {
      const date = `${key}-${String(d).padStart(2, '0')}`;
      const n = countsByDate.get(date) ?? 0;
      if (n > 0) {
        counts.set(date, n);
        total += n;
      }
    }
    months.push({ month: key, label: MONTH_SHORT[m - 1] ?? key, counts, total });
    yearTotal += total;
  }

  return { year, months, total: yearTotal };
}

/** The first and last day of a month, for navigation bounds. */
export function monthBounds(month: string): { start: string; end: string } {
  const start = `${month}-01`;
  const last = daysInMonth(start);
  return { start, end: `${month}-${String(last).padStart(2, '0')}` };
}

/** The next or previous month key. */
export function shiftMonth(month: string, delta: number): string {
  return monthKey(addMonths(`${month}-01`, delta));
}

/** Month label from a `YYYY-MM` key, e.g. "December 2026". */
export function monthLabelFromKey(month: string): string {
  return monthLabel(`${month}-01`);
}
